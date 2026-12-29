"""将文件、知识库与扩展工具的结果分别装配为执行记录和前端活动事件。"""
from app.integrations.mcp_connection_tool import NAME as MCP_CONNECTION_TOOL
from app.integrations.plugins.authoring import NAME as PLUGIN_PREVIEW_TOOL
from ..knowledge.tools import LABELS as KNOWLEDGE_TOOL_LABELS
from .tool_feedback import tool_failure_summary


def build_tool_result(call, result, *, label, kind, activity):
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
    record = {
        "call_id": call.id, "name": call.name,
        "label": label,
        "kind": kind,
        "status": "uncertain" if result.get("uncertain") else "cancelled" if result.get("status") == "cancelled"
        else "error" if result.get("error") or result.get("isError") else "completed",
        **({"error": result["error"]} if result.get("error") else {}),
        **({"skill_id": result["id"], "skill_name": result["name"], "skill_version": result["version"]}
           if call.name in ("load_skill", "read_skill_resource") and result.get("id") else {}),
        **({"extension": result["_extension"]} if result.get("_extension") else {}),
    }
    event = {**activity, "status": record["status"],
        "summary": tool_failure_summary(call.name, result) if record["status"] in ("error", "uncertain", "cancelled")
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
           if call.name in ("load_skill", "read_skill_resource") and result.get("id") else {})}
    if call.name in ("edit_audio_segment", "save_audio_script") and record["status"] == "completed" and result.get("work_change"):
        record["work_change"] = event["work_change"] = result["work_change"]
    if (call.name in ("submit_audio", "control_audio", "inspect_audio") and result.get("work_id")
            and result.get("task_id") and record["status"] == "completed"):
        record["audio_task"] = event["audio_task"] = {
            "work_id": result["work_id"], "task_id": result["task_id"]}
    return record, event
