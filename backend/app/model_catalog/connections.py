"""管理供应商连接、只读模型发现及连接诊断。"""
from datetime import datetime, timezone
import json
from time import monotonic
from typing import Literal
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, SecretStr
from sqlalchemy import select

from app.infra.db import get_db
from app.model_catalog.providers import _encrypt_api_key, _decrypt_api_key, validate_base_url
from app.billing.pricing import settings_locked
from app.billing.amounts import decimal_string
from app.billing.model_pricing import ModelMultiplier
from app.models import ModelConnection, SiteModelProvider
from app.identity.site_auth import site_admin
from app.operations.site_audit import record

router = APIRouter(prefix="/site/admin/model-connections", tags=["site-admin"])
ConnectionProtocol = Literal["chat_completions", "responses", "anthropic", "gemini",
    "openai_images", "openai_responses_images", "gemini_images", "openai_embeddings",
    "gemini_embeddings", "openai_rerank", "cohere_rerank", "custom"]
CHAT_PROTOCOLS = {"chat_completions", "responses", "anthropic", "gemini"}
GEMINI_PROTOCOLS = {"gemini", "gemini_images", "gemini_embeddings"}
PLATFORMS = [
    {"id": "deepseek", "name": "DeepSeek", "base_url": "https://api.deepseek.com", "adapter": "deepseek"},
    {"id": "bailian", "name": "阿里云百炼", "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1", "adapter": "bailian"},
    {"id": "openai", "name": "OpenAI", "base_url": "https://api.openai.com/v1", "adapter": "openai"},
    {"id": "anthropic", "name": "Anthropic", "base_url": "https://api.anthropic.com/v1", "adapter": "none"},
    {"id": "gemini", "name": "Google Gemini", "base_url": "https://generativelanguage.googleapis.com/v1beta", "adapter": "none"},
    {"id": "custom", "name": "自定义兼容接口", "base_url": "", "adapter": "none"},
]


class ConnectionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=120)
    website_url: str = Field(default="", max_length=1000)
    platform: Literal["deepseek", "bailian", "openai", "anthropic", "gemini", "custom"] = "custom"
    api_protocol: ConnectionProtocol
    base_url: str = Field(min_length=1, max_length=1000)
    api_key: SecretStr | None = Field(default=None, min_length=1)
    timeout_seconds: int = Field(default=60, ge=1, le=600, strict=True)
    enabled: bool = True
    default_multiplier: ModelMultiplier | None = None
    version: int = Field(default=0, ge=0, strict=True)


class ConnectionVersion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1, strict=True)


def connection_writer(request: Request, db=Depends(get_db), actor=Depends(site_admin)):
    try:
        yield actor
    except Exception:
        db.rollback()
        record(db, actor, "model_connections.management_failed", "model_connection",
            request.path_params.get("identifier", "new"), request=request, result="failure")
        db.commit()
        raise


def connection_for(db, row, *, refresh=False):
    return db.get(ModelConnection, row.connection_id, populate_existing=refresh)


def lock_connection(db, identifier, version=None):
    row = db.get(ModelConnection, identifier, with_for_update=True, populate_existing=True)
    if row is None or row.deleted_at is not None:
        raise HTTPException(404, "供应商连接不存在")
    if version is not None and row.version != version:
        raise HTTPException(409, "供应商连接已更新，请重新加载后保存")
    return row


def read_connection(db, row):
    from app.model_catalog.shared_providers import mapping_availability
    models = db.scalars(select(SiteModelProvider).where(SiteModelProvider.connection_id == row.id)).all()
    return {"id": str(row.id), "name": row.name, "platform": row.platform,
        "api_protocol": row.api_protocol, "website_url": row.website_url,
        "base_url": row.base_url, "timeout_seconds": row.timeout_seconds,
        "has_api_key": bool(row.encrypted_api_key), "enabled": row.enabled, "version": row.version,
        "default_multiplier": decimal_string(row.default_multiplier),
        "model_count": len(models), "available_model_count": sum(
            mapping_availability(model, row) is None for model in models)}


@router.get("/platforms")
def platforms(actor=Depends(site_admin)):
    return PLATFORMS


@router.get("/model-presets")
def model_presets(actor=Depends(site_admin)):
    # Exact official IDs only. Applying a preset is an explicit administrator action.
    return [{"platform": "deepseek", "model": model, "context_capacity": 1_000_000,
        "max_output_tokens": 384_000, "source": "https://api-docs.deepseek.com/quick_start/pricing",
        "verified_at": "2026-10-29", "thinking": {
            "kind": "effort", "adapter": "deepseek", "options": [
                {"id": "off", "label": "关闭", "value": "disabled"},
                {"id": "low", "label": "低", "value": "low"},
                {"id": "high", "label": "高", "value": "high"},
                {"id": "max", "label": "最高", "value": "max"}], "default_option_id": "high"}}
        for model in ("deepseek-flash", "deepseek-v4-pro")]


@router.get("/video-adapters")
def video_adapters(actor=Depends(site_admin)):
    from .video import ADAPTERS, DEFAULT
    from .parameters import VideoConfig

    return {"default": DEFAULT, "defaults": VideoConfig(), "adapters": [
        {"id": key, "name": item.name, "host": item.host, "model": item.model, "protocol": item.protocol,
         "edit": item.edit, "specs": [{"size": s.size, "seconds": s.seconds, "first_frame": s.first_frame}
                                      for s in item.specs]} for key, item in ADAPTERS.items()]}


@router.get("/image-presets")
def image_presets(actor=Depends(site_admin)):
    from app.images.presets import catalog
    return catalog()


@router.get("")
def list_connections(db=Depends(get_db), actor=Depends(site_admin)):
    return [read_connection(db, row) for row in db.scalars(select(ModelConnection).order_by(ModelConnection.created_at))]


@router.get("/{identifier}")
def get_connection(identifier: UUID, db=Depends(get_db), actor=Depends(site_admin)):
    row = db.get(ModelConnection, identifier)
    if row is None or row.deleted_at is not None:
        raise HTTPException(404, "供应商连接不存在")
    return read_connection(db, row)


def apply_connection(row, payload):
    if not payload.name.strip():
        raise HTTPException(422, "请填写供应商名称")
    row.name, row.platform = payload.name.strip(), payload.platform
    row.website_url = validate_base_url(payload.website_url) if payload.website_url else ""
    row.base_url = validate_base_url(payload.base_url)
    from app.model_runtime.responses import endpoint
    if payload.api_protocol in ("chat_completions", "responses"):
        endpoint(row.base_url, payload.api_protocol)
    row.api_protocol = payload.api_protocol
    row.timeout_seconds, row.enabled = payload.timeout_seconds, payload.enabled
    if payload.default_multiplier is not None:
        row.default_multiplier = payload.default_multiplier
    if payload.api_key:
        row.encrypted_api_key = _encrypt_api_key(payload.api_key.get_secret_value())
    if row.enabled and not row.encrypted_api_key:
        raise HTTPException(422, "启用前请填写供应商密钥")


@router.post("", status_code=201)
def create_connection(payload: ConnectionInput, db=Depends(get_db), actor=Depends(connection_writer)):
    settings_locked(db)
    row = ModelConnection(encrypted_api_key="", version=1)
    apply_connection(row, payload)
    db.add(row)
    db.flush()
    record(db, actor, "model_connections.created", "model_connection", row.id,
           details={"fields": sorted(payload.model_fields_set - {"api_key"})})
    db.commit()
    return read_connection(db, row)


@router.put("/{identifier}")
def update_connection(identifier: UUID, payload: ConnectionInput, db=Depends(get_db), actor=Depends(connection_writer)):
    settings_locked(db)
    row = lock_connection(db, identifier, payload.version)
    from app.model_runtime.responses import validate_thinking
    from app.model_catalog.thinking import resolve_thinking
    for model in db.scalars(select(SiteModelProvider).where(SiteModelProvider.connection_id == identifier)):
        try:
            validate_thinking(model.chat_protocol, resolve_thinking(model).select())
        except ValueError as exc:
            raise HTTPException(422, f"{model.name}：{exc}") from None
    apply_connection(row, payload)
    row.version += 1
    record(db, actor, "model_connections.updated", "model_connection", row.id,
           details={"fields": sorted(payload.model_fields_set - {"api_key"})})
    db.commit()
    return read_connection(db, row)


@router.delete("/{identifier}", status_code=204)
def delete_connection(identifier: UUID, payload: ConnectionVersion, db=Depends(get_db), actor=Depends(connection_writer)):
    settings_locked(db)
    row = lock_connection(db, identifier, payload.version)
    if db.scalar(select(SiteModelProvider.id).where(SiteModelProvider.connection_id == identifier,
                                                  SiteModelProvider.deleted_at.is_(None)).limit(1)):
        raise HTTPException(409, "此供应商仍有上游模型映射，请先移除这些映射再删除供应商")
    # 保留关联身份，不保留能访问上游的地址或凭据。
    row.deleted_at = datetime.now(timezone.utc)
    row.enabled = False
    row.base_url = row.website_url = row.encrypted_api_key = ""
    row.version += 1
    record(db, actor, "model_connections.deleted", "model_connection", row.id)
    db.commit()


def discover_models(url, secret, timeout, protocol="chat_completions"):
    # 列表有体积和时间上限，不向重定向目标转发凭据。
    try:
        deadline = monotonic() + min(timeout, 10)
        from app.model_runtime.responses import api_root
        root = api_root(url)
        for suffix in ("/images/generations", "/images/edits", "/embeddings", "/rerank"):
            if root.endswith(suffix):
                root = root[:-len(suffix)]
                break
        gemini = protocol in GEMINI_PROTOCOLS
        if gemini and not root.endswith(("/v1", "/v1beta")):
            root += "/v1beta"
        headers = {"x-goog-api-key": secret} if gemini else {"x-api-key": secret, "anthropic-version": "2023-06-01"} if protocol == "anthropic" else {"Authorization": f"Bearer {secret}"}
        with httpx.stream("GET", f"{root}/models",
                headers=headers, timeout=min(timeout, 10),
                follow_redirects=False) as response:
            if response.status_code != 200:
                raise HTTPException(502, "未能获取模型列表，请检查连接或手动添加模型")
            raw = bytearray()
            for chunk in response.iter_bytes():
                if monotonic() > deadline:
                    raise HTTPException(502, "获取模型列表超时，请重试或手动添加模型")
                raw.extend(chunk)
                if len(raw) > 1024 * 1024:
                    raise HTTPException(502, "模型列表过大，请手动添加模型")
        data = json.loads(raw)
        entries = data.get("models" if gemini or protocol == "cohere_rerank" else "data") if isinstance(data, dict) else None
        if not isinstance(entries, list):
            raise ValueError("invalid model list")
        field = "name" if gemini or protocol == "cohere_rerank" else "id"
        aliases = (item[field].strip() for item in entries if isinstance(item, dict) and isinstance(item.get(field), str))
        aliases = (alias.removeprefix("models/") for alias in aliases) if gemini else aliases
        return sorted({alias for alias in aliases if 0 < len(alias) <= 200})[:1000]
    except (httpx.HTTPError, ValueError, TypeError):
        raise HTTPException(502, "未能获取模型列表，请检查连接或手动添加模型") from None


@router.post("/{identifier}/models/discover")
def discover(identifier: UUID, payload: ConnectionVersion, db=Depends(get_db), actor=Depends(site_admin)):
    config = discovery_config(db, identifier, payload.version)
    url, secret, timeout, protocol, version = config
    try:
        models = discovered_catalog(config)
    except HTTPException:
        record(db, actor, "model_connections.discovered", "model_connection", identifier, result="failure")
        db.commit()
        raise
    lock_connection(db, identifier, version)
    record(db, actor, "model_connections.discovered", "model_connection", identifier, details={"count": len(models)})
    db.commit()
    return {"models": models, "connection_version": version}


def discovery_config(db, identifier, version):
    """冻结连接参数并提交读事务，不在联网期间持有锁。"""
    row = lock_connection(db, identifier, version)
    try:
        secret = _decrypt_api_key(row.encrypted_api_key)
    except Exception:
        raise HTTPException(503, "连接密钥暂不可用，请重新保存密钥") from None
    if not secret:
        raise HTTPException(422, "请先保存供应商密钥")
    config = row.base_url, secret, row.timeout_seconds, row.api_protocol, row.version
    db.commit()
    return config


def discovered_catalog(config):
    url, secret, timeout, protocol, _version = config
    return discover_models(url, secret, timeout, protocol)


@router.post("/{identifier}/test")
def test_connection(identifier: UUID, payload: ConnectionVersion, db=Depends(get_db), actor=Depends(site_admin)):
    """使用只读列表检测连接；不发起任何模型推理。"""
    config = discovery_config(db, identifier, payload.version)
    version = config[4]
    started = monotonic()
    result = {"ok": False, "protocol": config[3], "capabilities": [], "error_code": None, "error_message": None}
    try:
        models = discovered_catalog(config)
        result.update(ok=True, model_count=len(models))
    except HTTPException as exc:
        result.update(error_code="discovery_failed", error_message=exc.detail)
    result["latency_ms"] = round((monotonic() - started) * 1000)
    lock_connection(db, identifier, version)
    record(db, actor, "model_connections.tested", "model_connection", identifier,
        result="success" if result["ok"] else "failure", details={"count": result.get("model_count", 0)})
    db.commit()
    return result
