// 只处理新请求的阶段文案；重连回放沿用独立的简短提示。
export function generationPhase(name: string, data: unknown): string | undefined {
  switch (name) {
    case "model_resuming": return "处理中";
    case "phase": {
      const { phase } = data as { phase: string };
      return phase === "planning" ? "处理中" : phase === "retrieving" ? "正在检索资料…" : "正在生成回答…";
    }
    case "agent_step": return (data as { status?: string }).status === "decided" ? "Agent 正在整理检索结果…" : "处理中";
    case "tool_started": return `正在执行${(data as { label?: string }).label ?? "工具"}…`;
    case "tool_result": return "正在分析工具结果…";
    case "thinking_delta": return "正在思考…";
    case "thinking_status":
    case "delta": return "正在生成回答…";
  }
}
