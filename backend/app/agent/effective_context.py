"""管理当前上下文窗口、历史压缩和工具结果恢复。"""
import math
import json
from contextlib import nullcontext
from copy import deepcopy
from uuid import UUID, uuid5

from .loop import AgentCancelled
from .context_windows import ContextWindowError, WindowStore, groups, make_item, project
from .conversation_context import (
    HISTORY_TOOL, SUMMARY_INSTRUCTION, SUMMARY_PREFIX, estimate_input, estimate_request, input_budget,
)
from .retired_tools import HISTORY_TOOL_NAMES, retired_message
from ..model_runtime.client import LLMConfigurationError, LLMProviderError, LLMContextCapacityError


class ContextManager:
    def __init__(self, factory, access, conversation_id, config, provider, meter, request_id,
                 *, manual=False, skill_versions=None):
        self.factory, self.access, self.conversation_id = factory, access, conversation_id
        self.config, self.provider, self.meter, self.request_id = config, provider, meter, request_id
        self.manual, self.skill_versions = manual, skill_versions
        self.store = WindowStore(access, conversation_id, config)
        self.items, self.messages = [], []
        self.retired_results = {}
        self.rejected_images = set()
        self.window_id, self.revision, self.attempted_revision = None, 0, None
        self.checkpoint_id = None
        self.did_compact, self.attempt = False, 0
        self.current_message_id, self.current_sequence = None, None

    def adopt(self, state, items):
        self.items = deepcopy(items)
        self.window_id, self.revision = state.window_id, state.revision
        self.checkpoint_id, self.attempted_revision = state.checkpoint_id, state.attempted_revision
        self.scope = state.scope_digest

    def history(self, db, conversation, rows=None):
        state, items = self.store.load(db, rows)
        self.adopt(state, items)
        complete, _ = groups(items)
        # Pending calls are normalized in start, after the new request owns the
        # generation slot. Previewing context must not replay or finalize them.
        replacements = {item["id"]: visible for item, _, visible, _, _ in self.result_projections(db)}
        return self.project_items([{**item, "message": replacements.get(item["id"], item["message"])}
                                   for group in complete for item in group], db=db)

    def visible_items(self, items, db=None):
        from sqlalchemy import select
        from sqlalchemy.orm import selectinload
        from ..conversations.attachments import (HISTORY_UNAVAILABLE, historical_user_content,
                                                 project_historical_media)
        from ..conversations.jobs import accepted_steering
        from ..models import ChatMessage, ConversationExecution

        def historical(item):
            return self.manual or not self.request_id or item.get("request_id") != str(self.request_id)

        identifiers = {UUID(item["message_id"]) for item in items if historical(item)
                       and item["source"] == "user" and item.get("message_id") and item.get("sequence") is not None}
        with (self.factory() if db is None else nullcontext(db)) as session:
            checked = self.access.revalidate(session)
            # 旧窗口有时内联正文；仅用本会话可核对的原消息恢复附件引用。
            rows = {str(row.id): row for row in session.scalars(select(ChatMessage).where(
                ChatMessage.conversation_id == self.conversation_id, ChatMessage.id.in_(identifiers),
                ChatMessage.role == "user", ChatMessage.attachments.any())
                .options(selectinload(ChatMessage.attachments)))} if identifiers else {}
            steering, visible = {}, []
            for item in items:
                message = item["message"]
                if item.get("image_refs"):
                    refs = project_historical_media(session, checked, {"content": item["image_refs"]})
                    message = {**message, "content": message["content"] + "\n" +
                               "\n".join(part["text"] for part in refs["content"])}
                if historical(item):
                    row = rows.get(item.get("message_id"))
                    if row:
                        content = message.get("content")
                        refs = {part.get("attachment_id"): part for part in content or []
                                if isinstance(part, dict) and part.get("attachment_id")} if isinstance(content, list) else {}
                        # 已保存的摘要优先，避免用后来变化的附件身份覆盖冻结引用。
                        parts = historical_user_content(row)
                        if not row.attachment_manifest:
                            for part in parts:
                                if previous := refs.get(part.get("attachment_id")):
                                    part["sha256"] = previous.get("sha256")
                                    part["size_bytes"] = previous.get("size_bytes")
                                    if part.get("content_type") == "application/pdf" and previous.get("type") == "chat_pdf":
                                        part["type"] = "chat_pdf"
                        message = {**message, "content": parts}
                    elif (item["source"] == "user" and item.get("message_id") and item.get("sequence") is None
                          and item.get("request_id")):
                        request = UUID(item["request_id"])
                        if request not in steering:
                            execution = session.get(ConversationExecution, request)
                            steering[request] = {block["id"]: block for block in accepted_steering(session, request)} if (
                                execution and execution.conversation_id == self.conversation_id) else {}
                        block = steering[request].get(item["message_id"])
                        content = message.get("content")
                        refs = {part.get("attachment_id"): part for part in content if isinstance(part, dict)} if (
                            isinstance(content, list)) else {}
                        if block and any(a["id"] not in refs for a in block.get("attachments", [])):
                            message = {**message, "content": [{"type": "text", "text": block.get("text") or ""},
                                *(refs.get(a["id"], {"type": "text", "text": HISTORY_UNAVAILABLE})
                                  for a in block["attachments"])]}
                    message = project_historical_media(session, checked, message)
                if self.rejected_images and isinstance(message.get("content"), list):
                    message = {**message, "content": [
                        {**part, "reference_only": True} if part.get("attachment_id") in self.rejected_images
                        else part for part in message["content"]]}
                visible.append({**item, "message": message})
        return visible

    def remember_images(self, identifiers):
        """本轮后续工具调用沿用引用，跨轮由历史投影统一处理。"""
        self.rejected_images.update(identifiers)

    def project_items(self, items, db=None):
        return project(self.visible_items(items, db=db), self.config)

    def start(self, system, query=None):
        _, pending = groups(self.items)
        if self.requires_tools() and not self.config.thinking.supports_tools:
            raise ContextWindowError("context_tools_required", "当前对话包含工具记录，请选择支持工具的模型或新建对话")
        if pending:
            self.recover_tools(pending)
        self.archive_large_results()
        self.messages = [deepcopy(system), *self.project_items(self.bounded_items())]
        if query is not None and not any(i["message_id"] == str(self.current_message_id)
                and i["source"] == "user" for i in self.items):
            self.record([{"role": "user", "content": query}], "user", "input",
                        message_id=self.current_message_id, sequence=self.current_sequence)
        return self.messages

    def requires_tools(self):
        # 历史预览故意省略未完成的调用，但开始回答时仍要恢复它们。
        return any(item.get("pair_ids") or item["message"].get("tool_calls")
                   or item["message"].get("role") == "tool" for item in self.items)

    def record(self, messages, source, key, *, message_id=None, sequence=None, plan=None, session=None):
        items = [make_item(uuid5(self.request_id, f"{key}:{index}"), message,
            "tool_image" if source == "tool" and message.get("role") == "user" else source,
            self.request_id, message_id, sequence, self.config) for index, message in enumerate(messages)]
        for item in items:
            if plan:
                item["plan"] = deepcopy(plan)
            if item["message"].get("tool_calls"):
                item["tool_intent_version"] = 1
                item["model_key"] = key
        with (self.factory() if session is None else nullcontext(session)) as db:
            state, current = self.store.append(db, items, request_id=self.request_id, revision=self.revision)
            db.commit()
            self.adopt(state, current)
        self.messages = self.messages[:1] + self.project_items(self.bounded_items())
        return self.messages

    def steer(self, message_id):
        from fastapi import HTTPException
        from ..conversations.attachments import attachment_manifest, attachment_read, select_attachments, user_content, validate_messages
        from ..conversations.jobs import finish_steering, lock_steering
        from ..conversations.messages import live_conversation, resolve_input_mentions, resolve_work_reference

        with self.factory() as db:
            locked = lock_steering(db, self.conversation_id, self.request_id, message_id)
            if locked is None:
                return None
            row, payload, entry = locked
            submission = entry.get("input", {"text": entry.get("text", "")})
            text = submission.get("text", "")
            checked = self.access.revalidate(db)
            live_conversation(db, self.conversation_id, checked)
            try:
                mentions = resolve_input_mentions(db, checked,
                    *([UUID(value) for value in submission.get(key, [])]
                      for key in ("document_ids", "knowledge_base_ids", "resource_ids")))
                reference = resolve_work_reference(db, checked, submission.get("work_reference"), optional=True)
                if reference:
                    mentions["work_reference"] = reference
                if any(mentions.values()) and not self.config.thinking.supports_tools:
                    raise HTTPException(422, "当前模型无法使用资料引用")
                attachments = select_attachments(db, checked, [UUID(value)
                    for value in submission.get("attachment_ids", [])])
                manifest = attachment_manifest(attachments, self.config, submission.get("attachment_modes"))
                validate_messages([*self.messages, {"content": user_content(text, attachments, manifest)}],
                                  self.config, db, checked)
            except HTTPException as exc:
                error = (exc.detail if exc.status_code in (409, 413, 422)
                         else "补充消息的附件或资料已不可用，请重新选择")
                finish_steering(row, payload, entry, error=error)
                db.commit()
                return "steering_rejected", {"id": message_id, "error": error}

            content = text
            if any(mentions.values()):
                content += ("\n\n本条消息引用的资料（文档和知识库供 search_knowledge_base 定位，"
                            "资源文件仅提供定位信息）：\n" + json.dumps(mentions, ensure_ascii=False))
            block = {"id": message_id, "type": "user", "text": text, **mentions,
                "attachments": [attachment_read(attachment, manifest[str(attachment.id)]) for attachment in attachments]}
            if submission.get("work_reference") and not reference:
                block["work_reference"] = {"kind": "unavailable"}
            finish_steering(row, payload, entry, block=block)
            self.record([{"role": "user", "content": user_content(content, attachments, manifest)}],
                "user", f"steer:{message_id}", message_id=message_id, session=db)
            return "steered", block

    def output_budget(self, calls=1):
        budget = input_budget(self.config)
        if budget is None:
            budget = 24000
        return max(1, min(4000, budget // 4 // max(1, calls)))

    def paired_tool_arguments(self):
        from .tool_result_reads import metadata

        calls = {uuid5(UUID(item["id"]), call["id"]): call["function"]
                 for item in self.items for call in item["message"].get("tool_calls") or []}

        def find(identifier, name):
            call = calls.get(identifier)
            if call and call.get("name") == name:
                return metadata(call.get("arguments"))

        return find

    def result_projections(self, db=None, *, items=None, for_summary=False):
        from .tool_result_reads import HistoryReceiptProjection

        complete, pending = groups(self.items if items is None else items)
        with (self.factory() if db is None else nullcontext(db)) as session:
            projection = HistoryReceiptProjection(session, self.access, self.conversation_id,
                self.paired_tool_arguments(), for_summary=for_summary)
            for group in [*complete, *([pending] if pending else [])]:
                model = group[0]
                for item in group[1:]:
                    if item["message"].get("role") == "tool":
                        identifier = uuid5(UUID(model["id"]), item["message"]["tool_call_id"])
                        visible, special = self.visible_result(item["message"], identifier,
                            self.output_budget(len(model["pair_ids"])), projection)
                        yield item, identifier, visible, UUID(model["id"]), special

    def visible_result(self, message, identifier, budget, projection):
        """生成模型可见的工具观察；私有回查只在本次投影里重建。"""
        from .tools import bounded_message
        data = projection.project(identifier, message)
        if data is not None:
            safe = {**message, "content": json.dumps(data, ensure_ascii=False)}
            return bounded_message(safe, identifier, budget), True
        name = message.get("name") or ""
        if name in HISTORY_TOOL_NAMES or (name == "read_tool_result"
                and self._retired_origin(identifier, message, projection.db)):
            return retired_message(message), True
        return bounded_message(message, identifier, budget), False

    def _retired_origin(self, identifier, message, db=None):
        if identifier not in self.retired_results:
            from .tool_result_reads import retired_origin
            if db is not None:
                self.retired_results[identifier] = retired_origin(db, self.conversation_id, message, identifier)
            else:
                with self.factory() as session:
                    self.retired_results[identifier] = retired_origin(
                        session, self.conversation_id, message, identifier)
        return self.retired_results[identifier]

    def bounded_items(self, *, items=None, for_summary=False):
        items = self.items if items is None else items
        replacements = {item["id"]: visible for item, _, visible, _, _
                        in self.result_projections(items=items, for_summary=for_summary)}
        return [{**item, "message": replacements.get(item["id"], item["message"])} for item in items]

    def archive_large_results(self):
        """Give legacy oversized observations the same readable receipt as new calls."""
        from .context_windows import encrypt_items
        from ..models import AgentToolExecution
        # 已退役工具的正文连归档都不能落成新记录，否则重启后仍可被读回。
        oversized = [(item, identifier, model_id) for item, identifier, visible, model_id, retired
            in self.result_projections() if visible != item["message"] and not retired]
        if not oversized:
            return
        with self.factory() as db:
            self.store.lock(db, self.request_id)
            for item, identifier, model_id in oversized:
                if db.get(AgentToolExecution, identifier) is None:
                    db.add(AgentToolExecution(id=identifier, conversation_id=self.conversation_id,
                        request_id=UUID(item["request_id"]) if item.get("request_id") else self.request_id,
                        model_item_id=model_id,
                        call_id=item["message"]["tool_call_id"], name=item["message"].get("name", ""),
                        status="completed", encrypted_result=encrypt_items([item])))
            db.commit()

    def begin_tool(self, call):
        from ..models import AgentToolExecution
        from app.integrations.mcp_client import encrypt_headers
        _, pending = groups(self.items)
        if not pending or call.id not in pending[0]["pair_ids"]:
            raise ContextWindowError("context_suffix_incompatible", "工具调用缺少对应模型记录")
        model_item = UUID(pending[0]["id"])
        identifier = uuid5(model_item, call.id)
        with self.factory() as db:
            self.store.lock(db, self.request_id)
            if db.get(AgentToolExecution, identifier):
                # This slot was already admitted. Never execute its side effect twice.
                raise ContextWindowError("tool_execution_already_started", "该工具调用已经开始，请继续会话核对已有结果")
            db.add(AgentToolExecution(id=identifier, conversation_id=self.conversation_id,
                request_id=self.request_id, model_item_id=model_item, call_id=call.id, name=call.name, status="running",
                encrypted_arguments=encrypt_headers({"arguments": json.dumps(call.arguments)})))
            db.commit()
        return identifier

    def finish_tool(self, identifier, message, budget):
        from .context_windows import encrypt_items
        from ..models import AgentToolExecution
        from .tools import bounded_message
        raw = make_item(uuid5(identifier, "full-result"), message, "tool", self.request_id)
        with self.factory() as db:
            # Save known truth even if stop changed active_request_id while the
            # tool was finishing. Only window appends require the active slot.
            row = db.get(AgentToolExecution, identifier, with_for_update=True)
            row.encrypted_result = encrypt_items([raw])
            data = json.loads(message["content"])
            row.status = ("uncertain" if data.get("uncertain") else "cancelled" if data.get("status") == "cancelled"
                else "failed" if data.get("error") or data.get("isError") else "completed")
            db.commit()
        visible = bounded_message(message, identifier, budget)
        self.record([visible], "tool", f"tool-result:{identifier}",
            plan=data if message.get("name") == "update_plan" and data.get("plan") and not data.get("error") else None)
        return visible

    def recover_tools(self, pending):
        from .context_windows import decrypt_items, encrypt_items
        from ..models import AgentToolExecution
        model = pending[0]
        returned = {i["message"].get("tool_call_id") for i in pending[1:]}
        missing = [c for c in model["message"]["tool_calls"] if c["id"] not in returned]
        recovered, plan = [], None
        for call in missing:
            identifier = uuid5(UUID(model["id"]), call["id"])
            name = call["function"]["name"]
            with self.factory() as db:
                self.store.lock(db, self.request_id)
                row = db.get(AgentToolExecution, identifier)
                if name in HISTORY_TOOL_NAMES or (row is not None and row.name in HISTORY_TOOL_NAMES):
                    # 已退役工具不能借断点恢复把已保存的正文重新回投；数据库原始
                    # 记录保持不变，只关闭协议配对所需的回执。
                    message = retired_message({"role": "tool", "tool_call_id": call["id"], "name": name})
                elif row and row.encrypted_result:
                    message = decrypt_items(row.encrypted_result)[0]["message"]
                else:
                    result = self._business_receipt(db, model, call)
                    if result is None:
                        not_started = model.get("tool_intent_version") == 1 and row is None
                        result = {"error": "上次调用尚未执行" if not_started else "上次调用已中断，结果尚未确认；请核对已有结果，勿盲目重复操作",
                            "execution_status": "not_executed" if not_started else "uncertain", "uncertain": not not_started}
                    message = {"role": "tool", "tool_call_id": call["id"], "name": call["function"]["name"],
                               "content": json.dumps(result, ensure_ascii=False)}
                    if row is None:
                        row = AgentToolExecution(id=identifier, conversation_id=self.conversation_id,
                            request_id=UUID(model["request_id"]) if model.get("request_id") else self.request_id,
                            model_item_id=UUID(model["id"]), call_id=call["id"], name=call["function"]["name"])
                        db.add(row)
                    row.status = result.get("execution_status") or ("uncertain" if result.get("uncertain") else
                        "cancelled" if result.get("status") == "cancelled" else
                        "failed" if result.get("error") or result.get("isError") else "completed")
                    row.encrypted_result = encrypt_items([make_item(uuid5(identifier, "recovered-result"),
                        message, "tool", self.request_id)])
                db.commit()
            from .tools import bounded_message
            if message.get("name") == "update_plan":
                value = json.loads(message["content"])
                if value.get("plan") and not value.get("error"):
                    plan = value
            recovered.append(bounded_message(message, identifier, self.output_budget(len(missing))))
        # Close the whole outstanding suffix before projecting to another
        # protocol. No intermediate incomplete group is sent to any model.
        self.record(recovered, "tool", f"recovered:{model['id']}", plan=plan)

    def _business_receipt(self, db, model, call):
        """Read existing local receipts only; never poll/replay an external tool."""
        from sqlalchemy import select
        from hashlib import sha256
        from ..models import KnowledgeBaseToolExecution, RemoteToolExecution
        from app.integrations.mcp_client import decrypt_headers
        if not model.get("request_id"):
            return None
        name, request = call["function"]["name"], UUID(model["request_id"])
        from app.integrations.plugins.authoring import NAME as PLUGIN_PREVIEW_NAME, receipt as plugin_receipt
        if name == PLUGIN_PREVIEW_NAME:
            from fastapi import HTTPException
            from app.integrations.plugins.services import get_preview
            try:
                return plugin_receipt(get_preview(db, self.access, uuid5(UUID(model["id"]), call["id"])))
            except HTTPException as exc:
                if exc.status_code != 404:
                    raise
                return None
        from app.integrations.mcp_connection_tool import NAME as MCP_CONNECTION_NAME, get_proposal, read_proposal, tool_result
        if name == MCP_CONNECTION_NAME:
            from fastapi import HTTPException
            try:
                proposal = get_proposal(db, self.access, self.conversation_id, request,
                    uuid5(UUID(model["id"]), call["id"]))
            except HTTPException as exc:
                if exc.status_code != 404:
                    raise
                return None
            return (tool_result() if proposal.status == "pending"
                    else {"status": read_proposal(db, self.access, proposal)["status"]})
        if name in ("generate_image", "edit_image"):
            from ..models import ImageTask
            from ..images.tasks import TERMINAL, tool_read
            task = db.scalar(select(ImageTask).where(
                ImageTask.agent_tool_execution_id == uuid5(UUID(model["id"]), call["id"]),
                ImageTask.account_id == self.access.user_id,
                ImageTask.actor_user_id == self.access.user_id))
            if task and task.status in TERMINAL:
                return tool_read(task)
        key = model.get("model_key", "")
        if key.startswith("model:"):
            activity = f"tool-{key.split(':')[1]}-{call['id']}"
            receipt = db.get(KnowledgeBaseToolExecution, uuid5(request, "knowledge-base-tool:" + activity))
            if receipt and receipt.account_id == self.access.user_id and receipt.user_id == self.access.user_id:
                return receipt.result
            from ..models import CloudComputerCommand, CloudComputerSession
            from app.cloud_computer.runtime import tool_request_id
            command = db.scalar(select(CloudComputerCommand).join(CloudComputerSession).where(
                CloudComputerCommand.request_id == tool_request_id(request, activity),
                CloudComputerSession.conversation_id == self.conversation_id,
                CloudComputerSession.account_id == self.access.user_id,
                CloudComputerSession.user_id == self.access.user_id))
            if command and command.status not in ("queued", "preparing", "running", "submitted") and command.result:
                result = dict(command.result)
                if name in ("write_file", "apply_patch", "delete_file", "read_file", "list_files"):
                    file_result = result.get("file_result", {})
                    return ({"error": file_result["error"], "status_code": file_result.get("status_code")}
                        if file_result.get("error") else file_result.get("value") or result)
                return result
        # 仅恢复 MCP 回执。题库工具已从对话运行时移除，历史未完成的题库调用
        # 保持“结果尚未确认”的 fail-closed 语义，不能借此重新读取旧正文。
        if name.startswith("mcp_"):
            try:
                args = json.loads(call["function"]["arguments"])
            except (TypeError, ValueError):
                return None
            signature = json.dumps([name, args], sort_keys=True, ensure_ascii=True)
            identifier = uuid5(UUID(model["id"]), call["id"])
            fingerprint = sha256(signature.encode()).hexdigest()
            scope = (
                RemoteToolExecution.request_id == request,
                RemoteToolExecution.owner_id == self.access.user_id, RemoteToolExecution.account_id == self.access.user_id,
                RemoteToolExecution.tool_name == name, RemoteToolExecution.arguments_digest == fingerprint)
            receipt = db.scalar(select(RemoteToolExecution).where(*scope,
                RemoteToolExecution.invocation_id == identifier))
            if receipt is None:
                from ..models import AgentToolExecution
                executions = db.scalars(select(AgentToolExecution.id).where(
                    AgentToolExecution.request_id == request, AgentToolExecution.name == name)).all()
                legacy = db.scalars(select(RemoteToolExecution).where(*scope,
                    RemoteToolExecution.invocation_id.is_(None))).all()
                # Parameter equality alone never identifies an invocation.
                if executions == [identifier] and len(legacy) == 1:
                    receipt = legacy[0]
            if receipt and receipt.encrypted_result:
                return json.loads(decrypt_headers(receipt.encrypted_result)["tool_result"])
        return None

    def read_result(self, arguments):
        from .context_windows import ContextWindowError, decrypt_items
        from ..models import AgentToolExecution
        from .tool_result_reads import (HISTORY_RECEIPT_NOTICE, HISTORY_TOOL_NAME, HISTORY_TOOLS, HistoryReceiptProjection,
                                       authorize, metadata, read, result_arguments)
        try:
            identifier = result_arguments(arguments)
        except (ValueError, KeyError, TypeError):
            return {"error": "请提供有效的 result_id、offset 和 1 至 8000 的 limit"}
        with self.factory() as db:
            self.store.lock(db)
            row = db.get(AgentToolExecution, identifier)
            projection = HistoryReceiptProjection(db, self.access, self.conversation_id, self.paired_tool_arguments())
            if row is None:
                # 部分旧窗口没有独立回执；只接受同窗口里仍可配对的历史回查。
                complete, pending = groups(self.items)
                for group in complete + ([pending] if pending else []):
                    for item in group[1:]:
                        message = item["message"]
                        if (message.get("name") == HISTORY_TOOL_NAME and message.get("role") == "tool"
                                and uuid5(UUID(group[0]["id"]), message["tool_call_id"]) == identifier):
                            safe = projection.project(identifier, message)
                            return read(safe, json.dumps(safe, ensure_ascii=False), identifier,
                                        arguments, self.output_budget())
            if row is None or row.conversation_id != self.conversation_id or not row.encrypted_result:
                return {"error": "该工具结果不存在或尚未确认"}
            try:
                message = decrypt_items(row.encrypted_result)[0]["message"]
            except (ContextWindowError, IndexError, KeyError):
                if row.name not in HISTORY_TOOLS:
                    raise
                message = {"name": row.name, "tool_call_id": row.call_id}
            content = message.get("content") or ""
            data = metadata(content)
            from fastapi import HTTPException
            try:
                if row.name in HISTORY_TOOLS and (message.get("name") != row.name
                        or message.get("tool_call_id") != row.call_id):
                    safe = {"notice": HISTORY_RECEIPT_NOTICE}
                else:
                    safe = projection.project(identifier, message)
                knowledge = safe is None and authorize(db, self.access, row, message, data)
            except HTTPException as error:
                return {"error": str(error.detail), "error_code": "result_access", "status_code": error.status_code}
            if safe is not None:
                data, content = safe, json.dumps(safe, ensure_ascii=False)
                if safe == {"notice": HISTORY_RECEIPT_NOTICE} and "field" in arguments:
                    return safe
            return read(data, content, identifier, arguments, self.output_budget(), knowledge=knowledge)

    def current_plan(self):
        plan = None
        for item in self.items:
            if item.get("plan"):
                plan = item["plan"]
            if item["message"].get("name") == "update_plan":
                try:
                    result = json.loads(item["message"].get("content") or "{}")
                    if result.get("plan") and not result.get("error"):
                        plan = result
                except (ValueError, TypeError):
                    pass
        return plan

    def _candidate(self, summary, prefix, tools, budget):
        items = self.bounded_items()
        complete, pending = groups(items)
        protected_ids = self.protected_ids()
        handoff = make_item(uuid5(self.request_id, f"handoff:{self.window_id}:{self.revision}"),
            {"role": "user", "content": SUMMARY_PREFIX + summary}, "handoff", self.request_id)
        if plan := self.current_plan():
            handoff["plan"] = deepcopy(plan)
            handoff["message"]["content"] += "\n当前任务计划（模型维护的进展记录）：\n" + json.dumps(plan, ensure_ascii=False)
        selected = set(protected_ids)
        visible = {i["id"]: i for i in self.visible_items(items)}
        # 交接项仅保存可复核的附件身份。旧问题由摘要承接，不把图片正文带回新窗口。
        references = {}
        summarized = set()
        for item in items:
            if item["id"] in selected:
                continue
            content = item["message"].get("content")
            refs = list(item.get("image_refs", []))
            if item["source"] == "user" and isinstance(content, list):
                images = [p for p in content if p.get("type") == "chat_image"]
                if images and all(p.get("type") in ("text", "chat_image") for p in content):
                    summarized.add(item["id"])
                    refs.extend(images)
            for part in refs:
                references[part["attachment_id"]] = {k: part[k] for k in
                    ("type", "attachment_id", "sha256", "size_bytes", "legacy_at") if k in part}
        if references:
            handoff["image_refs"] = list(references.values())[-16:]
            visible[handoff["id"]] = self.visible_items([handoff])[0]
        # Codex: retain real user messages newest first, with a 20k token ceiling.
        retained_tokens = 0
        for item in reversed(items):
            if item["source"] != "user" or item["id"] in selected or item["id"] in summarized:
                continue
            message = visible[item["id"]]["message"]
            # Historical multimodal items stay whole. Current multimodal input is protected above.
            cost = estimate_input([message])
            if retained_tokens + cost > 20000:
                break
            proposed = [i for i in items if i["id"] in selected or i["id"] == item["id"]]
            proposed = [i for i in proposed if i not in pending] + [handoff] + pending
            if estimate_request(self.config, prefix + project([visible.get(i["id"], i) for i in proposed], self.config), tools) > budget:
                break
            selected.add(item["id"])
            retained_tokens += cost
        # Keep original item order; place the handoff before an unfinished tool suffix.
        retained = [i for i in items if i["id"] in selected and i not in pending]
        # 回查投影只能用于估算和本次发送，不把经授权的附件文字固化到新窗口。
        from .tool_result_reads import HISTORY_TOOLS
        raw = {item["id"]: item for item in self.items if item["message"].get("role") == "tool"
               and item["message"].get("name") in HISTORY_TOOLS}
        return [raw.get(item["id"], item) for item in retained + [handoff] + pending]

    def protected_ids(self):
        complete, pending = groups(self.items)
        protected = {i["id"] for i in pending}
        unread_tools = bool(complete and complete[-1][-1]["source"] in ("tool", "tool_image"))
        if not self.manual or unread_tools:
            current = next((i for i in reversed(self.items) if i["source"] == "user"), None)
            if current:
                protected.add(current["id"])
            if unread_tools:
                protected.update(i["id"] for i in complete[-1])
        return protected

    def _summary_input(self, tools, budget):
        from ..conversations.attachments import summary_content
        complete, pending = groups(self.visible_items(self.bounded_items(for_summary=True)))
        protected = self.protected_ids()
        selected = list(complete) + ([pending] if pending else [])
        while True:
            safe = [{k: v for k, v in i["message"].items()
                     if k in ("role", "content", "tool_calls", "tool_call_id", "name")}
                    for group in selected for i in group]
            messages = [{"role": "system", "content": SUMMARY_INSTRUCTION},
                        {"role": "user", "content": summary_content(safe)}]
            if estimate_request(self.config, messages) <= budget:
                return messages
            removable = next((index for index, group in enumerate(selected)
                if not any(i["id"] in protected for i in group)), None)
            if removable is None:
                raise ContextWindowError("context_capacity_exceeded", "当前问题或必需资料超出模型容量，请缩短输入或选择容量更大的模型")
            previous = estimate_request(self.config, messages)
            del selected[removable]
            if not selected:
                raise ContextWindowError("context_capacity_exceeded", "待整理内容超出模型容量，请选择容量更大的模型")
            # Removing a whole group strictly decreases the serialized source, including pairs/images.
            if estimate_request(self.config, [{"role": "system", "content": SUMMARY_INSTRUCTION},
                {"role": "user", "content": summary_content([i["message"] for g in selected for i in g])}]) >= previous:
                raise ContextWindowError("context_capacity_exceeded", "上下文无法继续缩减，请新建会话")

    def prepare(self, messages, tools, emit, check_active, *, force=False):
        from .tool_result_reads import HISTORY_TOOLS

        if any(message.get("role") == "tool" and message.get("name") in HISTORY_TOOLS for message in messages):
            # 即使未触发压缩，同一轮的再次出站也不能直接复用上次的授权结果。
            messages[:] = messages[:1] + self.project_items(self.bounded_items())
            self.messages = messages
        budget = input_budget(self.config)
        before = estimate_request(self.config, messages, tools)
        if budget is None:
            if self.manual:
                raise LLMConfigurationError("上下文保护未就绪，请联系管理员配置模型容量")
            return messages
        if force:
            protected = [i for i in self.bounded_items() if i["id"] in self.protected_ids()]
            fixed = estimate_request(self.config, messages[:1] + self.project_items(protected), tools)
            # System/tool schemas cannot be compacted. Shrink history while
            # leaving a bounded handoff allowance above that fixed floor.
            budget = min(budget, before - 1, max(math.floor(before * .65), fixed + 1024))
        trigger = min(budget, self.config.context_capacity * 9 // 10) if self.config.context_capacity else budget
        if not self.manual and not force and before < trigger:
            return messages
        if not force and self.attempted_revision == self.revision:
            if before > budget:
                raise ContextWindowError("context_capacity_exceeded", "上下文超出模型容量，请缩短输入或选择容量更大的模型")
            return messages
        protected = [i for i in self.bounded_items() if i["id"] in self.protected_ids()]
        if estimate_request(self.config, messages[:1] + self.project_items(protected), tools) > budget:
            raise ContextWindowError("context_capacity_exceeded", "当前问题或必需资料超出模型容量，请缩短输入或选择容量更大的模型")
        if not self.eligible():
            if before > budget:
                raise ContextWindowError("context_capacity_exceeded", "当前问题或必需资料超出模型容量，请缩短输入或新建会话")
            return messages
        check_active()
        self.attempt += 1
        parent_revision, parent_window = self.revision, self.window_id
        install_id = uuid5(self.request_id, f"compact:{parent_window}:{parent_revision}")
        call_id = f"compact-{self.attempt}"
        emit(("compaction", {"call_id": call_id, "status": "running", "label": "整理早期上下文"}))
        try:
            summary_messages = self._summary_input(tools, budget)
            def invoke():
                result = None
                for name, data in self.provider.stream_with_tools(summary_messages, [], tool_choice="auto"):
                    check_active()
                    if name == "complete":
                        result = data
                if result is None or not result.content or not result.content.strip() or result.tool_calls:
                    raise LLMProviderError("整理未返回有效摘要")
                return result
            def metered_invoke():
                if hasattr(self.provider, "invoke_routed"):
                    response = self.provider.invoke_routed(invoke, summary_messages, [], meter=self.meter)
                    if getattr(self.provider.config, "catalog_model_id", None):
                        self.config = self.store.config = self.provider.config
                    return response
                return self.meter.invoke(self.provider, invoke, summary_messages, []) if self.meter else invoke()
            from app.infra.upstream_retries import retry_activity
            with retry_activity(check_active, emit, {"call_id": call_id, "name": "compact_context",
                    "label": "整理早期上下文", "kind": "compaction"}, finish=False):
                try:
                    result = metered_invoke()
                except LLMContextCapacityError:
                    if (hasattr(self.provider, "context_rejection_retry_safe")
                            and not self.provider.context_rejection_retry_safe()):
                        raise
                    # Shrink the summary request itself, dropping oldest complete
                    # groups from the current window only. Exactly one retry.
                    summary_messages = self._summary_input(tools,
                        min(budget, math.floor(estimate_request(self.config, summary_messages) * .65)))
                    check_active()
                    result = metered_invoke()
            check_active()
            effective_budget = input_budget(self.config)
            if effective_budget is not None:
                budget = min(budget, effective_budget)
                trigger = min(trigger, budget)
            replacement = self._candidate(result.content, messages[:1], tools, budget)
            compacted = messages[:1] + self.project_items(self.bounded_items(items=replacement))
            after = estimate_request(self.config, compacted, tools)
            if after > budget:
                raise ContextWindowError("context_capacity_exceeded", "整理后近期上下文仍超出模型容量，请缩短输入或选择容量更大的模型")
            if after >= before:
                raise LLMProviderError("整理未缩小上下文，已保留原上下文")
            with self.factory() as db:
                state, installed = self.store.install(db, replacement, request_id=self.request_id,
                    revision=parent_revision, window_id=parent_window, install_id=install_id,
                    summary=result.content, before=before, after=after,
                    budget={"hard_input": budget, "trigger": trigger, "user_history_limit": 20000},
                    expected_scope=self.scope)
                db.commit()
                self.adopt(state, installed)
            # Mutate the Agent's actual list before any completion notification is observable.
            messages[:] = messages[:1] + self.project_items(self.bounded_items())
            self.messages = messages
            self.did_compact = True
            emit(("compaction", {"call_id": call_id, "status": "completed", "label": "上下文已压缩",
                "summary": "", "estimated_before": before, "estimated_after": after,
                "window_id": str(self.window_id), "context_revision": self.revision}))
            emit(("context", self.state(messages, tools)))
            return messages
        except AgentCancelled:
            raise
        except (LLMProviderError, LLMConfigurationError) as exc:
            self.attempted_revision = parent_revision
            with self.factory() as db:
                from ..models import ConversationContext
                state = db.get(ConversationContext, self.conversation_id)
                if state and state.revision == parent_revision and state.window_id == parent_window:
                    state.attempted_revision = parent_revision
                    db.commit()
            emit(("compaction", {"call_id": call_id, "status": "failed", "label": "上下文整理未完成",
                "summary": str(exc), "error_code": getattr(exc, "code", "context_summary_failed")}))
            if self.manual or force or before > budget or isinstance(exc, ContextWindowError):
                raise
            return messages

    def eligible(self):
        if self.checkpoint_id and self.attempted_revision == self.revision:
            return False
        complete, _ = groups(self.items)
        current = next((i["id"] for i in reversed(self.items) if i["source"] == "user"), None)
        return any(any(i["source"] not in ("user", "handoff") for i in g)
            or any(i["source"] == "user" and (self.manual or i["id"] != current) for i in g) for g in complete)

    def state(self, messages, tools):
        return {"estimated_input_tokens": estimate_request(self.config, messages, tools), "capacity": self.config.context_capacity,
            "output_reserve": self.config.max_output_tokens, "usable_input_tokens": input_budget(self.config),
            "estimate_source": "conservative_v2", "status": "completed" if self.checkpoint_id else "idle",
            "eligible": self.eligible(), "protection_ready": input_budget(self.config) is not None,
            "window_id": str(self.window_id) if self.window_id else None, "context_revision": self.revision}

    def read_original(self, arguments):
        from .tool_result_reads import history_arguments, history_page, history_payload, history_row, history_rows

        try:
            start, end, offset, limit = history_arguments(arguments)
        except ValueError:
            return {"error": "请指定最多 20 条消息的有效序号范围"}
        with self.factory() as db:
            self.store.access = self.access
            conversation, _ = self.store.lock(db)
            rows = history_rows(db, conversation.id, start, end)
            result = history_payload([history_row(db, self.access, row) for row in rows])
            content = json.dumps(result, ensure_ascii=False)
            limit = min(limit, max(1, (self.output_budget() - 250) // 3))
            if not offset and len(content) <= limit:
                return {**result, "next_offset": None}
            return history_page(result, content, offset, min(len(content), offset + limit))
