"""文档解析、分批识别与解析检查点管理。"""
import io
from pathlib import Path
from app.infra.config import get_settings
from app.billing.credits import authorization_hold, authorization_hold_amount, release_hold, settle_usage, reconcile_hold
from ..visual import IMAGES, OFFICE, page_pdf
from ...models import DocumentStatus, JobState
from app.billing.workspace import document_snapshot
from .docmind import AliyunDocMind, DocMindError, PARSER_NAME, ParsingCancelled, MAX_SUBMISSION_BYTES, pdf_part, submission_ranges
from .jobs import job_matches_original
from .parsed_document import ParsedDocument, assemble_pages
from .parsers import parse_document, parse_local_pdf, pdf_pages


def ocr_storage(session):
    from app.infra.storage_backend import current_storage
    return current_storage(session, require_active=False)


def cleanup_ocr_object(storage, key):
    if storage and key:
        try:
            storage.delete(key)
        except Exception:
            # Retain the key in the parsing checkpoint for later cleanup.
            return False
    return True


def matches_original(document, job):
    return document.is_active and document.status != DocumentStatus.DELETED and job_matches_original(document, job)


def check_parsing(session, document, job, *, lock=False):
    session.refresh(document, with_for_update=lock)
    session.refresh(job, with_for_update=lock)
    if job.state != JobState.RUNNING or not matches_original(document, job):
        raise ParsingCancelled()


def parse_for_ingestion(session, job, document, content: bytes) -> ParsedDocument:
    converted = Path(document.filename).suffix.lower() in (IMAGES | OFFICE) - {".docx"}
    if converted:
        content = page_pdf(Path(document.filename).suffix.lower(), content)
    elif not (document.filename.lower().endswith(".pdf") or document.content_type == "application/pdf"):
        text, name = parse_document(document.filename, document.content_type, content)
        return ParsedDocument(text, name)
    settings = get_settings()
    metadata = document.parsing_metadata or {}
    if metadata.get("status") == "complete" and document.parsed_text:
        return ParsedDocument(document.parsed_text, document.parser_name, metadata["pages"])
    from .failures import uncertain_submission
    if uncertain_submission(document):
        raise DocMindError("付费解析请求结果需要核对，暂不能重复提交", uncertain=True)
    if settings.pdf_parser == "local" and not metadata.get("task_id") and not metadata.get("parts"):
        return parse_local_pdf(content)

    pages = pdf_pages(content)
    page_count = len(pages)
    if not metadata.get("task_id") and metadata.get("status") != "submitting":
        ranges = ([(part["start"], part["end"]) for part in metadata["parts"]]
                  if metadata.get("parts") else submission_ranges(content, pages))
        if len(ranges) > 1 or len(content) > MAX_SUBMISSION_BYTES or metadata.get("parts"):
            return parse_batched_pdf(session, job, document, pages, ranges, settings)
    provider = AliyunDocMind(settings)
    account_id = document.knowledge_base.account_id
    metering_id = job.metering_id or job.id
    pricing_context = document_snapshot(session, account_id, metering_id, "ocr_pages", "ocr")
    hold_amount = authorization_hold_amount()

    def check_active():
        check_parsing(session, document, job)

    check_active()
    source_url = None
    if not metadata.get("task_id"):
        storage = ocr_storage(session)
        source_url = storage.read_url(document.object_key) if not converted and storage and "/knowledge-originals/" not in document.object_key else None
    needs_submission = not metadata.get("task_id")
    check_parsing(session, document, job, lock=True)
    authorization_hold(session, account_id, None, job.id, hold_amount)
    if needs_submission:
        metadata = {
            "provider": PARSER_NAME, "status": "submitting", "page_count": page_count,
            "config": {"llm_enhancement": False, "formula_enhancement": False,
                       "output_format": ["markdown", "visualLayoutInfo"]},
        }
        document.parsing_metadata = metadata
    session.commit()
    if needs_submission:
        try:
            task_id = provider.submit_url(source_url, page_count) if source_url else provider.submit(content, page_count)
        except DocMindError as exc:
            if not exc.uncertain:
                # An explicit rejection is safe to retry after configuration is fixed.
                try:
                    check_parsing(session, document, job, lock=True)
                except ParsingCancelled:
                    session.rollback()
                else:
                    document.parsing_metadata = None
                release_hold(session, account_id, None, job.id, hold_amount)
                session.commit()
            raise
        except Exception as exc:
            raise DocMindError("付费解析请求结果需要核对，暂不能重复提交", uncertain=True) from exc
    try:
        if needs_submission:
            check_parsing(session, document, job, lock=True)
            document.parsing_metadata = {**metadata, "status": "processing", "task_id": task_id}
            session.commit()
            metadata = document.parsing_metadata
        parsed = provider.collect(metadata["task_id"], page_count, check_active)
        check_parsing(session, document, job, lock=True)
    except Exception:
        session.rollback()
        release_hold(session, account_id, None, job.id, hold_amount)
        session.commit()
        raise
    event = settle_usage(
        session, account_id, None, metering_id, "ocr_pages", page_count,
        event_key="ocr", metadata={"document_id": str(document.id), "provider": PARSER_NAME},
        pricing_context=pricing_context,
    )
    reconcile_hold(
        session, account_id, None, job.id, event.credits, hold_amount,
    )
    document.parsed_text = parsed.text
    document.parser_name = parsed.parser_name
    document.parsing_metadata = {**metadata, "status": "complete", "pages": parsed.pages}
    session.commit()
    return parsed


def parse_batched_pdf(session, job, document, pages, ranges, settings) -> ParsedDocument:
    """Persist each paid submission and its result before moving to the next batch."""
    import copy

    provider = AliyunDocMind(settings)
    account_id = document.knowledge_base.account_id
    metering_id = job.metering_id or job.id
    pricing_context = document_snapshot(session, account_id, metering_id, "ocr_pages", "ocr")
    metadata = copy.deepcopy(document.parsing_metadata or {
        "provider": PARSER_NAME, "status": "processing", "page_count": len(pages),
        "parts": [{"start": start, "end": end, "status": "pending"} for start, end in ranges],
        "config": {"llm_enhancement": False, "formula_enhancement": False,
                   "output_format": ["markdown", "visualLayoutInfo"]},
    })

    def check_active():
        check_parsing(session, document, job)

    def save(*, locked=False):
        if not locked:
            check_parsing(session, document, job, lock=True)
        document.parsing_metadata = copy.deepcopy(metadata)
        session.commit()

    check_active()
    if any(part["status"] == "submitting" and not part.get("task_id") for part in metadata["parts"]):
        raise DocMindError("付费解析请求结果需要核对，暂不能重复提交", uncertain=True)
    hold_amount = authorization_hold_amount()
    check_parsing(session, document, job, lock=True)
    authorization_hold(session, account_id, None, job.id, hold_amount)
    session.commit()
    combined = []
    try:
        for part in metadata["parts"]:
            check_active()
            if part["status"] != "complete":
                if not part.get("task_id"):
                    content = pdf_part(pages, part["start"], part["end"])
                    storage = ocr_storage(session)
                    source_url = None
                    if storage:
                        part["object_key"] = f"_ocr/{document.id}/{job.id}/{part['start']}-{part['end']}.pdf"
                        # Persist before uploading so an interrupted submission is cleanable.
                        save()
                        storage.put(part["object_key"], io.BytesIO(content), "application/pdf")
                        source_url = storage.read_url(part["object_key"])
                    part["status"] = "submitting"
                    save()
                    try:
                        count = part["end"] - part["start"]
                        part["task_id"] = provider.submit_url(source_url, count) if source_url else provider.submit(content, count)
                    except DocMindError as exc:
                        if not exc.uncertain:
                            part["status"] = "pending"
                            save()
                        raise
                    except Exception as exc:
                        raise DocMindError(
                            "付费解析请求结果需要核对，暂不能重复提交", uncertain=True
                        ) from exc
                    finally:
                        del content
                    part["status"] = "processing"
                    save()
                parsed = provider.collect(part["task_id"], part["end"] - part["start"], check_active)
                check_active()
                part.update(status="complete", text=parsed.text, pages=parsed.pages)
                save()
                if cleanup_ocr_object(ocr_storage(session), part.get("object_key")):
                    part.pop("object_key", None)
                    save()
            for page in part["pages"]:
                combined.append((part["start"] + page["page_number"], [
                    {**block, "text": part["text"][block["char_start"]:block["char_end"]]}
                    for block in page["blocks"]
                ]))
        check_active()
        parsed = assemble_pages(combined, PARSER_NAME)
        if not parsed.text.strip():
            raise DocMindError("阿里云解析未返回可检索文字，请检查扫描清晰度或文档类型")
        check_parsing(session, document, job, lock=True)
        event = settle_usage(
            session, account_id, None, metering_id, "ocr_pages", len(pages), event_key="ocr",
            metadata={"document_id": str(document.id), "provider": PARSER_NAME},
            pricing_context=pricing_context,
        )
        reconcile_hold(session, account_id, None, job.id, event.credits, hold_amount)
        document.parsed_text = parsed.text
        document.parser_name = parsed.parser_name
        # Final text/locations replace the temporary per-batch caches.
        for part in metadata["parts"]:
            part.pop("text", None)
            part.pop("pages", None)
        metadata.update(status="complete", pages=parsed.pages)
        save(locked=True)
        return parsed
    except Exception as exc:
        if not getattr(exc, "uncertain", False):
            session.rollback()
            release_hold(session, account_id, None, job.id, hold_amount)
            session.commit()
        raise
