"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAuth } from "../auth/session";
import { acceptsSuggestion, stageWork, type Suggestion, type WorkMention } from "./work-reference";
import { useWorkspaceWork } from "./work-surface";

function channel(account: string, kind: string, id: string) {
  return new BroadcastChannel(`workbench:${account}:${kind}:${id}`);
}

export function useDraftAssist(account: string, kind: string, snapshot: string, suggest: (text?: string) => void,
  change?: (text: string) => void) {
  const [id] = useState(() => crypto.randomUUID?.());
  const version = useRef(1);
  const previous = useRef(snapshot);
  const appliedChange = useRef("");
  const [error, setError] = useState("");
  const surface = useWorkspaceWork();
  useLayoutEffect(() => {
    if (previous.current !== snapshot) {
      previous.current = snapshot;
      ++version.current;
    }
    const target = { kind, draft_id: id, version: version.current };
    suggest(undefined);
    if (!id || !window.BroadcastChannel) return;
    const port = channel(account, kind, id);
    const changePort = new BroadcastChannel(`workbench-draft-change:${account}:${kind}:${id}`);
    const seen = new Set<string>();
    port.onmessage = ({ data }) => {
      if (!acceptsSuggestion(target, data) || version.current !== target.version) return;
      if (!seen.has(data.text)) {
        seen.add(data.text);
        suggest(data.text);
      }
      port.postMessage({ received: data.key });
    };
    changePort.onmessage = ({ data }) => {
      if (data?.kind !== kind || data.draft_id !== id || data.version !== target.version ||
          typeof data.text !== "string" || !data.text.trim()) return;
      const key = `${data.version}:${data.text}`;
      if (appliedChange.current === key) return;
      appliedChange.current = key;
      change?.(data.text);
      suggest(undefined);
    };
    return () => { port.close(); changePort.close(); };
  }, [account, id, kind, snapshot, suggest, change]);
  function assist(mention: WorkMention, text: string, inline = true) {
    setError("");
    if (!("work_id" in mention.reference)) {
      if (!id || !window.BroadcastChannel) return setError("请使用支持跨页协作的浏览器，通过 HTTPS 打开工作台。");
      mention = { ...mention, reference: { ...mention.reference, draft_id: id, version: version.current } };
    }
    if (inline && surface) return surface.mention(mention, text);
    try {
      const url = stageWork(account, mention, text);
      const tab = window.open(url, "_blank");
      if (!tab) setError("浏览器阻止了打开对话，请允许新标签页后重试。");
      else tab.opener = null;
    } catch { setError("无法暂存协作内容，请检查浏览器存储后重试。"); }
  }
  return { assist, error, id };
}

export function DraftSuggestion({ value, label }: { value: Suggestion; label: string }) {
  const { session } = useAuth();
  const [status, setStatus] = useState("");
  const cleanup = useRef<() => void>(() => {});
  useEffect(() => () => cleanup.current(), []);
  function send() {
    if (!crypto.randomUUID || !window.BroadcastChannel) return setStatus("当前浏览器无法送回，请复制建议。");
    cleanup.current();
    const key = crypto.randomUUID();
    const port = channel(session.user.id, value.kind, value.draft_id);
    const timer = setTimeout(() => { port.close(); setStatus("原草稿已关闭或发生变化，可复制建议。"); }, 3000);
    cleanup.current = () => { clearTimeout(timer); port.close(); };
    port.onmessage = ({ data }) => {
      if (data?.received !== key) return;
      cleanup.current();
      setStatus(`已送回${label}，请在原页面确认采用。`);
    };
    setStatus("正在送回…");
    port.postMessage({ ...value, key });
  }
  return <div className="audio-answer"><button onClick={send}>带回{label}</button><small role="status">{status}</small></div>;
}
