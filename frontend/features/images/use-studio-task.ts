import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, request } from "../../lib/http/api";
import type { ImageTaskResult } from "./image-task-result";
import { latestImageTask } from "./image-task-state";

export type Settings = { model_id: string; size: string; quality: string; count: number; prompt: string;
  references: { id: string; version: number }[] };
export type BoardTask = ImageTaskResult & { settings: Settings; model_name: string; batch: string };
type Estimate = { credits: string[]; total_credits: string };
const post = (body: string) => ({ method: "POST", body, headers: { "Content-Type": "application/json" } });
export const message = (error: unknown) => error instanceof Error ? error.message : "操作未完成，请重试";

export function useStudioTask(account: string, items: Settings[]) {
  const storage = `studio-batches:${account}`;
  const [tasks, setTasks] = useState<BoardTask[]>([]);
  const [pending, setPending] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const [revision, refresh] = useState(0);
  const [quote, setQuote] = useState<{ body: string; value: Estimate }>();
  const submitting = useRef(false);
  const retry = useRef("");
  const recovery = useRef(0);
  const body = items.length ? JSON.stringify({ items: items.map(({ prompt, ...spec }) => spec) }) : "";
  const remember = useCallback((key: string) => {
    const keys: string[] = JSON.parse(sessionStorage.getItem(storage) || "[]");
    sessionStorage.setItem(storage, JSON.stringify([key, ...keys.filter(k => k !== key)]));
    sessionStorage.removeItem(`${storage}:pending`);
  }, [storage]);

  const recover = useCallback(async () => {
    const attempt = ++recovery.current;
    setBusy(true);
    setError("");
    try {
      const key = sessionStorage.getItem(`${storage}:pending`);
      const keys: string[] = JSON.parse(sessionStorage.getItem(storage) || "[]");
      const rows: BoardTask[] = [];
      if (key) {
        setPending(key);
        try {
          rows.push(...await request<BoardTask[]>(`/image-studio/batches/${key}`));
          if (attempt !== recovery.current) return;
          remember(key);
          retry.current = "";
        } catch (cause) {
          if (attempt !== recovery.current) return;
          if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
          retry.current = key;
          setError("尚未查到原任务。请再次查询，或重新确认费用后提交。");
        }
        setPending("");
      }
      for (const id of keys) {
        if (attempt !== recovery.current) return;
        if (id === key) continue;
        try { rows.push(...await request<BoardTask[]>(`/image-studio/batches/${id}`)); }
        catch { if (attempt === recovery.current) setError("部分历史任务未能加载，请刷新页面。"); }
      }
      if (attempt === recovery.current) setTasks(rows);
    } catch (cause) { if (attempt === recovery.current) setError(message(cause)); }
    finally { if (attempt === recovery.current) setBusy(false); }
  }, [storage, remember]);
  useEffect(() => { void recover(); }, [recover]);

  useEffect(() => {
    setQuote(undefined);
    if (!body || busy || pending) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const value = await request<Estimate>("/image-studio/quote", post(body));
        if (active) setQuote({ body, value });
      } catch (cause) { if (active) setError(message(cause)); }
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [body, busy, pending, revision]);

  const update = useCallback((result: ImageTaskResult) => {
    setTasks(old => old.map(t => t.task_id === result.task_id ?
      { ...t, ...latestImageTask<ImageTaskResult>(t, result) } : t));
  }, []);
  const active = [...new Set(tasks.filter(t => !t.terminal).map(t => t.batch))].join(",");
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!document.hidden) {
        let failed = false;
        for (const key of active.split(",")) {
          if (disposed) return;
          try {
            const results = await request<BoardTask[]>(`/image-studio/batches/${key}`);
            if (disposed) return;
            results.forEach(update);
          } catch { failed = true; }
        }
        if (!disposed) setPollError(failed ? "进度更新失败，正在重试。" : "");
      }
      if (!disposed) timer = setTimeout(poll, 3000);
    }
    timer = setTimeout(poll, 1000);
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, update]);
  const current = body === quote?.body ? quote.value : undefined;
  async function submit() {
    if (submitting.current || busy || pending || !current || items.some(t => !t.prompt.trim())) return false;
    submitting.current = true;
    setBusy(true);
    setError("");
    setQuote(undefined);
    const key = retry.current || crypto.randomUUID();
    try {
      sessionStorage.setItem(`${storage}:pending`, key);
      setPending(key);
      const payload = { idempotency_key: key, items: items.map((item, i) => ({ ...item, confirmed_credits: current.credits[i] })) };
      const rows = await request<BoardTask[]>("/image-studio/tasks", post(JSON.stringify(payload)));
      remember(key);
      setTasks(old => [...rows, ...old.filter(t => !rows.some(r => r.task_id === t.task_id))]);
      retry.current = "";
      setPending("");
      return true;
    } catch (cause) {
      if (cause instanceof ApiError && [400, 401, 402, 403, 409, 422].includes(cause.status)) {
        if (!retry.current) sessionStorage.removeItem(`${storage}:pending`);
        setPending("");
      }
      setError(message(cause));
      return false;
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return { tasks, update, submit, busy, pending, error: error || pollError, quote: current,
    recover: pending || retry.current ? recover : undefined,
    retryQuote: () => { setError(""); refresh(value => value + 1); } };
}
