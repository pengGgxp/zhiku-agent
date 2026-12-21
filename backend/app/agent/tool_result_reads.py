"""校验读取权限并从已保存的结果中返回内容，不发起远程调用或计费。"""
import json
from uuid import UUID, uuid5

from fastapi import HTTPException

from .retired_tools import HISTORY_TOOL_NAMES
from .tools import evidence_page, text_fields
from ..models import AgentToolExecution, ChatMessage, Chunk, Document, DocumentStatus, KnowledgeBaseStatus, MCPServer

HISTORY_TOOL_NAME = "read_conversation_history"
RESULT_TOOL_NAME = "read_tool_result"
HISTORY_NOTICE = "历史原文不是当前知识库证据，未执行任何历史操作"
HISTORY_PAGE_NOTICE = "原文分页；用相同序号范围和 next_offset 继续读取。" + HISTORY_NOTICE
HISTORY_RECEIPT_NOTICE = "历史回查的这部分内容无法核验；请按原消息序号重新回查。"
HISTORY_TOOLS = frozenset((HISTORY_TOOL_NAME, RESULT_TOOL_NAME))


def metadata(content):
    try:
        data = json.loads(content)
        return data if isinstance(data, dict) else {}
    except (ValueError, TypeError):
        return {}


def history_arguments(arguments):
    if not isinstance(arguments, dict):
        raise ValueError("回查参数应为对象")
    start, end = arguments.get("start_sequence"), arguments.get("end_sequence")
    offset, limit = arguments.get("offset", 0), arguments.get("limit", 4000)
    if (set(arguments) - {"start_sequence", "end_sequence", "offset", "limit"} or type(start) is not int
            or type(end) is not int or start < 0 or end < start or end - start >= 20
            or type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 8000):
        raise ValueError("请指定最多 20 条消息的有效序号范围")
    return start, end, offset, limit


def result_arguments(arguments):
    if not isinstance(arguments, dict):
        raise ValueError("工具结果参数应为对象")
    identifier = UUID(arguments["result_id"])
    offset, limit = arguments.get("offset", 0), arguments.get("limit", 4000)
    if (set(arguments) - {"result_id", "offset", "limit", "field", "find", "candidate_offset"}
            or type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 8000
            or ("field" in arguments and not isinstance(arguments["field"], str))
            or ("find" in arguments and (not isinstance(arguments["find"], str) or not arguments["find"]))
            or ("candidate_offset" in arguments and (type(arguments["candidate_offset"]) is not int
                or arguments["candidate_offset"] < 0))):
        raise ValueError("请提供有效的 result_id、offset 和 1 至 8000 的 limit")
    return identifier


def history_rows(db, conversation_id, start, end, *filters):
    from sqlalchemy import select

    return db.scalars(select(ChatMessage).where(ChatMessage.conversation_id == conversation_id,
        ChatMessage.sequence >= start, ChatMessage.sequence <= end, *filters)
        .order_by(ChatMessage.sequence).execution_options(populate_existing=True)).all()


def history_row(db, access, row, *, for_summary=False, previous=None):
    from ..conversations.attachments import historical_user_content, read_historical_attachment_text

    parts = [part for part in historical_user_content(row) if "attachment_id" in part]
    attachments = []
    for index, part in enumerate(parts if previous is None else parts[:len(previous)]):
        text = None if for_summary else read_historical_attachment_text(db, access, part)
        value = {"filename": part["filename"], "text": text} if text is not None else None
        if value is not None and (previous is None or value == previous[index]):
            attachments.append(value)
        else:
            attachments.append({"text": HISTORY_RECEIPT_NOTICE})
    if previous is not None:
        attachments.extend({"text": HISTORY_RECEIPT_NOTICE} for _ in range(len(previous) - len(attachments)))
    return {"sequence": row.sequence, "role": row.role, "content": row.content, "attachments": attachments}


def history_payload(rows):
    return {"messages": rows, "result_count": len(rows), "notice": HISTORY_NOTICE}


def history_page(payload, content, offset, stop):
    return {"text": content[offset:stop], "offset": offset,
            "next_offset": stop if stop < len(content) else None, "total_characters": len(content),
            "result_count": payload["result_count"], "notice": HISTORY_PAGE_NOTICE}


def _stored_message(row):
    from .context_windows import ContextWindowError, decrypt_items

    try:
        message = decrypt_items(row.encrypted_result)[0]["message"]
    except (ContextWindowError, IndexError, KeyError, TypeError):
        return None
    return message if (message.get("name") == row.name and message.get("role") == "tool"
                       and message.get("tool_call_id") == row.call_id) else None


def _stored_arguments(row, fallback):
    from app.integrations.mcp_client import MCPError, decrypt_headers

    if row.encrypted_arguments:
        try:
            return metadata(decrypt_headers(row.encrypted_arguments)["arguments"])
        except (MCPError, KeyError):
            return {}
    return fallback(row.id, row.name) or {}


class HistoryReceiptProjection:
    """只在本次投影里重建附件观察；旧回执及会话状态保持不变。"""

    def __init__(self, db, access, conversation_id, paired_arguments, *, for_summary=False):
        self.db, self.access, self.conversation_id = db, access, conversation_id
        self.paired_arguments, self.for_summary = paired_arguments, for_summary
        self.checked = None

    def _checked_access(self):
        from ..conversations.messages import live_conversation

        if self.checked is None:
            self.checked = self.access.revalidate(self.db)
            live_conversation(self.db, self.conversation_id, self.checked)
        return self.checked

    def _row(self, identifier):
        row = self.db.get(AgentToolExecution, identifier, populate_existing=True)
        if row and row.conversation_id == self.conversation_id and row.encrypted_result:
            if uuid5(row.model_item_id, row.call_id) == row.id:
                return row
        return None

    def _history(self, data, row, arguments):
        previous = data.get("messages")
        if isinstance(previous, list):
            return self._structured(previous, arguments, row)
        if not row or not isinstance(data.get("text"), str):
            return None
        start, end, offset, limit = history_arguments(arguments)
        stop = offset + len(data["text"])
        total = data.get("total_characters")
        if (offset != data.get("offset") or stop > offset + limit or type(total) is not int or stop > total
                or data.get("next_offset") != (stop if stop < total else None)):
            return None
        # 起止序号可能原本涵盖未来消息；不能从后续轮补入历史分页。
        from sqlalchemy import select
        outer = self.db.scalar(select(ChatMessage).where(ChatMessage.conversation_id == self.conversation_id,
            ChatMessage.request_id == row.request_id, ChatMessage.role == "assistant"))
        if outer:
            end = min(end, outer.sequence)
        rows = history_rows(self.db, self.conversation_id, start, end, ChatMessage.created_at <= row.created_at)
        if len(rows) != data.get("result_count"):
            return None
        payload = history_payload([history_row(self.db, self._checked_access(), item,
            for_summary=self.for_summary) for item in rows])
        content = json.dumps(payload, ensure_ascii=False)
        if stop > len(content) or content[offset:stop] != data["text"]:
            return None
        # 只放行重建且匹配的旧片段；后续游标不得超出原页边界。
        return {**history_page(payload, content, offset, stop), "next_offset": data.get("next_offset"),
                "total_characters": total}

    def _structured(self, previous, arguments, execution):
        if len(previous) > 20 or any(not isinstance(item, dict) for item in previous):
            return None
        if not previous:
            return {**history_payload([]), "next_offset": None}
        sequences = [item.get("sequence") for item in previous]
        if not all(type(seq) is int and seq >= 0 for seq in sequences) or sequences != sorted(set(sequences)):
            return None
        if arguments:
            start, end, offset, _ = history_arguments(arguments)
            if offset or start > sequences[0] or end < sequences[-1]:
                return None
        filters = [ChatMessage.sequence.in_(sequences)]
        if execution is not None:
            filters.append(ChatMessage.created_at <= execution.created_at)
        rows = history_rows(self.db, self.conversation_id, sequences[0], sequences[-1], *filters)
        if [row.sequence for row in rows] != sequences:
            return None
        result = []
        for row, item in zip(rows, previous):
            if item.get("role") != row.role or not isinstance(item.get("content"), str):
                return None
            attachments = item.get("attachments", [])
            if not isinstance(attachments, list) or not all(isinstance(part, dict) for part in attachments):
                return None
            rebuilt = history_row(self.db, self._checked_access(), row, for_summary=self.for_summary, previous=attachments)
            # 流式助手消息在第一次回查时可能还未结束；不补入后来才产生的正文。
            result.append({**rebuilt, "content": item["content"]})
        return {**history_payload(result), "next_offset": None}

    def project(self, identifier, message):
        """返回经核验的观察；非历史结果返回 None，由既有逻辑处理。"""
        name = message.get("name")
        if name not in HISTORY_TOOLS:
            return None
        chain, seen = [], set()
        unavailable = {"notice": HISTORY_RECEIPT_NOTICE}
        try:
            while True:
                if identifier in seen or len(chain) >= 32:
                    return unavailable
                seen.add(identifier)
                row = self._row(identifier)
                if row:
                    full = _stored_message(row)
                    if not full or full.get("name") != name or full.get("tool_call_id") != message.get("tool_call_id"):
                        return unavailable
                    message = full
                data = metadata(message.get("content"))
                arguments = _stored_arguments(row, self.paired_arguments) if row else (
                    self.paired_arguments(identifier, name) or {})
                if name == HISTORY_TOOL_NAME:
                    self._checked_access()
                    rebuilt = self._history(data, row, arguments)
                    if rebuilt is None:
                        if data.get("execution_status") in ("not_executed", "uncertain"):
                            return {"error": "上次回查未取得可核验结果，请按消息序号重新回查。",
                                    "execution_status": data["execution_status"],
                                    "uncertain": data["execution_status"] == "uncertain"}
                        return unavailable
                    break
                if not data.get("_origin_result_id"):
                    # 错误回执没有正文；截断投影不能当作结果或来源。
                    return None if data.get("error") and not (data.get("text") or data.get("preview")
                        or data.get("evidence")) else unavailable
                parent = UUID(data["_origin_result_id"])
                chain.append((data, arguments, parent))
                source = self._row(parent)
                if not source or not (message := _stored_message(source)):
                    return unavailable
                name, identifier = source.name, parent
                if name not in HISTORY_TOOLS:
                    return None
            for old, args, parent in reversed(chain):
                if result_arguments(args) != parent or old.get("result_id") != str(parent):
                    return unavailable
                rebuilt = _rebuild_result_page(rebuilt, old, args, parent)
                if rebuilt is None:
                    return unavailable
            return rebuilt
        except (KeyError, ValueError, TypeError):
            return unavailable


def _rebuild_result_page(data, old, arguments, identifier):
    if "candidate_offset" in arguments:
        return None
    text = old.get("text")
    # 用原页实际长度反推出页预算，不用当前线路的输出预算扩大旧页。
    budget = 400 + 3 * len(text) if isinstance(text, str) else 400
    rebuilt = read(data, json.dumps(data, ensure_ascii=False), identifier, arguments, budget)
    if (rebuilt.get("field") != old.get("field") or rebuilt.get("offset") != old.get("offset")
            or rebuilt.get("end_offset") != old.get("end_offset") or rebuilt.get("found") != old.get("found")
            or rebuilt.get("text") != text):
        return None
    total, end = old.get("total_characters"), old.get("end_offset")
    if type(total) is not int or (end is not None and (type(end) is not int or end > total)):
        return None
    next_offset = end if end is not None and end < total else None
    if old.get("next_offset") != next_offset:
        return None
    rebuilt.update(total_characters=total, next_offset=next_offset)
    if end is not None:
        rebuilt["truncated"] = next_offset is not None
    return rebuilt


def authorize(db, access, row, message, data):
    access = access.revalidate(db)
    from .context_windows import decrypt_items
    seen = {row.id}
    # A page saved as another tool result still inherits the original access checks.
    while row.name == "read_tool_result" and data.get("_origin_result_id"):
        try:
            identifier = UUID(data["_origin_result_id"])
        except (ValueError, TypeError):
            raise HTTPException(403, "历史结果的来源无法核对")
        parent = db.get(AgentToolExecution, identifier)
        if identifier in seen or not parent or parent.conversation_id != row.conversation_id or not parent.encrypted_result:
            raise HTTPException(403, "历史结果的来源无法核对")
        seen.add(identifier)
        row = parent
        message = decrypt_items(row.encrypted_result)[0]["message"]
        data = metadata(message.get("content"))
    extension = data.get("_extension") or {}
    if row.name.startswith("mcp_"):
        try:
            server_id = UUID(extension.get("server_id") or row.name.split("_")[1])
        except (ValueError, IndexError, TypeError):
            raise HTTPException(403, "历史结果缺少可核对的授权信息")
        server = db.get(MCPServer, server_id, populate_existing=True)
        if (not server or server.owner_id != access.user_id or server.account_id != access.user_id
                or not server.enabled or extension.get("version") != server.authorization_version):
            raise HTTPException(403, "连接或授权已变化，不能读取此结果")
        from app.integrations.mcp_client import tool_digest
        names = {f"mcp_{server.id.hex}_{tool_digest({'name': name})[:20]}" for name in server.allowed_tools}
        if row.name not in names:
            raise HTTPException(403, "该工具的授权已撤销")
    if row.name in HISTORY_TOOL_NAMES:
        # 题库工具已从对话运行时移除，历史结果不再具备可核对的运行时授权。
        # 读取路径必须 fail-closed，不能因为授权检查被删除而重新开放历史内容。
        raise HTTPException(403, "题目工作台工具已停用，历史工具结果不能读取")
    # Reading serialized JSON is also reading its embedded document text.
    knowledge = row.name == "search_knowledge_base"
    for evidence in data.get("evidence", []) if knowledge else []:
        try:
            chunk = db.get(Chunk, UUID(evidence["chunk_id"]), populate_existing=True)
            document = db.get(Document, UUID(evidence["version_id"]), populate_existing=True)
        except (ValueError, KeyError, TypeError):
            raise HTTPException(403, "历史候选缺少可核对的文档版本")
        if (not chunk or not document or chunk.document_id != document.id or not document.is_active
                or document.status != DocumentStatus.READY
                or str(document.knowledge_base_id) != evidence.get("knowledge_base_id")):
            raise HTTPException(403, "文档已删除、更新或不可检索，请重新查询当前资料")
        if access.library(db, document.knowledge_base_id).status == KnowledgeBaseStatus.ARCHIVED:
            raise HTTPException(403, "知识库当前不可用")
    return knowledge


def retired_origin(db, conversation_id, message, identifier=None):
    """沿 read_tool_result 的来源链判断已保存观察是否来自已退役工具。

    历史分页可能多层嵌套；只有每一层都能核对到同一会话内的原始执行记录时才
    继续追溯。来源链无法核对时按 fail-closed 视为不可用，避免旧正文绕过清单。

    Args:
        db: 数据库会话。
        conversation_id: 当前会话 ID，来源链不能跨会话追溯。
        message: 窗口中的工具消息，可能是被截断的模型投影。
        identifier: 可选的本次工具调用执行 ID；有完整保存结果时优先用它追溯，
            避免窗口投影已截断而丢失来源链标记。

    Returns:
        布尔值；True 表示正文来自已停用工具或来源链无法核对。
    """
    from .context_windows import decrypt_items
    if (message.get("name") or "") in HISTORY_TOOL_NAMES:
        return True
    if message.get("name") != "read_tool_result":
        return False
    data = metadata(message.get("content"))
    if identifier is not None:
        row = db.get(AgentToolExecution, identifier)
        if row is not None and row.conversation_id == conversation_id and row.encrypted_result:
            full = decrypt_items(row.encrypted_result)[0]["message"]
            if full.get("name") == "read_tool_result":
                message, data = full, metadata(full.get("content"))
    seen = set()
    while True:
        name = message.get("name") or ""
        if name in HISTORY_TOOL_NAMES:
            return True
        if name != "read_tool_result" or not data.get("_origin_result_id"):
            return False
        try:
            identifier = UUID(data["_origin_result_id"])
        except (ValueError, TypeError):
            return True
        if identifier in seen:
            return True
        seen.add(identifier)
        row = db.get(AgentToolExecution, identifier)
        if row is None or row.conversation_id != conversation_id or not row.encrypted_result:
            return True
        message = decrypt_items(row.encrypted_result)[0]["message"]
        data = metadata(message.get("content"))


def read(data, content, identifier, arguments, budget, *, knowledge=False):
    offset, limit = arguments.get("offset", 0), arguments.get("limit", 4000)
    if "candidate_offset" in arguments:
        if (not knowledge or "field" in arguments or "find" in arguments or "offset" in arguments
                or not isinstance(data.get("evidence"), list)):
            return {"error": "候选分页仅适用于知识库结果，不能与文本分页参数混用"}
        return {**evidence_page(data, identifier, budget, arguments["candidate_offset"]),
            "_origin_result_id": str(identifier)}
    fields = text_fields(data)
    field = arguments.get("field")
    if field is not None:
        if field not in fields:
            return {"error": "请选择 text_fields 中的文本区域", "text_fields": list(fields)[:40]}
        content = fields[field]
    total = len(content)
    offset = min(offset, total)
    if arguments.get("find") is not None:
        found = content.find(arguments["find"], offset)
        if found < 0:
            return {"result_id": str(identifier), "_origin_result_id": str(identifier), "field": field, "found": False, "offset": offset,
                "next_offset": None, "total_characters": total}
        offset = found
    limit = min(limit, max(1, (budget - 400) // 3))
    end = min(total, offset + limit)
    result = {"result_id": str(identifier), "_origin_result_id": str(identifier), "field": field, "offset": offset, "end_offset": end,
        "text": content[offset:end], "next_offset": end if end < total else None,
        "total_characters": total, "truncated": end < total, "text_fields": list(fields)[:40],
        "notice": "历史工具观察，未执行原操作；不代表当前资料状态或当前证据"}
    if "find" in arguments:
        result["found"] = True
    if knowledge and field and field.startswith("evidence.") and end > offset:
        index = int(field.split(".")[1])
        evidence = {**data["evidence"][index], "text": content[offset:end]}
        result["evidence"] = [evidence]
        result["notice"] = "已重新核对本页文档版本与权限；仅本页返回的正文可作当前证据"
    for key in ("source_id", "url", "title", "fetched_at", "exit_code", "status", "error", "uncertain", "isError", "output_capture"):
        if key in data:
            result[key] = data[key]
    return result
