"""站点概览只读投影；按各业务域的记录呈现可确认的事实。"""

from collections import Counter
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import ValidationError
from sqlalchemy import func, select

from app.billing.admin_usage import (
    as_uuid, consumption_rows, credit_string, measurement_gaps, obj, usage_totals, utc, within,
)
from app.cloud_computer.runtime import Configuration as CloudConfiguration
from app.identity.site_admin import overview as account_overview
from app.identity.site_auth import reveal, site_admin
from app.infra.db import get_db
from app.infra.storage_backend import PROVIDER_IDS, active_settings
from app.models import (
    CatalogModel, CloudComputerSettings, ImageTask, ModelBillingSettings, ModelUsageRequest,
    ProductSuggestion, SiteAuditEvent, SiteSearchSettings, UsageEvent,
)
from app.operations.site_audit import RETENTION_DAYS
from app.payments import orders, recharge
from app.search.settings import runtime_config as search_config

router = APIRouter(prefix="/site/admin/operations", tags=["site-admin-operations"])
CONFIG_CHANGES = (
    "models.unified_model_created", "models.unified_model_updated", "models.unified_prices_updated",
    "models.base_prices_updated", "models.default_multiplier_updated", "models.multiplier_override_updated",
    "models.search_default_updated", "models.default_selected", "models.created", "models.batch_created",
    "models.updated", "models.deleted", "models.migrated", "model_connections.created", "model_connections.updated",
    "model_connections.deleted", "model_connections.sync_applied", "image_models.updated", "search.updated",
    "storage.updated", "storage.migrated", "storage.quotas_updated", "payment.settings_updated",
    "payment.recharge_settings_updated", "site.settings_updated", "auth.settings_updated", "billing.template_updated",
    "billing.shared_pricing_activated", "cloud_computer.settings_updated", "site.skill_created", "site.skill_updated",
    "site.skill_deleted",
)
CONFIG_TARGET_TYPES = {"catalog_model", "search_model_settings", "model_provider", "model_connection",
                       "image_model_settings", "search_settings", "storage", "payment_config", "recharge_config",
                       "site_settings", "auth_settings", "pricing_template", "pricing", "cloud_computer_settings", "site_skill"}


def count(db, entity, *filters):
    return db.scalar(select(func.count()).select_from(entity).where(*filters))


def change_target(value):
    # 现有配置变更的目标都是实体 UUID、数值版号或明确的迁移标识。
    return value if value and (as_uuid(value) or value.isascii() and value.isdigit() or value == "migration") else None


def recent_changes(db, now):
    rows = db.execute(select(SiteAuditEvent.id, SiteAuditEvent.action, SiteAuditEvent.target_type,
                             SiteAuditEvent.target_id, SiteAuditEvent.created_at).where(
        SiteAuditEvent.action.in_(CONFIG_CHANGES), SiteAuditEvent.result == "success",
        SiteAuditEvent.created_at >= now - timedelta(days=RETENTION_DAYS), SiteAuditEvent.created_at < now,
    ).order_by(SiteAuditEvent.created_at.desc(), SiteAuditEvent.id.desc()).limit(10))
    return [{"id": str(row.id), "action": row.action,
             "target_type": row.target_type if row.target_type in CONFIG_TARGET_TYPES else None,
             "target_id": change_target(row.target_id), "created_at": utc(row.created_at).isoformat()} for row in rows]


def payment_configuration(db):
    enabled = False
    try:
        for provider in orders.PAYMENT_PROVIDERS:
            settings, _ = orders.effective_settings(db, provider_key=provider)
            enabled |= settings.ezfp_enabled if provider == orders.EZFP_PROVIDER_KEY else settings.zhifux_enabled
        if not enabled:
            return "disabled"
        config = recharge.current_config(db)
        packages, custom = recharge.config_options(config)
        return "configured" if (packages or custom) and recharge.available_methods(db, config) else "incomplete"
    except (HTTPException, ValidationError, ValueError, TypeError):
        return "incomplete"


def readable_credentials(*values):
    try:
        return all(value and reveal(value).strip() for value in values)
    except (HTTPException, AttributeError, ValueError, TypeError):
        return False


def service_configurations(db, readiness):
    storage = active_settings(db)
    storage_state = "incomplete"
    if (storage and storage.provider in PROVIDER_IDS and storage.bucket and storage.region
            and readable_credentials(storage.encrypted_secret_id, storage.encrypted_secret_key)):
        storage_state = "configured"
    search = db.get(SiteSearchSettings, 1)
    billing = db.get(ModelBillingSettings, 1)
    search_state = ("disabled" if not search or not search.enabled else "configured"
                    if billing and billing.enabled and search_config(db) else "incomplete")
    cloud = db.get(CloudComputerSettings, 1)
    cloud_state = "disabled"
    if cloud and cloud.enabled:
        cloud_state = "incomplete"
        config = obj(cloud.config)
        if (readable_credentials(cloud.encrypted_api_key) and storage_state == "configured" and storage.provider == "oss"
                and all(config.get(key) for key in ("region", "template", "specification", "oss_role_arn"))):
            try:
                if CloudConfiguration.model_validate(config).credits_per_minute is not None:
                    cloud_state = "configured"
            except ValidationError:
                pass
    # 配置合格只意味着有可核对的设置；这里没有实时探测，也不宣称外部服务健康。
    return [{"key": key, "configuration_status": state, "runtime_status": "unknown", "href": href}
            for key, state, href in (
                ("model_serving", "configured" if readiness["ready"] or readiness["partial"] else
                    "incomplete" if readiness["total"] else "unknown", "/admin/unified-models"),
                ("web_search", search_state, "/admin/search"),
                ("storage", storage_state, "/admin/storage"),
                ("payments", payment_configuration(db), "/admin/payments"),
                ("cloud_computer", cloud_state, "/admin/cloud-computer"),
            )]


@router.get("/overview")
def operations_overview(db=Depends(get_db), actor=Depends(site_admin)):
    from app.billing.model_readiness import load_model_readiness

    now = datetime.now(timezone.utc)
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    window = {"start": today, "end": now}
    scope = consumption_rows(**window).subquery()
    consumed = db.scalar(select(func.sum(-scope.c.amount)))
    summary, _ = usage_totals(db, **window)
    metered = select(UsageEvent.account_id).where(UsageEvent.units > 0, *within(UsageEvent.created_at, today, now))
    sign_ins = select(SiteAuditEvent.actor_user_id).where(
        SiteAuditEvent.actor_user_id.is_not(None), SiteAuditEvent.result == "success",
        SiteAuditEvent.action.in_(("auth.login", "auth.register", "auth.bootstrap")),
        *within(SiteAuditEvent.created_at, today, now))
    active_accounts = db.scalar(select(func.count()).select_from(metered.union(sign_ins).subquery()))
    metered_accounts = db.scalar(select(func.count()).select_from(metered.distinct().subquery()))
    models = db.scalars(select(CatalogModel).where(CatalogModel.retired_at.is_(None))).all()
    statuses = Counter(item["status"] for item in load_model_readiness(db, models).values())
    readiness = {"total": len(models), **{status: statuses[status] for status in ("ready", "partial", "blocked")}}
    todos = [
        {"key": "pending_feedback", "count": count(db, ProductSuggestion, ProductSuggestion.status == "pending"),
         "href": "/admin/feedback?status=pending"},
        {"key": "image_review", "count": count(db, ImageTask, ImageTask.status.in_(("uncertain", "save_failed"))),
         "href": "/admin/default-models"},
        {"key": "pending_settlements", "count": count(db, ModelUsageRequest, ModelUsageRequest.status == "pending"),
         "href": "/admin/model-usage"},
        {"key": "blocked_models", "count": readiness["partial"] + readiness["blocked"],
         "href": "/admin/unified-models"},
    ]
    return {"accounts": account_overview(db, actor),
            "today": {"from_date": today.isoformat(), "to_date": now.isoformat(), "timezone": "UTC",
                      "active_accounts": active_accounts, "metered_active_accounts": metered_accounts,
                      "model_calls": summary["model_calls"],
                      "consumed_credits": credit_string(consumed if consumed is not None else 0), "model_usage": summary,
                      "measurement_gaps": measurement_gaps(db, **window)},
            "model_readiness": readiness, "todos": todos, "services": service_configurations(db, readiness),
            "recent_changes": recent_changes(db, now)}
