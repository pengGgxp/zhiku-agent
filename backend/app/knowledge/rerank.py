"""Rerank 适配器。

供应商路由负责提供 quote；本模块只负责标准协议、响应校验和安全失败回退。
未知结果不重放请求，也不会修改原候选排序。
"""

import math
from dataclasses import dataclass
from typing import Any, Sequence

import httpx
from .visual import measured_input

from app.model_catalog.routing import ProviderCallError
from app.model_runtime import bailian
from app.model_runtime.responses import api_root


class RerankProviderError(ProviderCallError):
    """Rerank 返回不可用或请求结果不确定。"""

    def __init__(self, message: str, *, uncertain: bool = False, status: int | None = None,
                 retry_safe: bool = False):
        super().__init__(message, retry_safe=retry_safe and not uncertain)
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


def rerank_request(query, documents, quote, top_n):
    """按线路协议构造一次重排请求。"""
    base_url = _quote_value(quote, "base_url")
    api_key = _quote_value(quote, "api_key")
    model = _quote_value(quote, "provider_model") or _quote_value(quote, "model")
    if not base_url or not model or not api_key:
        raise RerankProviderError("Rerank 路由未配置", retry_safe=True)
    inputs = {"query": query, "documents": list(documents)}
    params = {"top_n": top_n or len(documents), "return_documents": False}
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
    if _quote_value(quote, "api_protocol") == "bailian_rerank":
        if any(isinstance(item, dict) for item in documents):
            inputs = {"query": {"text": query}, "documents": [
                item if isinstance(item, dict) else {"text": item} for item in documents]}
            params.pop("return_documents")
        return bailian.endpoint(str(base_url), "rerank"), headers, {"model": model, "input": inputs, "parameters": params}
    url = api_root(str(base_url))
    return url if url.endswith("/rerank") else url + "/rerank", headers, {"model": model, **inputs, **params}


def rerank_candidates(
    query: str,
    documents: Sequence[str | dict],
    quote: Any,
    *,
    top_n: int | None = None,
    timeout: float = 30.0,
    transport: Any = None,
) -> RerankOutcome:
    """调用线路指定的重排接口，失败由调用方保留原排序。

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
    url, headers, payload = rerank_request(query, documents, quote, top_n)
    try:
        if transport is None:
            response = httpx.post(url, headers=headers, json=payload, timeout=timeout)
        else:
            with httpx.Client(transport=transport) as client:
                response = client.post(url, headers=headers, json=payload, timeout=timeout)
    except httpx.HTTPError as exc:
        # 建连或连接池失败时尚未发送请求；写入、读取和协议错误不能证明未执行。
        before_send = isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout))
        raise RerankProviderError("Rerank request failed", uncertain=not before_send, retry_safe=before_send) from exc
    status = response.status_code
    if status != 200:
        # 与图片适配器一致：只在明确鉴权失败或限流拒绝时换线，不能绕过 403 策略拒绝。
        raise RerankProviderError(f"Rerank provider returned HTTP {status}", status=status,
            uncertain=status not in (400, 401, 403, 404, 422, 429), retry_safe=status in (401, 429))
    try:
        body = response.json()
    except ValueError as exc:
        raise RerankProviderError("Rerank provider returned invalid JSON", uncertain=True) from exc
    return parse_rerank(body, len(documents), quote)


def parse_rerank(body, count, quote):
    """按原候选索引校验分数，保留外层用量。"""
    model = _quote_value(quote, "provider_model") or _quote_value(quote, "model")
    native = _quote_value(quote, "api_protocol") == "bailian_rerank"
    output = body.get("output") if native and isinstance(body, dict) else body
    results = output.get("results") if isinstance(output, dict) else None
    if not isinstance(results, list) or not results:
        raise RerankProviderError("Rerank response contains no results", uncertain=True)
    parsed: list[tuple[int, float]] = []
    seen: set[int] = set()
    for item in results:
        if not isinstance(item, dict) or type(item.get("index")) is not int:
            raise RerankProviderError("Rerank result is missing an integer index", uncertain=True)
        index = item["index"]
        score = item.get("relevance_score", item.get("score"))
        try:
            finite = type(score) in (int, float) and math.isfinite(score)
        except OverflowError:
            finite = False
        if index < 0 or index >= count or index in seen or not finite:
            raise RerankProviderError("Rerank response contains an invalid item", uncertain=True)
        seen.add(index)
        parsed.append((index, float(score)))
    parsed.sort(key=lambda pair: pair[1], reverse=True)
    usage = body.get("usage")
    if not usage and isinstance(body.get("meta"), dict):
        usage = body["meta"].get("tokens") or body["meta"].get("billed_units")
    tokens = measured_input(usage)
    return RerankOutcome([index for index, _ in parsed], dict(parsed), model, tokens)
