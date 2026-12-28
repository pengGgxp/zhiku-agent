import math
import re
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import String, func, or_, select
from sqlalchemy.orm import Session

from app.model_catalog.providers import lock_model_admission
from ..identity.auth import Access
from .ingestion.embedding import EmbeddingConfigurationError, EmbeddingProviderError, OpenAICompatibleEmbeddingProvider
from .ingestion.embedding_space import managed_route, space_key
from .visual import visual_kind, original_pdf, picture, visual_model
from ..models import Chunk, Document, DocumentStatus, EmbeddingStatus, KnowledgeBaseStatus, QueryTrace
from .schemas import ChunkRead, QueryTraceRead, RetrievalRead, SearchResult
from .rerank import RerankProviderError, rerank_candidates
from .search_usage import abort_call, record_rerank_attempts, reserve_call, reserve_rerank, settle_measured


def _rerank_quotes(db, account_id):
    from app.model_catalog.routing import resolve_candidates
    from app.models import SearchModelSettings

    settings = db.get(SearchModelSettings, 1, populate_existing=True)
    if settings is None or settings.rerank_model_id is None:
        return []
    # 只保护会登记在途快照的受管调用，不给纯词法检索加锁。
    lock_model_admission(db)
    quotes = resolve_candidates(db, capability="rerank", account_id=account_id, platform=True,
                                model_id=settings.rerank_model_id)
    if not quotes:
        raise HTTPException(503, "所选 Rerank 标准模型不可用")
    return quotes


def _check_library(db, access, library_id):
    library = access.revalidate(db).library(db, library_id)
    if library.status == KnowledgeBaseStatus.ARCHIVED:
        raise HTTPException(409, "知识库已归档，无法检索")
    return library


def _vector_candidates(db, scope, column, keys, vector, limit):
    condition = Document.embedding_space_key.in_([key for key in keys if key is not None])
    if None in keys:
        condition = or_(condition, Document.embedding_space_key.is_(None))
    filters = (*scope, condition, Chunk.embedding_status == EmbeddingStatus.READY, column.is_not(None))
    if db.get_bind().dialect.name != "postgresql":
        # 仅 SQLite 测试环境使用精确计算；实际存储走 pgvector。
        result = []
        for chunk, filename, values in db.execute(select(Chunk, Document.filename, column)
                .join(Document).where(*filters)):
            if len(values) != len(vector):
                continue
            norm = math.hypot(*values) * math.hypot(*vector)
            if norm:
                result.append((chunk, filename, 1 - sum(a*b for a, b in zip(values, vector)) / norm))
        return sorted(result, key=lambda item: item[2])[:limit]
    distance = column.cosine_distance(vector)
    if column is Chunk.catalog_embedding:
        filters += (func.vector_dims(column) == len(vector),)
    return db.execute(select(Chunk, Document.filename, distance.label("vector_distance"))
        .join(Document).where(*filters).order_by(distance).limit(limit)).all()


def _scoped_vectors(db, scope, library, access, trace_id, query, limit):
    # 只从本次授权作用域内确实有向量的 READY 文档收集空间；同空间一次请求。
    # PostgreSQL JSON 没有等号运算符；按索引键分组后读取一条文档描述。
    keyed = select(Document.embedding_space_key, func.min(Document.id.cast(String)).label("sample_id"))
    keyed = keyed.where(*scope, select(Chunk.id).where(Chunk.document_id == Document.id,
        Chunk.embedding_status == EmbeddingStatus.READY,
        or_(Chunk.embedding.is_not(None), Chunk.catalog_embedding.is_not(None))).exists())
    keyed = keyed.group_by(Document.embedding_space_key).order_by(Document.embedding_space_key).subquery()
    spaces = db.execute(select(keyed.c.embedding_space_key, Document.embedding_space)
        .join(Document, Document.id.cast(String) == keyed.c.sample_id)
        .order_by(keyed.c.embedding_space_key)).all()
    actor_id = access.user_id
    library_id, account_id = library.id, library.account_id
    lists, diagnostics = [], []
    for key, descriptor in spaces:
        if not descriptor or space_key(descriptor) != key:
            diagnostics.append({"space_key": key, "status": "incompatible"})
            continue
        if descriptor.get("type") in ("managed", "legacy"):
            legacy = descriptor["type"] == "legacy"
            receipt = {"space_key": key, "model_id": descriptor.get("model_id"),
                       "model": descriptor.get("upstream_model"),
                       "dimension": descriptor["dimension"], "status": "unavailable"}
            diagnostics.append(receipt)
            event_key = f"embedding:{key}"
            _check_library(db, access, library_id)
            try:
                lock_model_admission(db)
                quote, route = managed_route(db, account_id, None if legacy else descriptor)
                if legacy and route and (route["protocol"] not in ("openai_embeddings", "openai-compatible") or
                        any(route[field] != descriptor.get(field) for field in ("upstream_model", "endpoint_digest", "dimension"))):
                    receipt["status"] = "incompatible"
                    db.rollback()
                    continue
                if not quote:
                    db.rollback()
                    continue
                provider = OpenAICompatibleEmbeddingProvider(quote=quote)
                reservation = reserve_call(db, account_id, actor_id, trace_id, "embedding", event_key,
                    model_id=UUID(route["model_id"]), mapping_id=UUID(route["mapping_id"]))
                db.commit()
            except (HTTPException, EmbeddingConfigurationError):
                db.rollback()
                continue
            try:
                vector = provider.embed_texts([query])[0]
            except (EmbeddingProviderError, EmbeddingConfigurationError, IndexError) as exc:
                abort_call(db, account_id, reservation, uncertain=getattr(exc, "uncertain", False))
                db.commit()
                continue
            measured = settle_measured(db, account_id, actor_id, trace_id, "embedding",
                reservation, provider.last_input_tokens, event_key, metadata={"embedding_space_key": key})
            db.commit()
            receipt["status"] = "complete" if measured else "usage_missing"
            column = Chunk.embedding if legacy else Chunk.catalog_embedding
            if visual_model(route["upstream_model"]):
                crop = Chunk.source_locations[0]["block_type"].as_string() == "visual_crop"
                for condition in (crop.is_not(True), crop.is_(True)):
                    lists.append(_vector_candidates(db, (*scope, condition), column, [key], vector, limit))
            else:
                lists.append(_vector_candidates(db, scope, column, [key], vector, limit))
    return lists, diagnostics


def retrieve_knowledge_base(
    knowledge_base_id: UUID, query: str, db: Session, access: Access,
    *, result_limit: int = 20, document_ids: list[UUID] | None = None,
) -> RetrievalRead:
    knowledge_base = _check_library(db, access, knowledge_base_id)
    terms = [term for term in re.findall(r"\w+", query.casefold()) if term]
    trace_id = uuid4()
    lexical_rows = []
    rows = []
    corpus_rows = []
    lexical_scope = (
        Document.knowledge_base_id == knowledge_base_id,
        Document.status == DocumentStatus.READY,
        Document.is_active.is_(True),
    )
    if document_ids is not None:
        lexical_scope += (Document.id.in_(document_ids),)
    document_scope = lexical_scope
    # 升级或重建中的暂存页不能改变已发布的关键词结果。
    lexical_scope += (Chunk.embedding_status != EmbeddingStatus.PENDING,)
    chinese_terms = {term for term in terms if re.search(r"[一-鿿]", term)}
    if terms:
        corpus_rows = db.execute(
            select(Chunk.text, Chunk.token_count)
            .join(Document, Document.id == Chunk.document_id)
            .where(*lexical_scope)
        ).all()
        if db.get_bind().dialect.name == "postgresql":
            document_vector = func.to_tsvector("simple", Chunk.text)
            query_vector = func.websearch_to_tsquery("simple", " OR ".join(terms))
            rows = db.execute(
                select(Chunk, Document.filename)
                .join(Document, Document.id == Chunk.document_id)
                .where(*lexical_scope, or_(document_vector.op("@@")(query_vector),
                    *(Chunk.text.icontains(term, autoescape=True) for term in chinese_terms)))
            ).all()
        else:
            # SQLite is used by the unit-test harness only. Production uses
            # PostgreSQL's indexed full-text path above.
            rows = db.execute(
                select(Chunk, Document.filename)
                .join(Document, Document.id == Chunk.document_id)
                .where(
                    *lexical_scope,
                    or_(*[Chunk.text.ilike(f"%{term}%") for term in terms]),
                )
            ).all()
    if rows:
        corpus_size = max(len(corpus_rows), 1)
        average_length = sum(
            max(token_count, 1) for _, token_count in corpus_rows
        ) / corpus_size
        document_frequency = {
            term: sum(
                1 for text_value, _ in corpus_rows if term in text_value.casefold()
            )
            for term in terms
        }
        for chunk, filename in rows:
            tokens = re.findall(r"\w+", chunk.text.casefold())
            score = 0.0
            length = max(chunk.token_count, 1)
            for term in terms:
                frequency = chunk.text.casefold().count(term) if term in chinese_terms else tokens.count(term)
                if not frequency:
                    continue
                df = document_frequency[term]
                inverse_frequency = math.log(
                    1.0 + (corpus_size - df + 0.5) / (df + 0.5)
                )
                saturation = (
                    frequency * 2.0
                    / (
                        frequency
                        + 1.2 * (0.25 + 0.75 * length / max(average_length, 1.0))
                    )
                )
                score += inverse_frequency * saturation
            lexical_rows.append((chunk, filename, score))
    lexical_rows.sort(key=lambda item: item[2], reverse=True)

    # 每个空间独立分配向量排名，不能直接比较不同模型的向量距离。
    candidate_limit = max(result_limit, 40)
    smart_scope = (*document_scope, Document.search_mode == "smart")
    vector_lists, embedding_diagnostics = _scoped_vectors(
        db, smart_scope, knowledge_base, access, trace_id, query, candidate_limit,
    ) if terms else ([], [])
    retrieval_mode = "hybrid" if vector_lists else "bm25_fallback" if embedding_diagnostics else "bm25"

    # 每条召回路径每页只投一次票，避免多图页靠重复切图挤掉其他页。
    def distinct_pages(rows):
        seen = set()
        for row in rows:
            chunk = row[0]
            if chunk.page_number and chunk.document.search_mode == "smart":
                key = (chunk.document_id, chunk.page_number)
                if key in seen:
                    continue
                seen.add(key)
            yield row

    fused: dict[UUID, dict] = {}
    lexical_ranks: dict[UUID, int] = {}
    for rank, (chunk, filename, _lexical_score) in enumerate(distinct_pages(lexical_rows[:candidate_limit]), start=1):
        lexical_ranks[chunk.id] = rank
        fused[chunk.id] = {
            "chunk": chunk,
            "filename": filename,
            "score": 1.0 / (60 + rank),
            "bm25_score": float(_lexical_score),
        }
    vector_ranks: dict[UUID, int] = {}
    vector_distances: dict[UUID, float] = {}
    for vector_rows in vector_lists:
        for rank, (chunk, filename, vector_distance) in enumerate(distinct_pages(vector_rows), start=1):
            if not math.isfinite(vector_distance):
                continue
            vector_ranks[chunk.id] = rank
            vector_distances[chunk.id] = float(vector_distance)
            entry = fused.setdefault(
                chunk.id,
                {"chunk": chunk, "filename": filename, "score": 0.0, "bm25_score": None},
            )
            entry["score"] += 1.0 / (60 + rank)

    # 各通路分别排名后按文档版本和页码归并；保留局部图供精排与放大阅读。
    pages = {}
    for identifier, entry in list(fused.items()):
        chunk = entry["chunk"]
        if chunk.page_number is None or chunk.document.search_mode != "smart":
            continue
        key = (chunk.document_id, chunk.page_number)
        previous = pages.get(key)
        if previous is None:
            pages[key] = identifier
            continue
        winner, other = previous, identifier
        if (visual_kind(chunk) and not visual_kind(fused[previous]["chunk"])) or (
                previous not in lexical_ranks and vector_ranks.get(identifier, candidate_limit+1)
                <= vector_ranks.get(previous, candidate_limit+1)):
            winner, other = identifier, previous
        pages[key] = winner
        left, right = fused[winner], fused.pop(other)
        left["score"] += right["score"]
        if other in lexical_ranks:
            lexical_ranks[winner] = min(lexical_ranks.get(winner, candidate_limit+1), lexical_ranks[other])
            left["bm25_score"] = max(left.get("bm25_score") or 0, right["bm25_score"] or 0)
        if other in vector_ranks and winner not in vector_ranks:
            vector_ranks[winner], vector_distances[winner] = vector_ranks[other], vector_distances[other]
    ordered_results = sorted(
        fused.items(), key=lambda item: item[1]["score"], reverse=True,
    )
    fused_ranks = {identifier: rank for rank, (identifier, _) in enumerate(ordered_results, 1)}
    # Rerank 只处理已经完成权限、版本和知识库过滤的候选；失败严格回原
    # RRF 顺序，不重试未知结果。候选上限按产品基线限制为 40。
    rerank_scores: dict[UUID, float] = {}
    rerank_diagnostics = None
    if ordered_results:
        _check_library(db, access, knowledge_base_id)
        live = set(db.scalars(select(Chunk.id).join(Document).where(*lexical_scope,
            Chunk.id.in_(list(fused_ranks)))))
        ordered_results = [item for item in ordered_results if item[0] in live]
    candidates = []
    if ordered_results:
        smart_ids = set(db.scalars(select(Chunk.id).join(Document).where(
            *smart_scope, Chunk.id.in_(list(fused_ranks)))))
        candidates = [item for item in ordered_results if item[0] in smart_ids][:40]
    if candidates:
        from app.model_catalog.routing import execute_with_fallback

        candidate_count = len(candidates)
        account_id = knowledge_base.account_id
        try:
            quotes = _rerank_quotes(db, account_id)
            reservation, eligible, costs = reserve_rerank(db, account_id, access.user_id, trace_id, quotes) if quotes else (None, [], {})
            if not quotes:
                rerank_diagnostics = {"status": "unavailable"}
            if reservation:
                db.commit()
        except HTTPException:
            db.rollback()
            reservation = None
            rerank_diagnostics = {"status": "unavailable"}
        if reservation:
            rerank_diagnostics = {"model_id": str(eligible[0].model_id), "candidate_count": candidate_count,
                                  "status": "unavailable"}
            attempts = []
            candidate_ids = [identifier for identifier, _ in candidates]

            def invoke(quote):
                _check_library(db, access, knowledge_base_id)
                texts = dict(db.execute(select(Chunk.id, Chunk.text).join(Document).where(
                    *smart_scope, Chunk.id.in_(candidate_ids))).all())
                if len(texts) != candidate_count:
                    raise RerankProviderError("重排候选已不再可检索")
                pages = {}
                for identifier, entry in candidates:
                    chunk = entry["chunk"]
                    if visual_kind(chunk):
                        if not quote.provider_model.startswith("qwen3-vl-rerank"):
                            raise RerankProviderError("当前重排模型无法查看图片", retry_safe=True)
                        pages.setdefault(chunk.document_id, []).append(chunk)
                # 同一原件只取一次，逐文档释放，避免同时保留几十份大文件。
                for group in pages.values():
                    try:
                        data = original_pdf(group[0].document)
                        for chunk in group:
                            texts[chunk.id] = picture(data, chunk)
                        del data
                    except Exception as exc:
                        raise RerankProviderError("无法读取原页") from exc
                attempt = {"mapping_id": str(quote.mapping_id), "mapping_version": quote.mapping_version,
                           "connection_id": str(quote.connection_id), "connection_version": quote.connection_version}
                try:
                    outcome = rerank_candidates(query, [texts[identifier] for identifier in candidate_ids],
                                                quote, top_n=candidate_count, timeout=quote.timeout_seconds)
                except RerankProviderError as exc:
                    attempts.append({**attempt, "status": "outcome_unknown" if exc.uncertain else
                        "not_executed" if exc.retry_safe else "rejected", "http_status": exc.status})
                    raise
                attempts.append({**attempt, "status": "complete"})
                return outcome, costs[quote.mapping_id]

            try:
                outcome, actual_cost = execute_with_fallback(eligible, invoke)
            except (RerankProviderError, HTTPException) as exc:
                record_rerank_attempts(reservation, attempts)
                abort_call(db, account_id, reservation, uncertain=getattr(exc, "uncertain", False))
                db.commit()
            else:
                record_rerank_attempts(reservation, attempts, actual_cost)
                measured = settle_measured(db, account_id, access.user_id, trace_id, "rerank",
                    reservation, outcome.input_tokens, "rerank", metadata={"candidate_count": candidate_count})
                db.commit()
                rerank_diagnostics["status"] = "complete" if measured else "usage_missing"
                rerank_scores = {candidates[index][0]: score for index, score in outcome.scores.items()}
                ranked = [candidates[index] for index in outcome.indexes]
                ranked_ids = set(rerank_scores)
                # 只交换智能候选所在的位置，经济文档保留关键词融合名次。
                reordered = iter(ranked + [item for item in candidates if item[0] not in ranked_ids])
                slots = set(candidate_ids)
                ordered_results = [next(reordered) if item[0] in slots else item for item in ordered_results]
    ordered_results = ordered_results[:result_limit]
    db.expire_all()
    _check_library(db, access, knowledge_base_id)
    current = dict(db.execute(select(Chunk.id, Document.content_hash).join(Document).where(
        Chunk.id.in_([identifier for identifier, _ in ordered_results]), *lexical_scope,
    )).all())
    ordered_results = [item for item in ordered_results if item[0] in current]
    # 会话跨库合并会按 score 重排；将原融合分数按最终名次分配，保持分数尺度不变。
    if rerank_scores:
        order_scores = sorted((float(entry["score"]) for _, entry in ordered_results), reverse=True)
        scores = {identifier: score for (identifier, _), score in zip(ordered_results, order_scores, strict=True)}
    else:
        scores = {identifier: float(entry["score"]) for identifier, entry in ordered_results}
    trace_results = [
        {
            "chunk_id": str(chunk_id),
            "filename": entry["filename"],
            "score": scores[chunk_id],
            "fused_score": float(entry["score"]),
            "bm25_score": entry.get("bm25_score"),
            "rank": rank,
            "fused_rank": fused_ranks[chunk_id],
            "rerank_score": rerank_scores.get(chunk_id),
            "lexical_rank": lexical_ranks.get(chunk_id),
            "vector_rank": vector_ranks.get(chunk_id),
            "vector_distance": vector_distances.get(chunk_id),
            "version_group_id": str(entry["chunk"].document.version_group_id) if entry["chunk"].document.version_group_id else None,
            "version_number": entry["chunk"].document.version_number,
        }
        for rank, (chunk_id, entry) in enumerate(ordered_results, start=1)
    ]
    trace = QueryTrace(
        id=trace_id,
        owner_id=access.user_id,
        knowledge_base_id=knowledge_base_id,
        query=query,
        retrieval_mode=retrieval_mode,
        embedding_provider="catalog" if embedding_diagnostics else None,
        embedding_model=embedding_diagnostics[0].get("model") if len(embedding_diagnostics) == 1 else None,
        embedding_dimension=embedding_diagnostics[0].get("dimension") if len(embedding_diagnostics) == 1 else None,
        result_count=len(trace_results),
        results=trace_results,
        search_models={"embedding": embedding_diagnostics, "rerank": rerank_diagnostics},
    )
    db.add(trace)
    db.commit()
    db.refresh(trace)
    db.expire_all()
    _check_library(db, access, knowledge_base_id)

    current = dict(db.execute(select(Chunk.id, Document.content_hash).join(Document).where(
        Chunk.id.in_([identifier for identifier, _ in ordered_results]), *lexical_scope,
    )).all())
    results = [
        SearchResult(
            trace_id=trace_id,
            chunk=ChunkRead.model_validate(entry["chunk"]).model_copy(update={
                "version_group_id": entry["chunk"].document.version_group_id,
                "version_number": entry["chunk"].document.version_number,
                "content_origin": entry["chunk"].document.content_origin,
                "original_hash": current[identifier],
            }),
            score=scores[identifier],
            filename=entry["filename"],
        )
        for identifier, entry in ordered_results if identifier in current
    ]
    return RetrievalRead(trace=QueryTraceRead.model_validate(trace), results=results)
