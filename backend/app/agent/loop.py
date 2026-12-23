"""Permission-aware ReAct runtime for knowledge-base conversations."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from collections.abc import Iterator
from typing import Any, Callable, TypedDict
from uuid import UUID

from fastapi import HTTPException
from langgraph.graph import END, StateGraph
from langgraph.config import get_stream_writer
from sqlalchemy import or_, select

from ..model_runtime.client import LLMProviderError, LLMContextCapacityError, OpenAICompatibleChatProvider, ToolCall
from ..models import Document, DocumentStatus, KnowledgeBase, KnowledgeBaseStatus
from app.files.image_reading import model_image_message
from app.infra.upstream_retries import retry_activity
from app.integrations.mcp_connection_tool import NAME as MCP_CONNECTION_TOOL
from app.integrations.plugins.authoring import NAME as PLUGIN_PREVIEW_TOOL
from ..knowledge.tools import LABELS as KNOWLEDGE_TOOL_LABELS
from .tool_errors import tool_outcome

from .model_turn import prepare_model_turn
from .retrieval_instructions import AGENT_SYSTEM_PROMPT, DISCOVER_TOOL, SEARCH_TOOL
from .tool_feedback import FILE_TOOL_NAMES, tool_failure_summary


class AgentState(TypedDict, total=False):
    web_sources: list[dict[str, Any]]
    messages: list[dict[str, Any]]
    tool_calls: list[ToolCall]
    tool_messages: list[dict[str, Any]]
    steps: int
    citations: list[dict[str, Any]]
    traces: list[dict[str, Any]]
    answer: str | None
    steering_pending: bool
    all_tool_calls: list[ToolCall]
    tool_results: list[dict[str, Any]]
    usage_events: list[dict[str, Any]]


@dataclass(frozen=True)
class AgentRun:
    citations: list[dict[str, Any]]
    traces: list[dict[str, Any]]
    tool_calls: list[dict[str, Any]]
    tool_results: list[dict[str, Any]]
    steps: int
    answer: str | None
    usage_events: list[dict[str, Any]]
    protocol_messages: list[dict[str, Any]] = field(default_factory=list, repr=False)
    web_sources: list[dict[str, Any]] = field(default_factory=list)


class AgentCancelled(RuntimeError):
    """The user stopped this request or its conversation was deleted."""


def _tool_message(call: ToolCall, result: dict[str, Any]) -> dict[str, Any]:
    return {
        "role": "tool",
        "tool_call_id": call.id,
        "name": call.name,
        "content": json.dumps(result, ensure_ascii=False),
    }


def stream_retrieval_agent(
    *,
    query: str,
    knowledge_base_ids: list[UUID],
    history: list[dict[str, str]],
    factory,
    access,
    retrieve: Callable,
    provider: OpenAICompatibleChatProvider,
    knowledge_base_mentions: list[dict[str, str]] | None = None,
    is_active: Callable[[], bool] | None = None,
    extensions=None,
    meter=None,
    context_manager=None,
    search=None,
    document_mentions: list[dict[str, str]] | None = None,
    resource_mentions: list[dict[str, Any]] | None = None,
    read_steering=None,
) -> Iterator[tuple[str, Any]]:
    """Run model/tool rounds until the model answers, the user stops, or a request fails."""
    from app.skills.discovery import prompt as skill_prompt
    knowledge_base_mentions = knowledge_base_mentions or []
    document_mentions = document_mentions or []
    with factory() as db:
        access.revalidate(db)
    initial = [
        {
            "role": "system",
            "content": AGENT_SYSTEM_PROMPT
            + "\n云电脑环境能力：" + getattr(extensions, "environment_description", "未提供；不要假定具体预装软件或版本。")
            + skill_prompt(extensions.skills if extensions else [], getattr(extensions, "builtin_skills", ()))
            + "\n用户本轮提及的文档（可按需在 search_knowledge_base 的 document_ids 中指定）："
            + json.dumps(document_mentions, ensure_ascii=False)
            + "\n用户本轮提及的知识库（优先线索，不构成检索边界）："
            + json.dumps(knowledge_base_mentions, ensure_ascii=False)
            + "\n用户本轮提及的资源文件（仅定位元数据，按任务需要调用文件工具）："
            + json.dumps(resource_mentions or [], ensure_ascii=False),
        },
        *history,
        {"role": "user", "content": query},
    ]
    if context_manager:
        initial = context_manager.start(initial[0], query)

    graph = StateGraph(AgentState)

    def check_active():
        if is_active is not None and not is_active():
            raise AgentCancelled()

    def take_steering(write, *, seal=False, entries=None):
        accepted = False
        if read_steering is not None:
            for message_id in entries if entries is not None else read_steering(seal):
                result = context_manager.steer(message_id)
                if result is not None:
                    accepted = accepted or result[0] == "steered"
                    write(result)
        return accepted

    def plan(state: AgentState) -> AgentState:
        check_active()
        write = get_stream_writer()
        tools = []
        if context_manager is None or context_manager.config.thinking.supports_tools:
            extension_tools = (extensions.model_tools(state["messages"]) if extensions and hasattr(extensions, "model_tools")
                else extensions.tools if extensions else [])
            tools = [DISCOVER_TOOL, SEARCH_TOOL] + extension_tools + (search.tools if search else [])
        if context_manager and context_manager.config.thinking.supports_tools:
            from .conversation_context import HISTORY_TOOL
            from .tools import PLAN_TOOL, RESULT_TOOL
            tools = tools + [HISTORY_TOOL, PLAN_TOOL, RESULT_TOOL]
        elif context_manager is None:
            from .tools import PLAN_TOOL
            tools = tools + [PLAN_TOOL]
        messages = context_manager.messages if take_steering(write) else state["messages"]
        if context_manager:
            messages = context_manager.prepare(messages, tools, write, check_active)
        round_number = state.get("steps", 0) + 1

        def sampled(attempt):
            suffix = f"{round_number}-{attempt}"
            text_id, thinking_id = f"text-{suffix}", f"thinking-{suffix}"
            text_stages = {}
            def invoke():
                return model_response(text_id, thinking_id, text_stages)
            try:
                if hasattr(provider, "invoke_routed"):
                    response = provider.invoke_routed(invoke, messages, tools, meter=meter)
                    if context_manager and getattr(provider.config, "catalog_model_id", None):
                        context_manager.config = context_manager.store.config = provider.config
                else:
                    response = meter.invoke(provider, invoke, messages, tools) if meter else invoke()
            except BaseException:
                for block_id in text_stages:
                    write(("text_complete", {"block_id": block_id, "stage": "commentary", "status": "interrupted"}))
                write_thinking(thinking_id, "interrupted")
                raise
            write_thinking(thinking_id, "completed")
            return response, text_stages

        def write_thinking(block_id, status):
            if hasattr(provider, "thinking_diagnostic"):
                write(("thinking_status", {"round": round_number, "block_id": block_id, "status": status,
                    "diagnostic": provider.thinking_diagnostic()}))

        def model_response(text_id, thinking_id, text_stages):
            if hasattr(provider, "stream_with_tools"):
                response = None
                for name, data in provider.stream_with_tools(messages, tools, tool_choice="auto"):
                    if name == "complete":
                        response = data
                    else:
                        index = data.get("item_index")
                        block_id = f"{text_id}-{index}" if index is not None else text_id
                        if name == "text_phase":
                            if block_id in text_stages:
                                text_stages[block_id] = data["stage"]
                            continue
                        if name == "delta":
                            text_stages.setdefault(block_id, None)
                        write((name, {**data, "round": round_number,
                            "block_id": thinking_id if name.startswith("thinking_") else block_id}))
                if response is None:
                    from ..model_runtime.sampling import stream_closed
                    raise stream_closed()
                return response
            response = provider.complete_with_tools(messages, tools, tool_choice="auto")
            if response.content:
                text_stages[text_id] = None
                write(("delta", {"text": response.content, "block_id": text_id}))
            return response
        from ..model_runtime.sampling import sample
        def notify(info):
            write(("model_recovering", info))
        def run_sample(attempt):
            if attempt:
                write(("model_resuming", {}))
            return sampled(attempt)
        try:
            response, text_stages = sample(run_sample, check_active, notify, provider=provider)
        except LLMContextCapacityError:
            if not context_manager or (hasattr(provider, "context_rejection_retry_safe")
                                       and not provider.context_rejection_retry_safe()):
                raise
            messages = context_manager.prepare(messages, tools, write, check_active, force=True)
            response, text_stages = sample(lambda attempt: run_sample(f"context-{attempt}"), check_active, notify, provider=provider)
        check_active()
        calls, assistant_message, usage = prepare_model_turn(response, state["messages"], provider, meter)
        usage_events = [*state.get("usage_events", []), usage]
        next_messages = (context_manager.record([assistant_message], "model", f"model:{state.get('steps', 0) + 1}")
            if context_manager else messages + [assistant_message])
        pending = False
        if read_steering is not None and not calls:
            while entries := read_steering(True):
                if take_steering(write, entries=entries):
                    pending = True
                    next_messages = context_manager.messages
                    break
        for block_id, stage in text_stages.items():
            if stage != "commentary":
                stage = "intermediate" if calls or pending else "final"
            write(("text_complete", {"block_id": block_id, "stage": stage, "status": "completed"}))
        return {
            "messages": next_messages,
            "tool_calls": calls,
            "steps": state.get("steps", 0) + 1,
            "answer": response.content if not calls and not pending else None,
            "steering_pending": bool(pending),
            "all_tool_calls": state.get("all_tool_calls", []) + calls,
            "usage_events": usage_events,
        }

    def execute(state: AgentState) -> AgentState:
        write = get_stream_writer()
        citations = {item["chunk_id"]: item for item in state.get("citations", [])}
        traces: list[dict[str, Any]] = list(state.get("traces", []))
        messages: list[dict[str, Any]] = []
        image_inputs: list[Any] = []
        tool_results: list[dict[str, Any]] = list(state.get("tool_results", []))
        web_sources = {item["source_id"]: item for item in state.get("web_sources", [])}
        budget = context_manager.output_budget(len(state.get("tool_calls", []))) if context_manager else 4000
        execution_id = None
        stopped_after_result = False
        def emit_tool_result(activity, result):
            write(("tool_result", {**activity, "outcome": tool_outcome(result),
                **({"execution_id": str(execution_id)} if execution_id else {})}))
            if stopped_after_result:
                raise AgentCancelled()

        def record_result(call, result, image=None):
            nonlocal stopped_after_result
            message = _tool_message(call, result)
            if image is not None:
                message["_image_input"] = image.context_part()
            if context_manager:
                try:
                    message = context_manager.finish_tool(execution_id, message, budget)
                except AgentCancelled:
                    # finish_tool already saved the receipt. Deliver the late event
                    # for this answer, but never run another model step after stop.
                    stopped_after_result = True
            messages.append(message)
            return json.loads(message["content"])

        def invoke_tool(invoke):
            try:
                return invoke()
            except HTTPException as error:
                from .tool_errors import public_error
                return {"error": public_error(error.detail), "status_code": error.status_code,
                        "error_code": "tool_access" if error.status_code in (401, 403, 404) else "tool_operation"}

        with factory() as db:
            checked = access.revalidate(db)
            for call in state.get("tool_calls", []):
                check_active()
                checked = access.revalidate(db)
                execution_id = context_manager.begin_tool(call) if context_manager else None
                if call.argument_error:
                    result = {"error": call.argument_error, "error_code": "tool_arguments"}
                    record_result(call, result)
                    tool_results.append({"call_id": call.id, "name": call.name, "status": "error", **result})
                    emit_tool_result({"call_id": f"tool-{state['steps']}-{call.id}",
                        "name": call.name, "label": "修正工具参数", "kind": "tool", "status": "error",
                        "summary": call.argument_error}, result)
                    continue
                if call.name in ("web_search", "web_fetch") and search:
                    label = "搜索网页" if call.name == "web_search" else "阅读网页"
                    activity = {"call_id": f"tool-{state['steps']}-{call.id}", "name": call.name,
                        "label": label, "kind": "web"}
                    write(("tool_started", {**activity, "status": "running"}))
                    result = invoke_tool(lambda: search.execute(call.name, call.arguments, activity["call_id"], check_active))
                    status = "error" if result.get("error") else "completed"
                    record_result(call, result)
                    tool_results.append({**activity, "status": status, "result_count": result.get("result_count", 0)})
                    sources = result.get("results", []) if call.name == "web_search" else (
                        [result] if result.get("source_id") else [])
                    for item in sources:
                        previous = web_sources.get(item["source_id"], {})
                        web_sources[item["source_id"]] = {key: item[key] for key in
                            ("source_id", "type", "title", "url", "site_name", "fetched_at")}
                        web_sources[item["source_id"]]["call_ids"] = list(dict.fromkeys(
                            [*previous.get("call_ids", []), activity["call_id"]]))
                    write(("web_sources", {"sources": list(web_sources.values())}))
                    emit_tool_result({**activity, "status": status,
                        "result_count": result.get("result_count", 0),
                        "summary": result.get("error") or (f"找到 {result.get('result_count', 0)} 个来源"
                            if call.name == "web_search" else result.get("title") or "未能读取正文")}, result)
                    check_active()
                    continue
                label = ("发现知识库" if call.name == "discover_knowledge_bases" else
                         "更新任务计划" if call.name == "update_plan" else
                         "读取工具结果" if call.name == "read_tool_result" else
                         "回查早期对话" if call.name == "read_conversation_history" else
                         "知识库检索" if call.name == "search_knowledge_base"
                         else extensions.label(call.name, call.arguments) if extensions else "工具")
                kind = ("knowledge" if call.name in ("discover_knowledge_bases", "search_knowledge_base", *KNOWLEDGE_TOOL_LABELS) else
                        "skill" if call.name in ("load_skill", "read_skill_resource", "read_skill_file")
                         else "tool" if call.name in FILE_TOOL_NAMES or call.name in (MCP_CONNECTION_TOOL, PLUGIN_PREVIEW_TOOL) else "mcp")
                activity = {"call_id": f"tool-{state['steps']}-{call.id}", "name": call.name, "label": label,
                    "kind": kind}
                if call.name == "discover_knowledge_bases":
                    write(("tool_started", {**activity, "status": "running"}))
                    requested_query = call.arguments.get("query", "")
                    library_offset = call.arguments.get("library_offset", 0)
                    document_offset = call.arguments.get("document_offset", 0)
                    limit = call.arguments.get("limit", 30)
                    if (not isinstance(requested_query, str) or len(requested_query) > 120
                            or set(call.arguments) - {"query", "library_offset", "document_offset", "limit"}
                            or type(library_offset) is not int or library_offset < 0
                            or type(document_offset) is not int or document_offset < 0
                            or type(limit) is not int or not 1 <= limit <= 30):
                        result = {"error": "query 必须是不超过 120 个字符的文本", "error_code": "knowledge_arguments"}
                    else:
                        pattern = "%" + requested_query.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
                        checked = access.revalidate(db)
                        filters = [
                            checked.visible_libraries(),
                            KnowledgeBase.status != KnowledgeBaseStatus.ARCHIVED,
                        ]
                        if requested_query.strip():
                            filters.append(or_(
                                KnowledgeBase.name.ilike(pattern, escape="\\"),
                                KnowledgeBase.description.ilike(pattern, escape="\\"),
                            ))
                        rows = db.scalars(select(KnowledgeBase).where(*filters)
                            .order_by(KnowledgeBase.name, KnowledgeBase.id).offset(library_offset).limit(limit + 1)).all()
                        results = [{"id": str(row.id), "name": row.name} for row in rows[:limit]]
                        document_filters = [
                                checked.visible_libraries(),
                                KnowledgeBase.status != KnowledgeBaseStatus.ARCHIVED,
                                Document.status == DocumentStatus.READY,
                                Document.is_active.is_(True),
                            ]
                        if requested_query.strip():
                            document_filters.append(or_(Document.filename.ilike(pattern, escape="\\"),
                                KnowledgeBase.name.ilike(pattern, escape="\\")))
                        documents = db.execute(select(Document, KnowledgeBase)
                            .join(KnowledgeBase, Document.knowledge_base_id == KnowledgeBase.id)
                            .where(*document_filters)
                            .order_by(Document.updated_at.desc(), Document.id).offset(document_offset).limit(limit + 1)).all()
                        result = {"knowledge_bases": results, "documents": [{
                            "id": str(document.id), "filename": document.filename,
                            "knowledge_base_id": str(document.knowledge_base_id),
                            "knowledge_base_name": library.name,
                        } for document, library in documents[:limit]],
                            "library_offset": library_offset, "document_offset": document_offset,
                            "next_library_offset": library_offset + limit if len(rows) > limit else None,
                            "next_document_offset": document_offset + limit if len(documents) > limit else None}
                        if requested_query.strip() and not results and not documents:
                            result["search_hint"] = (
                                "No metadata matched this literal substring. This does not mean no sources are available. "
                                "Retry with one shorter name fragment, or query='' to list authorized knowledge bases."
                            )
                    record_result(call, result)
                    tool_results.append({
                        "call_id": call.id, "name": call.name, "kind": "knowledge",
                        "label": label, "status": "error" if result.get("error") else "completed",
                        "result_count": len(result.get("knowledge_bases", [])) + len(result.get("documents", [])),
                        **({"error": result["error"]} if result.get("error") else {}),
                    })
                    emit_tool_result({**activity, "status": tool_results[-1]["status"],
                        "result_count": tool_results[-1]["result_count"],
                        "summary": result.get("error") or f"找到 {tool_results[-1]['result_count']} 项资料"}, result)
                    check_active()
                    continue
                if call.name != "search_knowledge_base":
                    write(("tool_started", {**activity, "status": "running"}))
                    with retry_activity(check_active, write, activity, finish=False):
                        from .tools import update_plan
                        executable = invoke_tool(lambda: (
                            update_plan(call.arguments) if call.name == "update_plan" else
                            context_manager.read_result(call.arguments)
                            if context_manager and call.name == "read_tool_result" else
                            context_manager.read_original(call.arguments)
                            if context_manager and call.name == "read_conversation_history" else
                            extensions.execute(call.name, call.arguments, check_active=check_active,
                                call_id=activity["call_id"], agent_tool_execution_id=execution_id,
                                on_progress=lambda progress: write(("tool_started",
                                    {**activity, "status": "running", **progress})))
                            if extensions else {"error": "该工具不可用", "error_code": "tool_unavailable"}
                        ))
                    image_result = executable.image if hasattr(executable, "image") else None
                    result = executable.result if image_result is not None else executable
                    if image_result is not None and not context_manager:
                        protocol = getattr(getattr(provider, "config", None), "api_protocol", "chat_completions")
                        if protocol in ("anthropic", "gemini"):
                            tool_message = _tool_message(call, result)
                            tool_message["_image_input"] = image_result.context_part()
                            messages.append(tool_message)
                        else:
                            messages.append(_tool_message(call, result))
                            image_inputs.append(image_result)
                    else:
                        visible = record_result(call, result, image_result)
                        if call.name == "read_tool_result" and visible.get("evidence"):
                            citations.update({item["chunk_id"]: item for item in visible["evidence"]})
                            if extensions:
                                extensions.verified_citations = list(citations.values())
                            write(("sources", {"citations": list(citations.values()), "traces": traces}))
                    candidates = result.get("files", []) or (result.get("generated_files", [])
                        if call.name == "run_command" else [result]
                        if call.name in ("write_file", "apply_patch", "read_file", "get_workspace_file_link") else [])
                    from app.files.links import file_reference
                    output_files = [file_reference(file)
                        for file in candidates if isinstance(file, dict) and file.get("id") and file.get("path")]
                    saved_file_summary = (f"已生成 {len(output_files)} 个文件"
                        if output_files and call.name in ("write_file", "apply_patch", "run_command") else None)
                    saved_document = result if result.get("save_id") and result.get("document_id") else None
                    image_task = result if result.get("task_id") and "files" in result else None
                    tool_results.append({
                        "call_id": call.id, "name": call.name,
                        "label": label,
                        "kind": kind,
                        "status": "uncertain" if result.get("uncertain") else "cancelled" if result.get("status") == "cancelled"
                        else "error" if result.get("error") or result.get("isError") else "completed",
                        **({"error": result["error"]} if result.get("error") else {}),
                        **({"skill_id": result["id"], "skill_name": result["name"], "skill_version": result["version"]}
                           if call.name in ("load_skill", "read_skill_resource") and result.get("id") else {}),
                        **({"extension": result["_extension"]} if result.get("_extension") else {}),
                    })
                    emit_tool_result({**activity, "status": tool_results[-1]["status"],
                        "summary": tool_failure_summary(call.name, result) if tool_results[-1]["status"] in ("error", "uncertain", "cancelled")
                        else f"已读取图片「{result['filename']}」" if call.name == "read_image" and result.get("filename")
                        else result.get("summary", "操作已完成") if call.name in KNOWLEDGE_TOOL_LABELS
                         else result["summary"] if (call.name == MCP_CONNECTION_TOOL and result.get("mcp_connection_proposal")
                             or call.name == PLUGIN_PREVIEW_TOOL and result.get("plugin_install_preview_id"))
                        else result.get("summary", "预览状态已更新") if result.get("preview") else result["summary"] if saved_document or image_task else saved_file_summary if saved_file_summary
                        else result.get("summary", "计划已更新") if call.name == "update_plan"
                        else "已读取保存的工具结果" if call.name == "read_tool_result"
                        else f"已回查 {result['result_count']} 条消息" if call.name == "read_conversation_history"
                        else f"已读取「{result['name']}」的补充资料" if call.name == "read_skill_resource" and result.get("name")
                        else f"已读取「{result['name']}」的方法" if kind == "skill" and result.get("name")
                        else "已读取内容" if kind == "skill" else "操作已完成",
                        **({"files": output_files} if output_files else {}),
                        **({"deliverables": output_files} if output_files and call.name in (
                            "write_file", "apply_patch", "run_command") else {}),
                        **({"saved_document": saved_document} if saved_document else {}),
                        **({"image_task": image_task} if image_task else {}),
                        **({"cloud_computer": result["cloud_computer"]} if result.get("cloud_computer") else {}),
                        **({"computer_id": result["computer_id"]} if result.get("computer_id") else {}),
                        **({"command_id": result["command_id"]} if result.get("command_id") else {}),
                        **({"preview": result["preview"]} if result.get("preview") else {}),
                        **({"knowledge_base": result["knowledge_base"]} if call.name in KNOWLEDGE_TOOL_LABELS and result.get("knowledge_base") else {}),
                         **({"mcp_connection_proposal": True}
                            if call.name == MCP_CONNECTION_TOOL and result.get("mcp_connection_proposal") else {}),
                         **({"plugin_install_preview_id": result["plugin_install_preview_id"]}
                            if call.name == PLUGIN_PREVIEW_TOOL and result.get("plugin_install_preview_id") else {}),
                        **({"skill_id": result["id"], "skill_name": result["name"], "skill_version": result["version"]}
                           if call.name in ("load_skill", "read_skill_resource") and result.get("id") else {})}, result)
                    check_active()
                    continue
                requested = call.arguments.get("knowledge_base_ids")
                search_ids = []
                invalid_ids = False
                if isinstance(requested, list):
                    for item in requested:
                        try:
                            parsed = UUID(str(item))
                        except (TypeError, ValueError):
                            invalid_ids = True
                            continue
                        search_ids.append(parsed)
                search_ids = list(dict.fromkeys(search_ids))
                search_query = call.arguments.get("query")
                requested_documents = call.arguments.get("document_ids")
                document_filter = None
                document_libraries = {}
                top_k = call.arguments.get("top_k", 20)
                error = None
                error_code = "knowledge_arguments"
                if not search_ids or invalid_ids or len(search_ids) > 8:
                    error = "knowledge_base_ids 必须包含 1 至 8 个有效知识库 ID"
                elif not isinstance(search_query, str) or not search_query.strip():
                    error = "query 必须是非空字符串"
                elif type(top_k) is not int or not 1 <= top_k <= 30:
                    error = "top_k 必须是 1 至 30 的整数"
                if error is None:
                    try:
                        checked = access.revalidate(db)
                        for identifier in search_ids:
                            library = checked.library(db, identifier)
                            if library.status == KnowledgeBaseStatus.ARCHIVED:
                                raise HTTPException(404, "知识库不存在或无权访问")
                    except HTTPException:
                        error = "所选知识库当前不可用或无权访问"
                        error_code = "knowledge_access"
                if requested_documents is not None and error is None:
                    parsed_documents = []
                    if not isinstance(requested_documents, list) or not 1 <= len(requested_documents) <= 8:
                        error = "document_ids 必须包含 1 至 8 个文档 ID"
                    else:
                        for item in requested_documents:
                            try:
                                identifier = UUID(str(item))
                            except (TypeError, ValueError):
                                error = "document_ids 中包含无效的文档 ID"
                                break
                            document = db.get(Document, identifier, populate_existing=True)
                            if document is None:
                                versions = db.scalars(select(Document).where(
                                    Document.version_group_id == identifier,
                                    Document.knowledge_base_id.in_(search_ids),
                                    Document.status == DocumentStatus.READY, Document.is_active.is_(True),
                                ).execution_options(populate_existing=True).limit(2)).all()
                                document = versions[0] if len(versions) == 1 else None
                            if (document is None or document.status != DocumentStatus.READY or not document.is_active
                                    or document.knowledge_base_id not in search_ids):
                                error = "所选文档当前不可用或不属于所选知识库"
                                error_code = "knowledge_access"
                                break
                            try:
                                checked = access.revalidate(db)
                                checked.library(db, document.knowledge_base_id)
                            except HTTPException:
                                error = "所选文档当前不可用或无权访问"
                                error_code = "knowledge_access"
                                break
                            parsed_documents.append(document.id)
                            document_libraries[document.id] = document.knowledge_base_id
                        if error is None:
                            document_filter = list(dict.fromkeys(parsed_documents))
                if error:
                    result = {"error": error, "error_code": error_code}
                    record_result(call, result)
                    tool_results.append({
                        "call_id": call.id, "name": call.name, "kind": "knowledge",
                        "label": "知识库检索", "status": "error", **result,
                    })
                    emit_tool_result({**activity, "status": "error", "summary": error}, result)
                    continue
                write(("tool_started", {**activity, "status": "running"}))
                found: list[tuple[float, dict[str, Any]]] = []
                retrieval_errors = []
                for knowledge_base_id in search_ids:
                    check_active()
                    try:
                        checked = access.revalidate(db)
                        library = checked.library(db, knowledge_base_id)
                    except HTTPException:
                        continue
                    if library.status == KnowledgeBaseStatus.ARCHIVED:
                        continue
                    filters = {}
                    if document_filter is not None:
                        identifiers = [identifier for identifier in document_filter
                            if document_libraries[identifier] == knowledge_base_id]
                        if not identifiers:
                            continue
                        filters["document_ids"] = identifiers
                    retrieval = invoke_tool(lambda: retrieve(
                        knowledge_base_id, search_query, db, checked, result_limit=top_k,
                        **filters,
                    ))
                    if isinstance(retrieval, dict) and retrieval.get("error"):
                        retrieval_errors.append({"knowledge_base_id": str(knowledge_base_id), **retrieval})
                        continue
                    check_active()
                    traces.append({
                        "id": str(retrieval.trace.id),
                        "knowledge_base_id": str(knowledge_base_id),
                        "knowledge_base_name": library.name if library else "",
                    })
                    rankings = {
                        str(row.chunk_id): row for row in retrieval.trace.results
                    }
                    for result in retrieval.results:
                        ranking = rankings[str(result.chunk.id)]
                        found.append((result.score, {
                            "chunk_id": str(result.chunk.id),
                            "document_id": str(result.chunk.document_id),
                            "original_hash": getattr(result.chunk, "original_hash", None),
                            "version_id": str(result.chunk.document_id),
                            "filename": result.filename,
                            "content_origin": getattr(result.chunk, "content_origin", "uploaded"),
                            "text": result.chunk.text,
                            "char_start": result.chunk.char_start,
                            "char_end": result.chunk.char_end,
                            "heading_path": result.chunk.heading_path,
                            "page_number": result.chunk.page_number,
                            "source_locations": [item.model_dump() for item in result.chunk.source_locations],
                            "version_group_id": str(result.chunk.version_group_id) if result.chunk.version_group_id else None,
                            "version_number": result.chunk.version_number,
                            "knowledge_base_id": str(knowledge_base_id),
                            "knowledge_base_name": library.name if library else "",
                            "score": result.score,
                            "lexical_rank": ranking.lexical_rank,
                            "vector_distance": ranking.vector_distance,
                        }))
                found.sort(key=lambda item: item[0], reverse=True)
                all_evidence = [item for _, item in found][:top_k]
                result = {
                    "query": search_query,
                    "knowledge_base_ids": [str(identifier) for identifier in search_ids],
                    "evidence": all_evidence,
                    "result_count": len(all_evidence),
                    "notice": "保留原排序的 top_k 候选，按模型预算分页展示，未改写原文位置",
                    **({"errors": retrieval_errors} if retrieval_errors else {}),
                    **({"error": retrieval_errors[0]["error"]} if retrieval_errors and not all_evidence else {}),
                }
                if retrieval_errors and not all_evidence:
                    result["error"] = retrieval_errors[0]["error"]
                    result.update({key: retrieval_errors[0][key] for key in ("error_code", "status_code")
                                   if key in retrieval_errors[0]})
                if context_manager:
                    visible = record_result(call, result)
                else:
                    from .tools import evidence_page
                    visible = evidence_page(result, "", budget)
                    record_result(call, visible)
                selected = visible.get("evidence", [])
                citations.update({item["chunk_id"]: item for item in selected})
                if extensions:
                    extensions.verified_citations = list(citations.values())
                tool_results.append({
                    "call_id": call.id, "name": call.name, "kind": "knowledge",
                    "label": "知识库检索", "status": "error" if result.get("error") else "completed",
                    "query": search_query,
                    "result_count": len(selected),
                })
                emit_tool_result({**activity, "status": tool_results[-1]["status"],
                    "result_count": len(selected), "summary": result.get("error") or f"找到 {len(selected)} 条相关内容"}, result)
                write(("sources", {"citations": list(citations.values()), "traces": traces}))
        if image_inputs:
            messages.append(model_image_message(image_inputs))
        next_messages = (context_manager.messages
            if context_manager else state["messages"] + messages)
        return {
            "messages": next_messages,
            "tool_messages": messages,
            "citations": list(citations.values()),
            "web_sources": list(web_sources.values()),
            "traces": traces,
            "tool_results": tool_results,
        }

    def route(state: AgentState) -> str:
        return "execute" if state.get("tool_calls") else END

    graph.add_node("plan", plan)
    graph.add_node("execute", execute)
    graph.set_entry_point("plan")
    graph.add_conditional_edges("plan", route, {"execute": "execute", END: END})
    graph.add_edge("execute", END)
    compiled = graph.compile()
    result: AgentState = {"messages": initial, "steps": 0}
    # Execute one graph round at a time so framework recursion limits do not
    # silently become a product limit on how many searches the model can make.
    while True:
        check_active()
        yield "agent_step", {"step": result["steps"] + 1, "status": "planning"}
        for mode, update in compiled.stream(result, stream_mode=["updates", "custom"]):
            if mode == "custom":
                if update[0] == "sources":
                    check_active()
                yield update
                continue
            check_active()
            for node, changes in update.items():
                result.update(changes)
                if node == "plan":
                    for call in result.get("tool_calls", []):
                        yield "tool_call", {
                            "call_id": f"tool-{result['steps']}-{call.id}", "name": call.name, "status": "waiting",
                             "kind": "web" if call.name in ("web_search", "web_fetch") else "knowledge" if call.name in ("discover_knowledge_bases", "search_knowledge_base", *KNOWLEDGE_TOOL_LABELS) else "skill" if call.name in ("load_skill", "read_skill_resource", "read_skill_file") else "tool" if call.name in FILE_TOOL_NAMES or call.name in (MCP_CONNECTION_TOOL, PLUGIN_PREVIEW_TOOL) else "mcp",
                            "label": "搜索网页" if call.name == "web_search" else "阅读网页" if call.name == "web_fetch" else "发现知识库" if call.name == "discover_knowledge_bases" else "回查早期对话" if call.name == "read_conversation_history" else "知识库检索" if call.name == "search_knowledge_base" else extensions.label(call.name, call.arguments) if extensions else call.name,
                        }
        if not result.get("tool_calls") and not result.get("steering_pending"):
            break
    check_active()
    yield "complete", AgentRun(
        citations=result.get("citations", []),
        traces=result.get("traces", []),
        tool_calls=[
            {"id": call.id, "name": call.name, "arguments": call.arguments}
            for call in result.get("all_tool_calls", [])
        ],
        tool_results=result.get("tool_results", []),
        steps=result.get("steps", 0),
        answer=result.get("answer"),
        usage_events=result.get("usage_events", []),
        protocol_messages=[item for item in result["messages"] if item.get("role") != "system"],
        web_sources=result.get("web_sources", []),
    )


def run_retrieval_agent(**kwargs) -> AgentRun:
    for name, data in stream_retrieval_agent(**kwargs):
        if name == "complete":
            return data
    raise LLMProviderError("Agent 未完成回答")
