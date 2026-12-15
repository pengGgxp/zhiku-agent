"""Embedding 空间身份与向量索引切换的共用规则。

空间身份是配置快照的精确指纹。它不能由向量维度推断，且不包含任何密钥。
"""

import hashlib
import json
from typing import Any
from uuid import UUID

from fastapi import HTTPException

from .embedding import EmbeddingConfigurationError


def canonical_space(descriptor: dict[str, Any]) -> dict[str, Any]:
    """返回可持久化的、无凭据的空间描述。

    Args:
        descriptor: 路由返回的模型、映射和连接身份。
    Returns:
        只含稳定身份字段的字典。
    """
    allowed = (
        "type", "model_id", "mapping_id", "connection_id", "upstream_model",
        "protocol", "revision", "dimension", "endpoint_digest",
    )
    result = {key: descriptor.get(key) for key in allowed if descriptor.get(key) is not None}
    result.setdefault("type", "managed")
    return result


def space_key(descriptor: dict[str, Any]) -> str:
    """根据完整空间身份生成稳定键；绝不按维度判断兼容。"""
    encoded = json.dumps(canonical_space(descriptor), ensure_ascii=False,
                         sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:64]


def spaces_equal(left: dict[str, Any] | None, right: dict[str, Any] | None) -> bool:
    """只有完整规范化身份一致时才认为向量可复用。"""
    return bool(left and right and canonical_space(left) == canonical_space(right))


def endpoint_digest(base_url: str) -> str:
    return hashlib.sha256(base_url.rstrip("/").encode("utf-8")).hexdigest()


def legacy_space(provider) -> dict:
    status = provider.status
    if not status.configured or status.dimension != 1024:
        raise EmbeddingConfigurationError("旧索引仅支持现有 1024 维环境配置")
    return canonical_space({"type": "legacy", "dimension": 1024,
        "upstream_model": status.model, "protocol": "openai-compatible",
        "endpoint_digest": endpoint_digest(provider._base_url)})


def managed_route(db, account_id, target=None):
    """返回统一路由和精确空间；固定映射不允许回退到其他向量空间。"""
    from app.model_catalog.routing import resolve_candidates
    from app.models import SearchModelSettings

    if target:
        model_id, mapping_id = UUID(target["model_id"]), UUID(target["mapping_id"])
    else:
        settings = db.get(SearchModelSettings, 1, populate_existing=True)
        if settings is None or settings.embedding_model_id is None:
            return None, None
        model_id, mapping_id = settings.embedding_model_id, None
    quotes = resolve_candidates(db, capability="embedding", account_id=account_id, platform=True,
                                model_id=model_id, preferred_mapping_id=mapping_id)
    if not quotes:
        raise HTTPException(503, "所选 Embedding 标准模型不可用")
    quote = quotes[0]
    dimension = quote.embedding_dimension
    revision = quote.embedding_revision
    if type(dimension) is not int or not 1 <= dimension <= 16000 or not revision:
        raise EmbeddingConfigurationError("Embedding 映射缺少有效的维度或空间版本")
    descriptor = canonical_space({"type": "managed", "model_id": str(quote.model_id),
        "mapping_id": str(quote.mapping_id), "connection_id": str(quote.connection_id),
        "upstream_model": quote.provider_model, "protocol": quote.api_protocol,
        "revision": revision, "dimension": dimension, "endpoint_digest": endpoint_digest(quote.base_url)})
    if target and not spaces_equal(target, descriptor):
        raise EmbeddingConfigurationError("Embedding 空间配置已变化，无法复用已生成向量")
    return {"provider_model": quote.provider_model, "provider_name": quote.provider_name,
            "base_url": quote.base_url, "api_key": quote.api_key, "dimension": dimension,
            "timeout_seconds": quote.timeout_seconds, "api_protocol": quote.api_protocol}, descriptor


def active_vector(chunk, document):
    if (document.embedding_space or {}).get("type") == "managed":
        return chunk.catalog_embedding
    return chunk.embedding


def clear_staging(document) -> None:
    document.pending_embedding_space = None
    for chunk in document.chunks:
        chunk.pending_embedding = None
