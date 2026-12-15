"""Rerank 适配器。

供应商路由负责提供 quote；本模块只负责标准协议、响应校验和安全失败回退。
未知结果不重放请求，也不会修改原候选排序。
"""

import math
from dataclasses import dataclass
from typing import Any, Sequence

import httpx

from app.model_runtime.responses import api_root


class RerankProviderError(RuntimeError):
    """Rerank 返回不可用或请求结果不确定。"""

    def __init__(self, message: str, *, uncertain: bool = False, status: int | None = None):
        super().__init__(message)
        self.uncertain = uncertain
        self.status = status


@dataclass(frozen=True)
class RerankOutcome:
    """排序结果及上游原始分数。"""

    indexes: list[int]
    scores: dict[int, float]
    model: str | None
    input_tokens: int | None = None


def _quote_value(quote: Any, name: str, default: Any = None) -> Any:
    if isinstance(quote, dict):
        return quote.get(name, default)
    return getattr(quote, name, default)


def rerank_candidates(
    query: str,
    documents: Sequence[str],
    quote: Any,
    *,
    top_n: int | None = None,
    timeout: float = 30.0,
    transport: Any = None,
) -> RerankOutcome:
    """调用 OpenAI-compatible `/rerank`，失败由调用方保留原排序。

    Args:
        query: 用户查询文本。
        documents: 已完成权限过滤的候选文本。
        quote: route-sol 返回的不可变 RoutingQuote。
        top_n: 返回候选上限。
        timeout: 单次请求超时。
        transport: 测试使用的 httpx transport。
    Raises:
        RerankProviderError: 配置、协议或请求结果无效。
    """
    if not documents:
        return RerankOutcome([], {}, _quote_value(quote, "provider_model"))
    base_url = _quote_value(quote, "base_url")
    api_key = _quote_value(quote, "api_key")
    model = _quote_value(quote, "provider_model") or _quote_value(quote, "model")
    if not base_url or not model or not api_key:
        raise RerankProviderError("Rerank 路由未配置")
    payload = {"model": model, "query": query, "documents": list(documents),
               "top_n": top_n or len(documents), "return_documents": False}
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
    url = api_root(str(base_url))
    if not url.endswith("/rerank"):
        url += "/rerank"
    try:
        if transport is None:
            response = httpx.post(url, headers=headers, json=payload, timeout=timeout)
        else:
            with httpx.Client(transport=transport) as client:
                response = client.post(url, headers=headers, json=payload, timeout=timeout)
    except httpx.HTTPError as exc:
        uncertain = not isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout))
        raise RerankProviderError("Rerank request failed", uncertain=uncertain) from exc
    if response.status_code >= 400:
        raise RerankProviderError(f"Rerank provider returned HTTP {response.status_code}",
                                  status=response.status_code, uncertain=response.status_code >= 500)
    try:
        body = response.json()
    except ValueError as exc:
        raise RerankProviderError("Rerank provider returned invalid JSON", uncertain=True) from exc
    results = body.get("results") if isinstance(body, dict) else None
    if not isinstance(results, list) or not results:
        raise RerankProviderError("Rerank response contains no results", uncertain=True)
    parsed: list[tuple[int, float]] = []
    seen: set[int] = set()
    for item in results:
        if not isinstance(item, dict) or type(item.get("index")) is not int:
            raise RerankProviderError("Rerank result is missing an integer index", uncertain=True)
        index = item["index"]
        score = item.get("relevance_score", item.get("score"))
        if (index < 0 or index >= len(documents) or index in seen
                or type(score) not in (int, float) or not math.isfinite(score)):
            raise RerankProviderError("Rerank response contains an invalid item", uncertain=True)
        seen.add(index)
        parsed.append((index, float(score)))
    parsed.sort(key=lambda pair: pair[1], reverse=True)
    usage = body.get("usage")
    if not usage and isinstance(body.get("meta"), dict):
        usage = body["meta"].get("tokens") or body["meta"].get("billed_units")
    tokens = next((usage[key] for key in ("input_tokens", "prompt_tokens", "total_tokens")
                   if isinstance(usage, dict) and type(usage.get(key)) is int and 0 <= usage[key] <= 2_147_483_647), None)
    return RerankOutcome([index for index, _ in parsed], dict(parsed), model, tokens)
