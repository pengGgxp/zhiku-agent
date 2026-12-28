import hashlib
import io
from types import SimpleNamespace
from uuid import UUID

import httpx
import pytest
from fastapi import HTTPException
from PIL import Image, ImageDraw
from sqlalchemy import select

from app import tasks
from app.conversations.attachments import checked_tool_image
from app.identity.auth import Access, COOKIE, digest
from app.knowledge import visual
from app.knowledge.ingestion import pipeline
from app.knowledge.ingestion.embedding import EmbeddingProviderError
from app.knowledge.page_reading import read_page
from app.models import Document, DocumentStatus, EmbeddingStatus, IngestionJob, UsageEvent
from test_unified_retrieval import (
    add_document, add_library, configure, isolated_retrieval_client, retrieval_client,
    select_default, with_provider,
)


def test_image_usage_includes_separately_metered_tokens_only_once():
    assert visual.measured_input({"input_tokens": 588, "image_tokens": 6615, "total_tokens": 7203}) == 7203
    assert visual.measured_input({"input_tokens": 402, "input_tokens_details": {"image_tokens": 402},
                                  "output_tokens": 1, "total_tokens": 403}) == 402
    assert visual.measured_input({"input_tokens": 20, "image_tokens": -1}) is None


def test_scan_panels_and_standalone_image():
    image = Image.new("RGB", (600, 400), "white")
    draw = ImageDraw.Draw(image)
    for x in (20, 220, 420):
        for y in (20, 220):
            draw.rectangle((x, y, x+160, y+160), fill="blue" if x < 420 else "red")
    data = io.BytesIO()
    image.save(data, "PNG")
    pdf = visual.page_pdf(".png", data.getvalue())
    _, chunks = visual.page_chunks(pdf, "scan.pdf")
    assert [visual.visual_kind(c) for c in chunks] == ["visual_page"] + ["visual_crop"] * 6
    crop = Image.open(io.BytesIO(visual.render(pdf, chunks[-1])))
    assert crop.getpixel((crop.width//2, crop.height//2))[0] > 240
    _, chunks = visual.page_chunks(pdf, "poster.png")
    assert [visual.visual_kind(c) for c in chunks] == ["visual_image"]


def test_page_upgrade_resumes_after_confirmed_rejection(isolated_retrieval_client, monkeypatch):
    client, db, account = isolated_retrieval_client
    with_provider(monkeypatch)
    library = add_library(db, account)
    model, mapping = configure(db, monkeypatch, "embedding", unit="requests")
    mapping.model = "qwen3-vl-embedding"
    mapping.embedding_protocol = "bailian_embeddings"
    select_default(db, "embedding", model.id)
    file = io.BytesIO()
    Image.new("RGB", (200, 200), "blue").save(file, "PDF", save_all=True,
        append_images=[Image.new("RGB", (200, 200), "red")])
    data = file.getvalue()
    monkeypatch.setattr(visual, "download_fileobj", lambda key: io.BytesIO(data))
    doc = add_document(db, library, "contract")
    doc.filename = "contract.pdf"
    doc.content_hash = hashlib.sha256(data).hexdigest()
    doc.search_mode, doc.parsed_text = "economy", "contract"
    doc.chunks[0].embedding_status = EmbeddingStatus.SKIPPED
    db.commit()
    did, original = doc.id, doc.chunks[0].id
    root = f"/knowledge-bases/{library.id}"
    scope = {"scope": "documents", "document_ids": [str(did)]}
    queue, images = [], []
    monkeypatch.setattr(tasks.embed_document, "delay", lambda *args: queue.append(args))

    def post(url, *, json, **kwargs):
        images.append(json["input"]["contents"][0]["image"])
        if len(images) == 2:
            return httpx.Response(400)
        return httpx.Response(200, json={"output": {"embeddings": [{"index": 0, "embedding": [1, 0, 0]}]}})

    monkeypatch.setattr(httpx, "post", post)

    def confirm():
        quote = client.post(root + "/upgrade", json=scope).json()
        payload = {**scope, "confirmation": quote["confirmation"]}
        assert client.post(root + "/upgrade", json=payload).json()["count"] == 1
        assert client.post(root + "/upgrade", json=payload).json()["count"] == 0
        return float(quote["estimated_credits"])

    estimate = confirm()
    with pytest.raises(EmbeddingProviderError):
        pipeline._embed_document(db, did, UUID(queue[0][1]))
    result = client.post(root + "/retrieval", json={"query": "contract"}).json()
    assert [r["chunk"]["id"] for r in result["results"]] == [str(original)]
    assert confirm() == estimate / 2 > 0
    pipeline._embed_document(db, did, UUID(queue[1][1]))
    assert len(images) == 3 and images[0] != images[1] == images[2]
    upgraded = db.get(Document, did)
    assert upgraded.search_mode == "smart" and len(upgraded.chunks) == 3
    assert original in {c.id for c in upgraded.chunks}
    assert len(list(db.scalars(select(UsageEvent).where(UsageEvent.account_id == account)))) == 2


def test_scan_to_neighbor_and_revocation(isolated_retrieval_client, monkeypatch):
    client, db, account = isolated_retrieval_client
    with_provider(monkeypatch)
    library = add_library(db, account)
    for capability, name in (("embedding", "tongyi-embedding-vision-flash-2026-03-06"),
                             ("rerank", "qwen3-vl-rerank")):
        model, mapping = configure(db, monkeypatch, capability, capability, unit="requests")
        mapping.model = name
        if capability == "embedding":
            mapping.embedding_protocol = "bailian_embeddings"
        else:
            mapping.rerank_protocol = "bailian_rerank"
        select_default(db, capability, model.id)
    calls = []

    def post(url, *, json, **kwargs):
        payload = json["input"]
        calls.append(payload)
        if "documents" in payload:
            assert len(payload["documents"]) == 2
            assert all(set(item) == {"image"} for item in payload["documents"])
            output = {"results": [{"index": 0, "relevance_score": .9}, {"index": 1, "relevance_score": .1}]}
        else:
            vector = [1, 0, 0] if len(calls) == 1 else [0, 1, 0]
            output = {"embeddings": [{"index": 0, "embedding": vector}]}
        return httpx.Response(200, json={"output": output, "usage": {"input_tokens": 10}})

    monkeypatch.setattr(httpx, "post", post)
    file = io.BytesIO()
    Image.new("RGB", (400, 300), "blue").save(file, "PDF", save_all=True,
        append_images=[Image.new("RGB", (400, 300), "red")])
    data = file.getvalue()
    monkeypatch.setattr(visual, "download_fileobj", lambda key: io.BytesIO(data))
    economy = add_document(db, library, "curve")
    economy.search_mode = "economy"
    doc = add_document(db, library, "tmp", status=DocumentStatus.QUEUED)
    doc.filename = "report.pdf"
    doc.content_hash = hashlib.sha256(data).hexdigest()
    job = IngestionJob(document_id=doc.id, original_hash=doc.content_hash, original_revision=doc.original_revision)
    db.add(job)
    db.commit()
    jobs = []
    monkeypatch.setattr(tasks.embed_document, "delay", lambda *args: jobs.append(args))
    pipeline._process_document(tasks.process_document, db, job.id, data)
    assert len(doc.chunks) == 2 and not doc.parsed_text.strip()
    did, lid = doc.id, library.id
    pipeline._embed_document(db, did, UUID(jobs[0][1]))
    pipeline._embed_document(db, did, UUID(jobs[0][1]))
    response = client.post(f"/knowledge-bases/{lid}/retrieval", json={"query": "curve"})
    hits = [r["chunk"] for r in response.json()["results"] if r["filename"] == "report.pdf"]
    assert [hit["page_number"] for hit in hits] == [2, 1]
    assert len(calls) == 4
    assert sorted(db.scalars(select(UsageEvent.capability).where(UsageEvent.account_id == account))) == [
        "embedding", "embedding", "embedding", "rerank"]
    access = Access(account, digest(client.cookies.get(COOKIE)))
    identifier = hits[0]["id"]
    citations = {identifier: {**hits[0], "chunk_id": identifier, "filename": "report.pdf"}}
    args = {"chunk_id": identifier, "offset": -1}
    with pytest.raises(HTTPException, match="看图"):
        read_page(db, access, SimpleNamespace(supports_images=False), citations, args)
    result = read_page(db, access, SimpleNamespace(supports_images=True), citations, args)
    assert result.result["evidence"][0]["chunk_id"] == hits[1]["id"]
    assert checked_tool_image(db, access, result.image.image, read=True) == result.image.data
    db.get(Document, did).status = DocumentStatus.DELETED
    db.commit()
    with pytest.raises(HTTPException, match="不可用"):
        checked_tool_image(db, access, result.image.image, read=True)
