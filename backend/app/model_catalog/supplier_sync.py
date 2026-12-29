"""供应商上游模型发现、共享标准模型映射与批量同步。"""
import hashlib
import json
from base64 import b64decode
from collections import defaultdict
from time import monotonic
from typing import Literal
from urllib.parse import quote
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from app.billing.model_pricing import ModelMultiplier
from app.billing.pricing import settings_locked
from app.identity.site_auth import site_admin
from app.infra.db import get_db
from app.model_catalog import connections
from app.model_catalog.connections import CHAT_PROTOCOLS, ConnectionVersion, discovered_catalog, discovery_config, lock_connection
from app.model_catalog.shared_providers import MappingParameters
from app.model_catalog.shared_providers import (Capability, apply_mapping_limits, check_mapping_enable, configured_capabilities,
    lock_provider, mapping_router, new_mapping, provider_writer, validate_mapping_capabilities, validate_mapping_limits)
from app.models import CatalogModel, CatalogModelSource, SiteAuditEvent, SiteModelProvider, User
from app.operations.site_audit import record

router = APIRouter(prefix="/site/admin/model-connections", tags=["site-admin"])


class SyncSelection(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    upstream_model: str = Field(min_length=1, max_length=200)
    action: Literal["map", "ignore"]
    model_id: UUID | None = None
    name: str | None = Field(default=None, min_length=1, max_length=120)
    capabilities: list[Capability] | None = Field(default=None, max_length=7)
    enabled: bool | None = Field(default=None, strict=True)
    priority: int | None = Field(default=None, ge=-100000, le=100000, strict=True)
    multiplier_override: ModelMultiplier | None = None
    technical_parameters: MappingParameters | None = None


class SyncApply(ConnectionVersion):
    preview_token: str = Field(pattern=r"^[a-f0-9]{64}$")
    selections: list[SyncSelection] = Field(min_length=1, max_length=500)


class BatchMatch(SyncApply):
    connection_id: UUID


def _connection_models(db, connection_id, *, lock=False):
    query = select(SiteModelProvider).join(CatalogModel).where(SiteModelProvider.connection_id == connection_id,
        CatalogModel.retired_at.is_(None)).order_by(SiteModelProvider.model)
    if lock:
        query = query.with_for_update(of=SiteModelProvider).execution_options(populate_existing=True)
    return db.scalars(query).all()


def _catalog_keys(catalog):
    metadata = catalog.source_metadata or {}
    return {key for key in (catalog.model_key, catalog.name, catalog.canonical_model_id,
                            metadata.get("source_model_id"), metadata.get("canonical_model_id"))
            if isinstance(key, str) and key}


def _preview(db, connection, discovered, *, lock=False):
    mappings = _connection_models(db, connection.id, lock=lock)
    current_by_alias = {item.model: item for item in mappings}
    aliases, exact = defaultdict(dict), defaultdict(dict)
    lookup = set(discovered)
    catalogs = db.scalars(select(CatalogModel).where(CatalogModel.retired_at.is_(None)).order_by(CatalogModel.id)).all()
    catalog_by_id = {catalog.id: catalog for catalog in catalogs}
    for catalog in catalogs:
        for key in _catalog_keys(catalog) & lookup:
            exact[key][catalog.id] = {"model_id": str(catalog.id), "name": catalog.name, "match": "exact_name"}
    if lookup:
        for source in db.scalars(select(CatalogModelSource).where(CatalogModelSource.retired_at.is_(None),
                CatalogModelSource.source_key.in_(lookup))):
            if catalog := catalog_by_id.get(source.model_id):
                exact[source.source_key][catalog.id] = {"model_id": str(catalog.id), "name": catalog.name, "match": "exact_name"}
        for row in db.scalars(select(SiteModelProvider).where(SiteModelProvider.model.in_(lookup)).order_by(SiteModelProvider.id)):
            if row.connection_id == connection.id or row.model_id not in catalog_by_id:
                continue
            catalog = catalog_by_id[row.model_id]
            aliases[row.model].setdefault(row.model_id, {"model_id": str(row.model_id), "name": catalog.name,
                "match": "cross_connection_alias", "mapping_id": str(row.id)})
    candidates = []
    for alias in sorted(lookup):
        current = current_by_alias.get(alias)
        # 其他连接的同名别名只是线索；合并不同标准 ID，不能遮住精确目录匹配。
        matches = {**aliases.get(alias, {}), **exact.get(alias, {})}
        model_id, confirmed = None, None
        if current:
            action, model_id = "existing", str(current.model_id)
            confirmed = model_id
            matches.pop(current.model_id, None)
            matches = {current.model_id: {"model_id": model_id, "name": current.catalog_model.name,
                "match": "confirmed_alias", "mapping_id": str(current.id)}, **matches}
        elif len(matches) == 1 and alias in exact:
            action, model_id = "match", str(next(iter(matches)))
        else:
            action = "ambiguous" if matches else "unmatched"
        candidates.append({"upstream_model": alias, "action": action,
            "mapping_id": str(current.id) if current else None, "model_id": model_id,
            "confirmed_model_id": confirmed, "matches": list(matches.values())})
    removals = [{"mapping_id": str(row.id), "upstream_model": row.model, "enabled": row.enabled}
                for row in mappings if row.model not in lookup]
    body = {"connection_version": connection.version, "candidates": candidates, "removals": removals}
    versions = [(str(row.id), row.version) for row in mappings]
    snapshot = json.dumps((str(connection.id), body, versions), ensure_ascii=False, sort_keys=True)
    body["preview_token"] = hashlib.sha256(snapshot.encode()).hexdigest()
    return body, current_by_alias


@router.post("/{connection_id}/models/sync/preview")
def preview(connection_id: UUID, payload: ConnectionVersion, db=Depends(get_db), actor=Depends(site_admin)):
    """只读发现并预览候选差异。"""
    config = discovery_config(db, connection_id, payload.version)
    try:
        upstream = discovered_catalog(config)
    except HTTPException:
        record(db, actor, "model_connections.sync_preview", "model_connection", connection_id, result="failure")
        db.commit()
        raise
    connection = lock_connection(db, connection_id, config[4])
    body, _ = _preview(db, connection, upstream)
    record(db, actor, "model_connections.sync_preview", "model_connection", connection_id,
           details={"count": len(body["candidates"])})
    db.commit()
    return body


@router.post("/{connection_id}/models/sync/apply")
def apply(connection_id: UUID, payload: SyncApply, db=Depends(get_db), actor=Depends(provider_writer)):
    """只应用明确选择项，缺失项只可停用，不自动覆盖价格或删除映射。"""
    selections = payload.selections
    if len({item.upstream_model for item in selections}) != len(selections):
        raise HTTPException(422, "所选上游模型重复")
    config = discovery_config(db, connection_id, payload.version)
    upstream = discovered_catalog(config)
    settings_locked(db)
    connection = lock_connection(db, connection_id, config[4])
    body, existing = _preview(db, connection, upstream, lock=True)
    if body["preview_token"] != payload.preview_token:
        raise HTTPException(409, "供应商模型列表或映射已变化，请重新预览")
    candidate_by_alias = {row["upstream_model"]: row for row in body["candidates"]}
    created, updated, ignored, conflicts = [], [], [], []
    for item in selections:
        alias = item.upstream_model
        candidate, row = candidate_by_alias.get(alias), existing.get(alias)
        if item.action == "ignore":
            ignored.append(alias)
            continue
        if not candidate and (not row or item.enabled is not False or item.action != "map" or
                              item.model_id not in (None, row.model_id) or
                              item.model_fields_set - {"upstream_model", "action", "model_id", "enabled"}):
            conflicts.append({"upstream_model": alias, "reason": "upstream_unavailable"})
            continue
        if row and item.model_id not in (None, row.model_id):
            conflicts.append({"upstream_model": alias, "reason": "mapping_identity_conflict"})
            continue
        new = row is None
        if row:
            catalog = row.catalog_model
        else:
            try:
                row, new = new_mapping(db, connection, alias, item.model_id)
            except HTTPException as exc:
                conflicts.append({"upstream_model": alias, "reason": "mapping_identity_conflict"
                                  if exc.status_code == 409 else "standard_model_required"})
                continue
            catalog = row.catalog_model
        caps = validate_mapping_capabilities(catalog, item.capabilities) if "capabilities" in item.model_fields_set else row.capabilities
        if new:
            row.name = item.name or catalog.name
            row.chat_protocol = connection.api_protocol if connection.api_protocol in CHAT_PROTOCOLS else "chat_completions"
        elif item.name is not None:
            row.name = item.name
        if new or "capabilities" in item.model_fields_set:
            row.capabilities = caps
            row.supports_chat = "chat" in (caps or catalog.capabilities)
        if item.enabled is not None:
            row.enabled = item.enabled
        if item.priority is not None:
            row.priority = item.priority
        if "multiplier_override" in item.model_fields_set:
            row.multiplier_override = item.multiplier_override
        apply_mapping_limits(row, item)
        validate_mapping_limits(row)
        check_mapping_enable(row, connection)
        if new:
            db.add(row)
            db.flush()
        elif db.is_modified(row):
            row.version += 1
        (created if new else updated).append({"upstream_model": alias, "mapping_id": str(row.id), "model_id": str(catalog.id)})
    record(db, actor, "model_connections.sync_applied", "model_connection", connection_id,
        details={"count": len(created) + len(updated)})
    db.commit()
    return {"created": created, "updated": updated, "ignored": ignored, "conflicts": conflicts}


@mapping_router.post("/batch-match")
def batch_match(payload: BatchMatch, db=Depends(get_db), actor=Depends(provider_writer)):
    return apply(payload.connection_id, payload, db, actor)


class ModelTest(ConnectionVersion):
    connection_version: int = Field(ge=1, strict=True)
    capability: Capability
    request_id: UUID
    confirm_paid: bool = Field(default=False, strict=True)


_PROBE_IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6bMAAAAASUVORK5CYII="


def _probe_call(row, connection, secret, capability):
    """构造固定、低用量的诊断输入，不发送用户资料。"""
    from app.model_runtime.responses import api_root, endpoint

    root, model = api_root(connection.base_url), row.model
    headers = {"Authorization": f"Bearer {secret}"}
    sample = "Test"
    if capability == "chat":
        from app.model_catalog.runtime_parameters import effective_parameters

        output = min(16, effective_parameters(row).get("max_output_tokens", 16))
        protocol = row.chat_protocol
        if protocol == "anthropic":
            url = root if root.endswith("/messages") else root + "/messages"
            return url, {"x-api-key": secret, "anthropic-version": "2023-06-01"}, {
                "json": {"model": model, "messages": [{"role": "user", "content": sample}], "max_tokens": output}}, "content"
        if protocol == "gemini":
            return _gemini_url(root, model, "generateContent"), {"x-goog-api-key": secret}, {
                "json": {"contents": [{"parts": [{"text": sample}]}], "generationConfig": {"maxOutputTokens": output}}}, "candidates"
        if protocol == "responses":
            return endpoint(connection.base_url, protocol), headers, {"json": {
                "model": model, "input": sample, "max_output_tokens": output, "store": False}}, "output"
        return endpoint(connection.base_url, protocol), headers, {"json": {
            "model": model, "messages": [{"role": "user", "content": sample}], "max_tokens": output}}, "choices"
    if capability in ("embedding", "rerank"):
        from app.knowledge.ingestion.embedding import OpenAICompatibleEmbeddingProvider
        from app.knowledge.rerank import parse_rerank, rerank_request
        from .shared_providers import effective_protocol

        route = {"provider_model": model, "base_url": connection.base_url, "api_key": secret,
                 "api_protocol": effective_protocol(row, connection, capability)}
        if capability == "embedding":
            provider = OpenAICompatibleEmbeddingProvider(quote={**route, "dimension": row.embedding_dimension})
            url, headers, payload = provider.batch_request([sample])
            return url, headers, {"json": payload}, lambda body: provider.parse_batch(body, 1)
        url, headers, payload = rerank_request(sample, [sample], route, 1)
        return url, headers, {"json": payload}, lambda body: parse_rerank(body, 1, route)
    from .audio import AUDIO
    if capability in AUDIO:
        raise HTTPException(422, "音频线路需要对应的音频任务进行验证")
    from app.model_catalog.capabilities import ImageConfig, effective_image_config

    image = ImageConfig.model_validate(effective_image_config(row))
    operation = "generate" if capability == "image_generation" else "edit"
    size, quality = image.default_for(operation)
    prompt = "A single blue circle on a white background."
    if image.protocol == "gemini":
        parts = [{"text": prompt}]
        if operation == "edit":
            parts.append({"inlineData": {"mimeType": "image/png", "data": _PROBE_IMAGE}})
        return _gemini_url(root, model, "generateContent"), {"x-goog-api-key": secret}, {"json": {
            "contents": [{"parts": parts}], "generationConfig": {"responseModalities": ["IMAGE"],
                "imageConfig": {"aspectRatio": size}}}}, "candidates"
    if image.protocol == "responses":
        content = [{"type": "input_text", "text": prompt}]
        if operation == "edit":
            content.append({"type": "input_image", "image_url": f"data:image/png;base64,{_PROBE_IMAGE}"})
        return root + "/responses", headers, {"json": {"model": model, "store": False,
            "input": [{"role": "user", "content": content}], "tool_choice": {"type": "image_generation"},
            "tools": [{"type": "image_generation", "model": image.image_model, "action": operation,
                "size": size, "quality": quality}]}}, "output"
    url = root.removesuffix("/images/edits").removesuffix("/images/generations")
    fields = {"model": model, "prompt": prompt, "n": 1, "size": size, "quality": quality}
    if operation == "edit":
        return url + "/images/edits", headers, {"data": {k: str(v) for k, v in fields.items()},
            "files": {"image": ("test.png", b64decode(_PROBE_IMAGE), "image/png")}}, "data"
    return url + "/images/generations", headers, {"json": fields}, "data"


def _gemini_url(root, model, method):
    if not root.endswith(("/v1", "/v1beta")):
        root += "/v1beta"
    return f"{root}/models/{quote(model.removeprefix('models/'), safe='')}:{method}"


def _model_probe(call, timeout, capability):
    """最多发出一次上游请求，不跟随重定向或下载返回的链接。"""
    url, headers, options, field = call
    started = monotonic()
    try:
        with httpx.stream("POST", url, headers=headers, timeout=timeout, follow_redirects=False, **options) as response:
            if not 200 <= response.status_code < 300:
                return "upstream_rejected" if 400 <= response.status_code < 500 else "outcome_unknown"
            limit = 32 * 1024 * 1024 if capability.startswith("image_") else 1024 * 1024
            raw = bytearray()
            for chunk in response.iter_bytes():
                if len(raw) + len(chunk) > limit or monotonic() - started > timeout:
                    return "outcome_unknown"
                raw.extend(chunk)
        body = json.loads(raw)
        if callable(field):
            from app.knowledge.ingestion.embedding import EmbeddingProviderError
            from app.knowledge.rerank import RerankProviderError

            try:
                field(body)
            except (EmbeddingProviderError, RerankProviderError):
                return "invalid_response"
            return None
        output = body.get(field) if isinstance(body, dict) else None
        if not output:
            return "invalid_response"
        if capability.startswith("image_"):
            if field == "output" and not any(entry.get("type") == "image_generation_call" and entry.get("result") for entry in output):
                return "invalid_response"
            if field == "candidates" and not any(part.get("inlineData", part.get("inline_data")) for entry in output
                    for part in entry.get("content", {}).get("parts", [])):
                return "invalid_response"
            if field == "data" and not any(entry.get("b64_json") or entry.get("url") for entry in output):
                return "invalid_response"
        return None
    except (httpx.HTTPError, ValueError, TypeError, AttributeError, OSError):
        return "outcome_unknown"


@mapping_router.post("/{identifier}/test")
def test_mapping(identifier: UUID, payload: ModelTest, db=Depends(get_db), actor=Depends(site_admin)):
    """经管理员明确确认后测试保存的映射，固定请求键防止重复计费。"""
    if payload.capability in ("video_generation", "video_edit"):
        raise HTTPException(422, "视频为异步任务，请在视频工作台确认报价后测试")
    if not payload.confirm_paid:
        raise HTTPException(422, "模型测试可能产生上游费用，请明确确认后继续")
    actor_id = actor.id
    settings_locked(db)
    db.get(User, actor_id, with_for_update=True)
    target = str(payload.request_id)
    fingerprint = f"{identifier}:{payload.version}:{payload.connection_version}:{payload.capability}"
    events = db.scalars(select(SiteAuditEvent).where(SiteAuditEvent.target_type == "model_probe",
        SiteAuditEvent.target_id == target)).all()
    if any(event.actor_user_id != actor_id or event.details.get("fingerprint") != fingerprint for event in events):
        raise HTTPException(409, "该测试请求标识已被使用")
    completed = next((event for event in events if event.action == "models.probe_finished"), None)
    if events and completed is None:
        raise HTTPException(409, "测试正在进行或结果待确认，请勿重复测试")
    if completed:
        return _probe_result(payload, completed.details.get("reason_code"), completed.details["count"])
    # 管理员写操作按设置、连接、映射顺序加锁。
    snapshot = db.get(SiteModelProvider, identifier)
    if snapshot is None:
        raise HTTPException(404, "模型映射不存在")
    connection = lock_connection(db, snapshot.connection_id, payload.connection_version)
    row = lock_provider(db, identifier, payload.version)
    if row.connection_id != connection.id:
        raise HTTPException(409, "模型已更换连接，请重新加载后测试")
    if payload.capability not in configured_capabilities(row, connection):
        from .shared_providers import configuration_error
        raise HTTPException(422, configuration_error(row, connection, payload.capability) or "请先完善此模型的能力和协议配置")
    try:
        secret = connections._decrypt_api_key(connection.encrypted_api_key)
    except Exception:
        raise HTTPException(503, "连接密钥暂不可用，请重新保存密钥") from None
    if not secret:
        raise HTTPException(422, "请先保存供应商密钥")
    call = _probe_call(row, connection, secret, payload.capability)
    timeout = min(connection.timeout_seconds, 60)
    details = {"fingerprint": fingerprint, "resource_id": str(identifier), "source": payload.capability}
    record(db, actor, "models.probe_started", "model_probe", target, result="pending", details=details)
    db.commit()
    started = monotonic()
    reason = _model_probe(call, timeout, payload.capability)
    latency = round((monotonic() - started) * 1000)
    record(db, actor, "models.probe_finished", "model_probe", target, result="failure" if reason else "success",
        details={**details, "reason_code": reason, "count": latency})
    db.commit()
    return _probe_result(payload, reason, latency)


def _probe_result(payload, reason, latency):
    messages = {"upstream_rejected": "上游拒绝测试，请检查映射配置",
        "invalid_response": "上游未返回对应能力的有效结果",
        "outcome_unknown": "上游测试结果待确认，请勿立即重试"}
    return {"request_id": str(payload.request_id), "capability": payload.capability, "ok": reason is None,
        "latency_ms": latency, "error_code": reason, "error_message": messages.get(reason)}
