import type { Message, WebSource, Citation, Trace } from "./message-types";
import { appendActivity, appendText, updateThinking, type DisplayBlock, type ToolEvent } from "./conversation-display";

export function recoveryStatus(data: unknown) {
  const recovery = data as { category: string; attempt: number; max_attempts: number };
  return `${recovery.category === "busy" ? "服务繁忙，" : ""}正在重新连接… ${recovery.attempt}/${recovery.max_attempts}`;
}

export function upsert(messages: Message[], message: Message) {
  const previous = messages.find(item => item.id === message.id && item.request_id === message.request_id);
  if (previous?.display_blocks && message.display_blocks) {
    message = { ...message, display_blocks: message.display_blocks.map(block => {
      const live = previous.display_blocks?.find(item => item.id === block.id);
      return block.type === "thinking" && live?.type === "thinking" && live.text !== undefined
        ? { ...block, text: live.text } : block;
    }) };
  }
  return [...messages.filter((item) => item.id !== message.id), message].sort(
    (a, b) => a.sequence - b.sequence,
  );
}

// 只更新当前请求，迟到的工具进度不能覆盖终态。
export function applyMessageEvent(message: Message, requestId: string, name: string, data: unknown): Message {
  if (message.request_id !== requestId) return message;
  if (name === "model_resuming") {
    const discarded = new Set((data as { discard?: string[] }).discard);
    if (!discarded.size || !message.display_blocks) return message;
    const blocks = message.display_blocks.filter(block => !discarded.has(block.id));
    return { ...message, display_blocks: blocks,
      content: blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n\n") };
  }
  if (name === "thinking_delta" || name === "thinking_status") {
    return { ...message, display_blocks: updateThinking(message.display_blocks ?? [],
      data as { block_id: string; round: number; text?: string; status?: string }) };
  }
  if (name === "delta") {
    const delta = data as { text: string; block_id: string };
    const blocks = message.display_blocks ?? [];
    return {
      ...message,
      content: message.content + (blocks.some(block => block.id === delta.block_id) || !message.content ? "" : "\n\n") + delta.text,
      display_blocks: appendText(blocks, delta.block_id, delta.text),
    };
  }
  if (name === "text_complete") {
    const update = data as { block_id: string; stage: "commentary" | "intermediate" | "final"; status: string };
    return { ...message, display_blocks: message.display_blocks?.map(block => block.id === update.block_id && block.type === "text"
      ? { ...block, stage: update.stage, status: update.status } : block) };
  }
  if (name === "steered") {
    const entry = data as Extract<DisplayBlock, { type: "user" }>;
    const blocks = message.display_blocks ?? [];
    return blocks.some(block => block.id === entry.id) ? message
      : { ...message, display_blocks: [...blocks, { ...entry, type: "user" }] };
  }
  if (["tool_call", "tool_started", "tool_result", "compaction"].includes(name)) {
    const update = data as ToolEvent;
    const tools = message.tool_events ?? [];
    const existing = tools.find(tool => tool.call_id === update.call_id);
    if (existing?.work_change && update.work_change &&
        (existing.work_change.kind !== update.work_change.kind || existing.work_change.work_id !== update.work_change.work_id ||
         existing.work_change.version >= update.work_change.version)) return message;
    if (existing && !["waiting", "running"].includes(existing.status) &&
        ["waiting", "running"].includes(update.status)) return message;
    const next = { ...existing, ...update, ...(name === "compaction" ? { kind: "compaction", name: "compact_context" } : {}) };
    return { ...message, tool_events: existing
      ? tools.map(tool => tool.call_id === update.call_id ? next : tool) : [...tools, next],
      display_blocks: appendActivity(message.display_blocks ?? [], update.call_id) };
  }
  if (name === "web_sources") return { ...message, web_sources: (data as { sources: WebSource[] }).sources };
  if (name === "sources")
    return {
      ...message,
      ...(data as { citations: Citation[]; traces: Trace[] }),
    };
  return message;
}
