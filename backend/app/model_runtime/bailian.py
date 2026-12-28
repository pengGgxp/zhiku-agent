"""百炼原生检索端点。保留供应商配置的地域域名和端口。"""
from urllib.parse import urlsplit


def endpoint(base_url: str, capability: str) -> str:
    path = {
        "embedding": "/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding",
        "rerank": "/api/v1/services/rerank/text-rerank/text-rerank",
    }[capability]
    return urlsplit(base_url)._replace(path=path, query="", fragment="").geturl()
