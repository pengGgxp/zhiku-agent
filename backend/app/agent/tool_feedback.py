"""工具失败时的用户反馈与文件工具识别。"""
from app.files.workspace import FILE_TOOL_ERRORS
from ..knowledge.tools import LABELS as KNOWLEDGE_TOOL_LABELS

FILE_TOOL_NAMES = frozenset(("list_files", "read_file", "read_image", "write_file",
                             "apply_patch", "delete_file", "run_command", "get_workspace_file_link",
                             "create_cloud_computer", "list_cloud_computers", "get_cloud_computer",
                             "end_cloud_computer", "start_preview", "stop_preview"))


def tool_failure_summary(name, result):
    if result.get("error"):
        from .tool_errors import public_error
        return public_error(result["error"])
    if name in KNOWLEDGE_TOOL_LABELS:
        return result.get("error") or "操作未完成，请重新选择知识库后重试"
    if name == "read_image" and result.get("error"):
        return result["error"]
    if name in ("start_preview", "stop_preview"):
        return result.get("preview", {}).get("summary") or result.get("error") or "预览未能启动，请检查命令和端口后重试"
    if name in ("save_to_knowledge_base", "list_writable_knowledge_bases", "get_saved_document_status"):
        return result.get("error") or "保存未完成，请确认内容和目标知识库后重试"
    if result.get("uncertain"):
        return ("执行结果尚未确认，请先查看已有输出，勿重复运行" if name in FILE_TOOL_NAMES
            else "结果尚未确认，请先到对应服务核对，勿重复操作")
    if name in FILE_TOOL_NAMES:
        return FILE_TOOL_ERRORS.get(result.get("error_code"),
            "脚本未能完成，请调整后再试" if name == "run_command" else "文件操作未完成，请重新读取后再试")
    return "操作未完成，请重新选择扩展后再试"
