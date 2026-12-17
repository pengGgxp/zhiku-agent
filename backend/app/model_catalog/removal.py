"""汇总映射移除影响、生成确认令牌并解除直接配置。"""
from collections import Counter
from dataclasses import dataclass
import hmac
import json
import secrets

from sqlalchemy import select

from app.infra.config import get_settings
from app.models import ImageModelSettings, LLMProviderConfig, ModelBillingSettings, SiteModelProvider, UserModelPolicy


_LOCAL_SECRET = secrets.token_bytes(32)


@dataclass
class RemovalImpact:
    settings: ModelBillingSettings
    mapping: SiteModelProvider
    image: ImageModelSettings | None
    policies: list[UserModelPolicy]
    bindings: list[LLMProviderConfig]

    @property
    def image_operations(self):
        return [operation for operation in ("generate", "edit") if self.image and
                getattr(self.image, f"{operation}_legacy_mapping_id") == self.mapping.id]

    @property
    def details(self):
        identifier = str(self.mapping.id)
        counts = Counter()
        if self.settings.default_provider_id == self.mapping.id:
            counts["site_default"] = 1
        for operation in self.image_operations:
            counts[f"image_{operation}_default"] = 1
        for policy in self.policies:
            if policy.default_model == identifier:
                counts["account_default"] += 1
            if identifier in (policy.available_models or []):
                counts["account_allowlist"] += 1
        if self.bindings:
            counts["workspace_binding"] = len(self.bindings)
        if self.mapping.legacy_prices:
            counts["legacy_prices"] = len(self.mapping.legacy_prices)
        accounts = {policy.user_id for policy in self.policies} | {binding.account_id for binding in self.bindings}
        return {"impacts": [{"code": code, "count": count} for code, count in sorted(counts.items())],
                "affected_accounts": len(accounts)}

    def token(self, actor_id):
        """签名包含配置身份、版本及实际值，而非只签名预览计数。"""
        snapshot = {
            "actor": actor_id,
            "mapping": [self.mapping.id, self.mapping.version, self.mapping.model_id, self.mapping.legacy_prices],
            "site": self.settings.version if self.settings.default_provider_id == self.mapping.id else None,
            "image": [[self.image.id, self.image.version, operation, getattr(self.image, f"{operation}_model_id")]
                      for operation in self.image_operations],
            "policies": [[p.user_id, p.version, p.default_model, p.available_models, p.billing_multiplier_percent]
                         for p in self.policies],
            "bindings": [[b.id, b.account_id, b.updated_at, b.source_price_version] for b in self.bindings],
        }
        payload = json.dumps(snapshot, sort_keys=True, separators=(",", ":"), default=str).encode()
        config = get_settings()
        key = config.auth_secret_key or config.site_config_encryption_key
        secret = key.get_secret_value().encode() if key else _LOCAL_SECRET
        return hmac.digest(secret, b"supplier-mapping-removal:v1\0" + payload, "sha256").hex()

    def clear(self):
        """仅解除指向该映射的配置；不选择替代线路，也不移除历史实体。"""
        identifier = str(self.mapping.id)
        if self.settings.default_provider_id == self.mapping.id:
            self.settings.default_provider_id = None
            self.settings.version += 1
        operations = self.image_operations
        for operation in operations:
            setattr(self.image, f"{operation}_legacy_mapping_id", None)
            setattr(self.image, f"{operation}_model_id", None)
        if operations:
            self.image.version += 1
        for policy in self.policies:
            if policy.default_model == identifier:
                policy.default_model = None
            policy.available_models = [item for item in (policy.available_models or []) if item != identifier]
            policy.version += 1
        for binding in self.bindings:
            binding.active = binding.enabled = False


def load_removal_impact(db, settings, mapping):
    """在站点准入锁和映射锁之后，按固定顺序读取需解除的配置。"""
    identifier = str(mapping.id)
    image = db.get(ImageModelSettings, 1, with_for_update=True, populate_existing=True)
    policies = [policy for policy in db.scalars(select(UserModelPolicy).order_by(UserModelPolicy.user_id)
                                                .execution_options(populate_existing=True))
                if policy.default_model == identifier or identifier in (policy.available_models or [])]
    bindings = db.scalars(select(LLMProviderConfig).where(
        LLMProviderConfig.site_provider_id == mapping.id, LLMProviderConfig.active.is_(True),
        LLMProviderConfig.enabled.is_(True)).order_by(LLMProviderConfig.id).with_for_update()
        .execution_options(populate_existing=True)).all()
    return RemovalImpact(settings, mapping, image, policies, bindings)
