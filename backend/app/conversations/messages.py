"""对话与消息的共享读取和序列化。"""
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session, object_session

from app.files import mentions as resource_references
from app.integrations.runtime import available_selection
from ..identity.auth import Access
from ..models import CatalogModel, ChatMessage, ContextCheckpoint, Conversation, Document, DocumentStatus, KnowledgeBaseStatus
from .attachments import attachment_read
from .feedback import feedback_read


def resolve_work_reference(db, access, value, *, optional=False):
    from app.workbench.contracts import resolve
    return resolve(db, access, value, optional=optional)


def resolve_input_mentions(db, access, document_ids, knowledge_base_ids, resource_ids, *, skip_unavailable=False):
    documents, libraries, resources = map(lambda ids: list(dict.fromkeys(ids)),
        (document_ids, knowledge_base_ids, resource_ids))
    if len(documents) + len(libraries) > 8:
        raise HTTPException(422, "每条消息最多提及 8 项知识库和文档")

    def ready_library(identifier):
        library = access.library(db, identifier)
        if library.status == KnowledgeBaseStatus.ARCHIVED:
            raise HTTPException(404, "知识库已归档")
        return library

    knowledge_base_mentions = []
    for identifier in libraries:
        try:
            library = ready_library(identifier)
        except HTTPException:
            if not skip_unavailable:
                raise HTTPException(409, "提及的知识库已不可用，请重新选择") from None
            continue
        knowledge_base_mentions.append({"id": str(library.id), "name": library.name})

    document_mentions = []
    rows = {row.id: row for row in db.scalars(select(Document).where(Document.id.in_(documents)))} if documents else {}
    for identifier in documents:
        row = rows.get(identifier)
        try:
            if row is None or row.status != DocumentStatus.READY or not row.is_active:
                raise HTTPException(404, "文档不可用")
            library = ready_library(row.knowledge_base_id)
        except HTTPException:
            if not skip_unavailable:
                raise HTTPException(409, "提及的文档已不可用，请重新选择") from None
            continue
        document_mentions.append({"id": str(row.id), "filename": row.filename,
            "knowledge_base_id": str(library.id), "knowledge_base_name": library.name})
    resource_mentions = resource_references.resolve(db, access, resources, skip_unavailable=skip_unavailable)
    return {"document_mentions": document_mentions, "knowledge_base_mentions": knowledge_base_mentions,
        "resource_mentions": resource_mentions}


def message_read(message: ChatMessage) -> dict:
    db = object_session(message)
    model = db.get(CatalogModel, message.catalog_model_id) if db is not None and message.catalog_model_id else None
    return {
        "id": str(message.id), "sequence": message.sequence, "role": message.role,
        "content": message.content, "status": message.status,
        "document_mentions": message.document_mentions or [],
        "knowledge_base_mentions": message.knowledge_base_mentions or [],
        "resource_mentions": message.resource_mentions or [],
        **({"work_reference": message.work_reference} if message.work_reference and message.work_reference.get("kind") != "unavailable" else {}),
        "attachments": [attachment_read(row, (message.attachment_manifest or {}).get(str(row.id)))
                        for row in message.attachments],
        "request_id": str(message.request_id) if message.request_id else None,
        "model_id": str(message.catalog_model_id) if message.catalog_model_id else None,
        "model_name": model.name if model else None,
        "thinking": message.thinking_snapshot,
        "thinking_diagnostics": message.thinking_diagnostics,
        "citations": message.citations, "web_sources": message.web_sources, "traces": message.traces,
        "tool_events": message.tool_events,
        "display_blocks": message.display_blocks,
        "refused": message.refused, "refusal_reason": message.refusal_reason,
        "retrieval_query": message.retrieval_query, "error_detail": message.error_detail,
        "feedback": feedback_read(message.feedback),
        "created_at": message.created_at.isoformat(),
    }


def conversation_selections(db, access, conversations):
    """对整页会话合并查询所选扩展，仅保留当前可用的标识。"""
    initialized = [row for row in conversations if row.extensions_initialized]
    return available_selection(db, access,
        {value for row in initialized for value in (row.skill_ids or [])},
        {value for row in initialized for value in (row.mcp_server_ids or [])})


def conversation_read(conversation: Conversation, detail=False, *, available) -> dict:
    skills, servers = available
    data = {
        "id": str(conversation.id), "title": conversation.title,
        "title_source": conversation.title_source, "revision": conversation.revision,
        "pinned_at": conversation.pinned_at.isoformat() if conversation.pinned_at else None,
        "knowledge_bases": [],
        "active_request_id": str(conversation.active_request_id) if conversation.active_request_id else None,
        "skill_ids": [value for value in (conversation.skill_ids or []) if value in skills]
            if conversation.extensions_initialized else [],
        "mcp_server_ids": [value for value in (conversation.mcp_server_ids or []) if value in servers]
            if conversation.extensions_initialized else [],
        "created_at": conversation.created_at.isoformat(),
        "updated_at": conversation.updated_at.isoformat(),
    }
    if detail:
        data["messages"] = [message_read(message) for message in conversation.messages]
        db = object_session(conversation)
        from ..models import ConversationTitleTask
        title_task = db.get(ConversationTitleTask, conversation.id)
        data["title_task_status"] = title_task.status if title_task else None
        data["compactions"] = [{"id": str(checkpoint.id),
            "after_sequence": checkpoint.through_sequence,
            "created_at": checkpoint.created_at.isoformat()}
            for checkpoint in db.scalars(select(ContextCheckpoint).where(
                ContextCheckpoint.conversation_id == conversation.id,
                ContextCheckpoint.through_sequence >= 0)
                .order_by(ContextCheckpoint.created_at, ContextCheckpoint.id))]
    return data


def live_conversation(db: Session, conversation_id: UUID, access: Access) -> Conversation:
    conversation = db.get(Conversation, conversation_id)
    if conversation is None or conversation.deleted_at is not None:
        raise HTTPException(404, "会话不存在或已删除")
    access.conversation(db, conversation)
    return conversation
