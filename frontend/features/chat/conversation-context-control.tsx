"use client";

import { useEffect, useRef, useState } from "react";
import { Circle, CircleAlert, Loader2, Minimize2, RefreshCw } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { Tooltip } from "../../components/ui/tooltip";

export type ConversationContextState = {
  estimatedInputTokens: number | null;
  capacity: number | null;
  outputReserve: number | null;
  eligible: boolean;
  status: "idle" | "running" | "completed" | "failed";
  error?: string;
  windowId?: string | null;
  contextRevision?: number;
};

const formatK = (value: number) => `${(value / 1000).toLocaleString("zh-CN", {
  maximumFractionDigits: value < 1000 ? 3 : 1,
})}k`;

export function ConversationContextControl({ state, disabled, onCompact, loading = false, onRetry,
  modelSelected = true, loadError = "", compactRequest = 0 }: {
  compactRequest?: number;
  state: ConversationContextState;
  disabled: boolean;
  onCompact: () => void;
  loading?: boolean;
  onRetry?: () => void;
  modelSelected?: boolean;
  loadError?: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const compactButton = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const ready = !loading && modelSelected && !loadError && state.capacity !== null && state.outputReserve !== null;
  const percent = ready && state.capacity! > 0 && state.estimatedInputTokens !== null
    ? Math.min(100, Math.ceil(state.estimatedInputTokens / state.capacity! * 100)) : null;
  useEffect(() => {
    if (compactRequest) { setOpen(true); setConfirm(true); }
  }, [compactRequest]);
  const busy = state.status === "running";
  const over = percent !== null && percent >= 90;
  const close = () => { setOpen(false); setConfirm(false); };
  const hint = busy ? "正在压缩上下文" : loading ? "正在读取上下文状态" : loadError ? "上下文状态读取失败"
      : state.status === "failed" ? "上下文压缩失败"
      : !modelSelected ? "请先选择模型" : !ready ? "上下文用量暂不可用"
      : percent === null ? "上下文" : `上下文已用 ${percent}% · 剩余 ${100 - percent}%`;
  return <>
    <Tooltip content={hint}>
      <button ref={trigger} type="button" className={`context-trigger ${over ? "context-near-limit" : ""}`}
        aria-label="上下文" aria-description={hint} aria-haspopup="dialog" aria-expanded={open} onClick={() => { setOpen(value => !value); setConfirm(false); }}>
        {busy || loading ? <Loader2 size={17} className="spin" aria-hidden="true" />
          : loadError || state.status === "failed" ? <CircleAlert size={16} aria-hidden="true" />
          : percent === null ? <Circle size={16} aria-hidden="true" />
          : <span aria-hidden="true" className="context-ring" style={{ backgroundImage:
            `conic-gradient(currentColor ${percent}%, color-mix(in srgb, currentColor 30%, transparent) 0)` }} />}
      </button>
    </Tooltip>
    {open && <Dialog title="上下文" anchor={trigger.current} anchorWidth={confirm ? 288 : 244}
      anchorMotion="menu" initialFocusSelector=".context-panel" onClose={close}>
      <div className="context-panel" tabIndex={-1}>
        {loading ? <p className="context-status" role="status">正在读取上下文状态…</p>
        : loadError ? <p className="context-status context-warning" role="alert"><CircleAlert size={15} />{loadError}</p>
        : !modelSelected ? <p className="context-status">请先选择模型，再查看上下文状态。</p>
        : ready ? <>
          {percent === null ? <p className="context-status">发送消息后查看用量</p> :
            <p className="context-budget"><span>上下文已用 {percent}%</span>
              <small>{formatK(state.estimatedInputTokens!)} / {formatK(state.capacity!)}</small></p>}
        </> : <p className="context-status context-warning"><CircleAlert size={15} />暂时无法查看用量，请稍后重试。</p>}
        {state.status === "failed" && <p className="context-status context-warning" role="alert"><CircleAlert size={14} />{state.error || "整理失败，原始上下文已保留"}</p>}
        {(loadError || state.status === "failed") && onRetry && <button type="button" className="text-button" onClick={onRetry}><RefreshCw size={14} />重新加载</button>}
          {busy ? <p className="context-status" role="status">正在压缩上下文…</p> :
          confirm ? <div className="context-confirm">
            <p>压缩较早的对话以腾出空间，完整记录仍保留。此次操作按当前模型用量计费。</p>
            <div><button type="button" className="text-button" autoFocus onClick={() => {
              setConfirm(false);
              requestAnimationFrame(() => compactButton.current?.focus());
            }}>取消</button>
              <button type="button" className="primary" disabled={disabled || !state.eligible || !ready}
                onClick={() => { setConfirm(false); setOpen(false); onCompact(); }}>确认压缩</button></div>
          </div> : ready && state.eligible && <button ref={compactButton} type="button" className="context-compact" disabled={disabled}
            onClick={() => setConfirm(true)}>
            <Minimize2 size={14} />压缩上下文
          </button>}
          {ready && !state.eligible && !busy && <p className="context-status">暂时无需压缩</p>}
      </div>
    </Dialog>}
  </>;
}
