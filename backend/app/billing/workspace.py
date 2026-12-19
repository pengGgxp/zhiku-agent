"""Resolve live base prices; freeze rates before billable work, never at settlement."""
from copy import deepcopy
from decimal import Decimal
from fractions import Fraction
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from app.models import (
    BillingSnapshot,
    CatalogModel,
    LLMProviderConfig,
    ModelBillingSettings,
    ModelConnection,
    SiteModelProvider,
    UsagePolicy,
    UserModelPolicy,
    User,
)
from app.model_runtime.client import measured_usage
from app.billing.amounts import allocate, decimal_string
from app.billing.catalog_prices import (
    CHAT, LEGACY_CHAT, inherited_price, mapping_cost_quote, model_sale_quote, resolve_model_quote, resolve_mapping_cost,
    sale_basis, rate, token_rates,
)

MODEL_CAPABILITIES = tuple(CHAT)
DOCUMENT_CAPABILITIES = ("ocr_pages", "embedding_tokens")
COST_FIELDS = ("cost_credits_per_unit", "cost_unit", "cost_unit_size", "cost_multiplier", "mapping_id",
               "mapping_version", "connection_id", "connection_version", "cost_inherited_from", "cost_context_tiers")


def shared_enabled(db):
    row = db.get(ModelBillingSettings, 1, populate_existing=True)
    return bool(row and row.shared_pricing_enabled)


def context_for_workspace(db, account_id):
    # The read lock lets a maintenance pause wait for admissions to commit.
    settings = db.scalar(select(ModelBillingSettings).where(ModelBillingSettings.id == 1)
                         .with_for_update(read=True).execution_options(populate_existing=True))
    if settings and settings.pricing_paused:
        raise HTTPException(503, "计费维护中，请稍后重试")
    if db.get(User, account_id) is None:
        raise HTTPException(404, "账号不存在")
    policy = db.get(UserModelPolicy, account_id, populate_existing=True)
    shared = bool(settings and settings.shared_pricing_enabled)
    return {
        "source_mode": "shared" if shared else "legacy",
        "multiplier_percent": (
            policy.billing_multiplier_percent
            if policy is not None
            else 100
        ),
        "multiplier_version": policy.version if policy is not None else 0,
        "user_id": str(account_id),
        "policy_available_models": list(policy.available_models or []) if policy is not None else None,
        "policy_default_model": policy.default_model if policy is not None else None,
    }


def resolve_prices(db, account_id, capabilities, provider_id=None, *, context=None, required=True):
    from app.model_catalog.connections import connection_for
    context = context or context_for_workspace(db, account_id)
    allowed_models = context.get("policy_available_models")
    if provider_id is not None and allowed_models is not None:
        binding = db.get(LLMProviderConfig, provider_id)
        mapping = db.get(SiteModelProvider, binding.site_provider_id) if binding and binding.site_provider_id else None
        if not mapping or not {str(mapping.id), str(mapping.model_id)}.intersection(map(str, allowed_models)):
            raise HTTPException(403, "当前账号未开通此模型")
    if ((context.get("model_provider_id") == str(provider_id) or context.get("catalog_model_id")) and context.get("model_prices")
            and all(key in context["model_prices"] for key in capabilities)):
        if required and provider_id is not None:
            binding = db.get(LLMProviderConfig, provider_id)
            provider = db.get(SiteModelProvider, binding.site_provider_id, populate_existing=True) if binding else None
            connection = connection_for(db, provider, refresh=True) if provider else None
            if (binding is None or binding.account_id != account_id or provider is None
                    or not provider.enabled or not connection or not connection.enabled):
                raise HTTPException(503, "当前模型已停用，请选择其他模型")
        if context.get("catalog_model_id") and provider_id is not None:
            return chat_attempt_prices(db, account_id, provider_id, context, capabilities)
        return {key: deepcopy(context["model_prices"][key]) for key in capabilities}
    shared = context["source_mode"] == "shared"
    source, version, identifier, values = "legacy_workspace", 0, str(account_id), {}
    source_enabled = True
    if shared and provider_id is not None:
        binding = db.get(LLMProviderConfig, provider_id)
        if binding is None or binding.account_id != account_id or not binding.site_provider_id:
            raise HTTPException(503, "模型服务暂不可用，请联系站点管理员")
        provider = db.get(SiteModelProvider, binding.site_provider_id, populate_existing=True)
        if provider is None or (not provider.enabled and required):
            raise HTTPException(503, "当前模型已停用，请选择其他模型")
        connection = connection_for(db, provider, refresh=True)
        if required and (not connection or not connection.enabled):
            raise HTTPException(503, "模型服务已停用，请选择其他模型")
        source_enabled = provider.enabled and bool(connection and connection.enabled)
        model = db.get(CatalogModel, provider.model_id, populate_existing=True)
        source, version, identifier = "model_provider", model.version, str(provider.id)
        bases = {key: sale_basis(model.prices, provider.legacy_prices, key, inherit_cache_read=False)
                 for key in capabilities}
        values = {key: quote for key, (quote, _, _) in bases.items() if quote is not None}
        if required and all(key in MODEL_CAPABILITIES for key in capabilities):
            quotes = chat_admission_prices(db, account_id, provider_id, context, capabilities=capabilities,
                                          freeze_routes=False)
            return quotes
    elif shared:
        if any(key in MODEL_CAPABILITIES for key in capabilities):
            raise HTTPException(503, "请在问答输入区选择可用模型")
        settings = db.get(ModelBillingSettings, 1, populate_existing=True)
        source, version, values = "platform_documents", settings.version, settings.template
        identifier = "1"
    else:
        rows = db.scalars(select(UsagePolicy).where(UsagePolicy.account_id == account_id,
            UsagePolicy.provider_id == provider_id, UsagePolicy.capability.in_(capabilities))
            .execution_options(populate_existing=True)).all()
        values = {p.capability: {"unit": p.unit, "unit_size": p.unit_size,
            "credits_per_unit": p.credits_per_unit, "enabled": p.enabled, "version": p.version} for p in rows}
    result = {}
    for key in capabilities:
        price = values.get(key)
        from app.billing.pricing import ModelPrice, TemplatePrice
        try:
            schema = ModelPrice if key in CHAT else TemplatePrice
            basis = bases[key][2] if shared and provider_id is not None else key
            normalized = schema.model_validate({
                **{field: price[field] for field in ("unit", "unit_size", "credits_per_unit")},
                **({"context_tiers": price["context_tiers"]} if key in CHAT and "context_tiers" in price else {}),
                "capability": price.get("capability", basis), "enabled": price.get("enabled", True)})
            valid = normalized.capability == basis
        except (TypeError, ValueError, KeyError):
            valid = False
        if not valid or not price.get("enabled", True):
            if required:
                raise HTTPException(503, "服务暂不可用，请联系站点管理员完善计费配置")
        result[key] = {**(deepcopy(price) if valid else {"unit": "pages" if key == "ocr_pages" else "tokens",
            "unit_size": 1 if key == "ocr_pages" else 1000, "credits_per_unit": None, "enabled": True}),
            "capability": key, "configured": valid, "version": price.get("version", version) if valid else version,
            "source": source, "source_id": identifier,
            "provider_id": str(provider_id) if provider_id else None,
            "enabled": bool(price.get("enabled", True) if valid else True) and source_enabled}
        if shared and provider_id is not None:
            result[key].update(connection_id=str(provider.connection_id),
                                connection_version=connection.version if connection else 0,
                                api_protocol=provider.chat_protocol,
                                model_id=str(model.id), model_mapping_version=provider.version,
                                 model_multiplier="1" if bases[key][1] else decimal_string(model.sales_multiplier),
                                  **(inherited_price(key, basis) if valid else {}))
        if valid:
            result[key]["credits_per_unit"] = normalized.model_dump()["credits_per_unit"]
    return result


def chat_admission_prices(db, account_id, provider_id, context, *, model_id=None, capabilities=MODEL_CAPABILITIES,
                          freeze_routes=True):
    """冻结标准模型的 Chat 售价；历史冲突时冻结主路实际旧价。"""
    binding = db.get(LLMProviderConfig, provider_id, populate_existing=True) if provider_id else None
    mapping = db.get(SiteModelProvider, binding.site_provider_id, populate_existing=True) if binding and binding.site_provider_id else None
    if mapping is None and model_id is None:
        return resolve_prices(db, account_id, tuple(key for key in capabilities if key in LEGACY_CHAT),
                              provider_id, context=context)
    if not binding or binding.account_id != account_id or not mapping:
        raise HTTPException(503, "模型服务暂不可用")
    connection = db.get(ModelConnection, mapping.connection_id, populate_existing=True)
    allowed = context.get("policy_available_models")
    if allowed is not None and not {str(mapping.id), str(mapping.model_id)}.intersection(map(str, allowed)):
        raise HTTPException(403, "当前账号未开通此模型")
    if not mapping.enabled or not connection or not connection.enabled or (model_id is not None and model_id != mapping.model_id):
        raise HTTPException(503, "模型服务已停用或已更新")
    model = db.get(CatalogModel, mapping.model_id, populate_existing=True)
    # 显式标准模型允许读取继承；旧工作区绑定的读取价仍必须明确配置。
    inherit_cache_read = model_id is not None
    keys = MODEL_CAPABILITIES if freeze_routes else capabilities
    prices = {key: model_sale_quote(model, mapping, key, context, inherit_cache_read=inherit_cache_read)
              for key in keys}
    context["catalog_model_id"] = str(mapping.model_id)
    context["catalog_primary_mapping_id"] = str(mapping.id)
    if freeze_routes:
        candidates = db.scalars(select(SiteModelProvider).join(ModelConnection).where(
            SiteModelProvider.model_id == mapping.model_id, SiteModelProvider.enabled.is_(True),
            ModelConnection.enabled.is_(True)).execution_options(populate_existing=True)).all()
        # 只封存报价相同的线路身份；实际采购价与倍率留到每次尝试读取。
        compatible = []
        signature = tuple(token_rates(item) for item in prices.values())
        for line in candidates:
            try:
                if line.id != mapping.id and (
                    tuple(token_rates(model_sale_quote(model, line, key, context, inherit_cache_read=inherit_cache_read))
                          for key in MODEL_CAPABILITIES) != signature
                ):
                    continue
                compatible.append(str(line.id))
            except (TypeError, ValueError, ArithmeticError, HTTPException):
                if line.id == mapping.id:
                    raise
        context["chat_compatible_mapping_ids"] = sorted(compatible)
    return prices


def chat_attempt_prices(db, account_id, provider_id, context, capabilities=MODEL_CAPABILITIES):
    """一次读取实际线路采购价和倍率，不重新计算已接纳的用户售价。"""
    actual = db.execute(select(SiteModelProvider, ModelConnection, CatalogModel)
        .join(LLMProviderConfig, LLMProviderConfig.site_provider_id == SiteModelProvider.id)
        .join(ModelConnection, ModelConnection.id == SiteModelProvider.connection_id)
        .join(CatalogModel, CatalogModel.id == SiteModelProvider.model_id)
        .where(LLMProviderConfig.id == provider_id, LLMProviderConfig.account_id == account_id,
               CatalogModel.retired_at.is_(None)).execution_options(populate_existing=True)).one_or_none()
    if actual is None or str(actual[0].model_id) != context["catalog_model_id"]:
        raise HTTPException(503, "供应商与已接纳的模型不匹配")
    mapping, connection, model = actual
    # 兼容已有准入快照的线路集合，不沿用尚未发生尝试的旧采购价。
    compatible = context.get("chat_compatible_mapping_ids", context.get("chat_mapping_costs"))
    if compatible is not None:
        if str(mapping.id) not in compatible:
            raise HTTPException(503, "备用线路未包含在本次计费快照中")
    elif str(mapping.id) != context["catalog_primary_mapping_id"]:
        for key in capabilities:
            frozen = context["model_prices"][key]
            if frozen["source"] != "legacy_mapping_sale":
                continue
            base, legacy, _ = sale_basis(model.prices, mapping.legacy_prices, key)
            live = rate(base) if legacy else None
            if not live or live["unit"] != frozen["unit"] or token_rates(live) != token_rates(frozen):
                raise HTTPException(503, "备用线路仍保留不同的旧售价")
    prices = {}
    for key in capabilities:
        cost = mapping_cost_quote(mapping, connection, model, key)
        prices[key] = {**context["model_prices"][key], **{field: cost[field] for field in COST_FIELDS if field in cost}}
    return prices


def operation_snapshot(db, account_id, request_id, event_key, *, capabilities=(), provider_id=None, context=None,
                       model_id=None, mapping_id=None, spec_key=None):
    # All callers serialize through the workspace account/request lock or ingestion job.
    existing = db.scalar(select(BillingSnapshot).where(BillingSnapshot.account_id == account_id,
        BillingSnapshot.request_id == request_id, BillingSnapshot.event_key == event_key))
    if existing:
        return existing
    context = deepcopy(context or context_for_workspace(db, account_id))
    if event_key == "model" and provider_id is not None and (model_id is not None or context["source_mode"] == "shared"):
        prices = chat_admission_prices(db, account_id, provider_id, context, model_id=model_id, capabilities=capabilities)
    elif model_id is not None:
        context["model_id"] = str(model_id)
        prices = {}
        for key in capabilities:
            quote = resolve_model_quote(db, account_id, model_id, key, context=context, spec_key=spec_key,
                                        mapping_id=mapping_id)
            if quote["credits_per_unit"] is None:
                raise HTTPException(422, "请先选择图片计费规格")
            if mapping_id is not None:
                cost = resolve_mapping_cost(db, mapping_id, key, spec_key=spec_key)
                quote.update({name: cost[name] for name in ("cost_credits_per_unit", "cost_unit_size", "cost_unit",
                             "cost_multiplier", "mapping_id", "mapping_version", "connection_id", "connection_version")})
            prices[key] = quote
        if prices:
            context.update(model_version=quote["model_version"], sales_multiplier=quote["sales_multiplier"])
    else:
        prices = resolve_prices(db, account_id, capabilities, provider_id, context=context) if capabilities else {}
    if event_key == "model" and prices:
        context.update(model_provider_id=str(provider_id), model_prices=deepcopy(prices))
    row = BillingSnapshot(account_id=account_id, request_id=request_id, event_key=event_key,
                          context={**context, "prices": prices})
    try:
        with db.begin_nested():
            db.add(row)
            db.flush()
    except IntegrityError:
        row = db.scalar(select(BillingSnapshot).where(BillingSnapshot.account_id == account_id,
            BillingSnapshot.request_id == request_id, BillingSnapshot.event_key == event_key))
        if row is None:
            raise
    return row


def document_snapshot(db, account_id, request_id, capability, event_key):
    return operation_snapshot(db, account_id, request_id, event_key, capabilities=(capability,)).context


def multiplier(context):
    return Fraction(context.get("multiplier_percent", 100), 100)


def finish_operation(db, account_id, request_id, key="model"):
    row = db.scalar(select(BillingSnapshot).where(BillingSnapshot.account_id == account_id,
        BillingSnapshot.request_id == request_id, BillingSnapshot.event_key == key))
    if row:
        row.status = "complete"


class LegacyPriceMeter:
    """Snapshot legacy calls without enabling cache discounts or v2 settlement."""
    def __init__(self, factory, account_id, request_id):
        self.factory, self.account_id, self.request_id = factory, account_id, request_id
        self.round = 0
        self.last_snapshot_id = None

    def invoke(self, provider, operation, messages, tools=None):
        from types import SimpleNamespace
        status = getattr(provider, "status", SimpleNamespace(provider_id=None, provider_key=None))
        provider_id = UUID(status.provider_id) if status.provider_id else None
        with self.factory() as db:
            root = db.scalar(select(BillingSnapshot).where(BillingSnapshot.account_id == self.account_id,
                BillingSnapshot.request_id == self.request_id, BillingSnapshot.event_key == "model"))
            if root is None:
                raise ValueError("Model request has no admission snapshot")
            if provider_id is None and root.context.get("model_provider_id"):
                provider_id = UUID(root.context["model_provider_id"])
                status = SimpleNamespace(provider_id=str(provider_id), provider_key=None)
            capabilities = tuple(root.context.get("model_prices", {})) or ("llm_input_tokens", "llm_output_tokens")
            snapshot = operation_snapshot(db, self.account_id, self.request_id, f"model:{self.round}",
                capabilities=capabilities, provider_id=provider_id, context=root.context)
            self.last_snapshot_id = str(snapshot.id)
            snapshot_id = snapshot.id
            self.round += 1
            db.commit()
        provider.last_usage = None
        try:
            response = operation()
        except BaseException:
            usage = measured_usage(provider.last_usage, messages, {}, tools, success=False)
            if hasattr(provider, "thinking_diagnostic"):
                usage["thinking_diagnostic"] = provider.thinking_diagnostic()
            self._finish(snapshot_id, usage, status, "failed")
            raise
        output = {"content": response} if isinstance(response, str) else {
            "content": getattr(response, "content", None),
            "tool_calls": [call.arguments for call in getattr(response, "tool_calls", [])]}
        usage = measured_usage(getattr(response, "usage", None) or provider.last_usage, messages, output, tools)
        if hasattr(provider, "thinking_diagnostic"):
            usage["thinking_diagnostic"] = provider.thinking_diagnostic()
        if getattr(provider, "stream_diagnostic", None) == "upstream_returned_json":
            usage["stream_diagnostic"] = "upstream_returned_json"
        self._finish(snapshot_id, usage, status, "completed")
        return response

    def _finish(self, snapshot_id, usage, provider_status, status):
        with self.factory() as db:
            snapshot = db.get(BillingSnapshot, snapshot_id, with_for_update=True)
            snapshot.context = {**snapshot.context, "call_usage": {
                **usage, "provider_id": provider_status.provider_id,
                "provider_key": provider_status.provider_key, "billing_snapshot_id": str(snapshot_id)},
                "call_status": status}
            db.commit()


def legacy_call_usage(db, account_id, request_id):
    rows = [row for row in db.scalars(select(BillingSnapshot).where(
        BillingSnapshot.account_id == account_id, BillingSnapshot.request_id == request_id))
        if row.event_key.startswith("model:") and row.context.get("call_usage")]
    return [row.context["call_usage"] for row in sorted(rows, key=lambda row: int(row.event_key.split(":")[1]))]
