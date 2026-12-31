import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, request } from "../../lib/http/api";
import type { ImageTaskResult } from "./image-task-result";
import { latestImageTask } from "./image-task-state";

export type Settings = { model_id: string; size: string; quality: string; count: number; prompt: string;
  references: { id: string; version: number; revision?: string }[] };
export type BoardTask = ImageTaskResult & { settings: Settings; model_name: string; batch: string };
type Estimate = { credits: string[]; total_credits: string };
type History = { items: BoardTask[]; next_offset: number | null };
function append(tasks: BoardTask[], rows: BoardTask[]) {
  const seen = new Set(tasks.map(task => task.task_id));
  return [...tasks, ...rows.filter(row => !seen.has(row.task_id))];
}
const post = (body: string) => ({ method: "POST", body, headers: { "Content-Type": "application/json" } });
export const message = (error: unknown) => error instanceof Error ? error.message : "操作未完成，请重试";

export function useStudioTask(account: string, items: Settings[], targetWork?: import("../workspace/work-reference").WorkTarget, taskId?: string, legacy = false) {
  const workId = targetWork?.work_id;
  const storage = `studio-batches:${account}` + (workId ? `:${workId}` : "");
  const url = "/image-studio/batches" + (workId ? `?work_id=${workId}` : "");
  const [tasks, setTasks] = useState<BoardTask[]>([]);
  const [offset, setOffset] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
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
  async function loadMore() {
    if (offset === null || loadingMore) return;
    const attempt = recovery.current;
    setLoadingMore(true);
    try {
      const page = await request<History>(`${url}${workId ? "&" : "?"}offset=${offset}`);
      if (attempt !== recovery.current) return;
      setTasks(old => append(old, page.items));
      setOffset(page.next_offset);
    } catch (cause) { setError(message(cause)); }
    finally { setLoadingMore(false); }
  }

  const recover = useCallback(async () => {
    const attempt = ++recovery.current;
    setBusy(true);
    setError("");
    try {
      const key = sessionStorage.getItem(`${storage}:pending`);
      const target = !workId && new URL(window.location.href).searchParams.get("batch");
      const rows: BoardTask[] = [];
      if (key) {
        setPending(key);
        try {
          rows.push(...await request<BoardTask[]>(`/image-studio/batches/${key}`));
          if (attempt !== recovery.current) return;
          sessionStorage.removeItem(`${storage}:pending`);
          retry.current = "";
        } catch (cause) {
          if (attempt !== recovery.current) return;
          if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
          retry.current = key;
          setError("尚未查到原任务。请再次查询，或重新确认费用后提交。");
        }
        setPending("");
      }
      if (!workId && !legacy && !key) return;
      const page = await request<History>(url);
      if (attempt !== recovery.current) return;
      let history = append(rows, page.items);
      if (target && !history.some(row => row.batch === target)) {
        try { history = [...await request<BoardTask[]>(`/image-studio/batches/${encodeURIComponent(target)}`), ...history]; }
        catch { if (attempt === recovery.current) setError("未找到这批图片，请检查链接或登录账号。"); }
      }
      if (attempt === recovery.current) {
        setOffset(page.next_offset);
        setTasks(target ? [...history.filter(t => t.batch === target), ...history.filter(t => t.batch !== target)] : history);
      }
    } catch (cause) { if (attempt === recovery.current) setError(message(cause)); }
    finally { if (attempt === recovery.current) setBusy(false); }
  }, [storage, url, workId, taskId, legacy]);
  useEffect(() => { setTasks([]); setOffset(null); setPending(""); retry.current = ""; void recover();
    return () => { ++recovery.current; };
  }, [recover]);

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
    const attempt = recovery.current;
    const key = retry.current || crypto.randomUUID();
    try {
      sessionStorage.setItem(`${storage}:pending`, key);
      setPending(key);
      const payload = { target: targetWork, idempotency_key: key, items: items.map((item, i) => ({ ...item, confirmed_credits: current.credits[i] })) };
      const rows = await request<BoardTask[]>("/image-studio/tasks", post(JSON.stringify(payload)));
      sessionStorage.removeItem(`${storage}:pending`);
      if (attempt !== recovery.current) return false;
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
  return { tasks, refresh: recover, update, submit, busy, pending, error: error || pollError, quote: current,
    loadMore: offset === null ? undefined : loadMore, loadingMore,
    recover: pending || retry.current ? recover : undefined,
    retryQuote: () => { setError(""); refresh(value => value + 1); } };
}
