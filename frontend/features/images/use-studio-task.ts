import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, request } from "../../lib/http/api";
import type { ImageTaskResult } from "./image-task-result";

const post = (body: string) => ({ method: "POST", body, headers: { "Content-Type": "application/json" } });
export const message = (error: unknown) => error instanceof Error ? error.message : "操作未完成，请重试";

export function useStudioTask(account: string, specification: string, prompt: string) {
  const storage = `image-studio:${account}`;
  const [task, setTask] = useState<ImageTaskResult | null>(null);
  const [pending, setPending] = useState("");
  const [busy, setBusy] = useState("正在查询任务…");
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  const [quote, setQuote] = useState<{ specification: string; credits?: string; error?: string }>();
  const retryKey = useRef("");
  const submitting = useRef(false);
  const blocked = busy || !!pending || !!task && (!task.terminal || ["save_failed", "uncertain"].includes(task.status));

  const recover = useCallback(async (key: string) => {
    setBusy("正在查询任务…");
    setError("");
    try {
      setTask(await request<ImageTaskResult>(`/image-tasks/by-request/${key}`));
      retryKey.current = "";
      setPending("");
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        // 响应丢失后沿用原编号，防止一次创作被重复扣费。
        retryKey.current = key;
        setPending("");
        setError("尚未查到原任务。请再次查询，或重新确认费用后提交。");
      } else setError(message(cause));
    } finally { setBusy(""); }
  }, []);

  useEffect(() => {
    const key = sessionStorage.getItem(storage);
    if (key) { setPending(key); void recover(key); }
    else setBusy("");
  }, [storage, recover]);

  useEffect(() => {
    setQuote(undefined);
    if (!specification || blocked) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const price = await request<{ total_credits: string }>("/image-studio/quote", post(specification));
        if (active) setQuote({ specification, credits: price.total_credits });
      } catch (cause) {
        if (active) setQuote({ specification, error: message(cause) });
      }
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [specification, blocked, revision]);

  const current = quote?.specification === specification ? quote : undefined;
  async function submit() {
    if (submitting.current || blocked || !prompt.trim() || !current?.credits) return;
    submitting.current = true;
    setBusy("正在提交…");
    setError("");
    setQuote(undefined);
    const key = retryKey.current || crypto.randomUUID();
    try {
      sessionStorage.setItem(storage, key);
      setPending(key);
      const body = { ...JSON.parse(specification), prompt: prompt.trim(), confirmed_credits: current.credits, idempotency_key: key };
      setTask(await request<ImageTaskResult>("/image-studio/tasks", post(JSON.stringify(body))));
      retryKey.current = "";
      setPending("");
    } catch (cause) {
      if (cause instanceof ApiError && [400, 401, 402, 403, 409, 422].includes(cause.status)) {
        if (!retryKey.current) sessionStorage.removeItem(storage);
        setPending("");
      }
      setError(message(cause));
    } finally {
      submitting.current = false;
      setBusy("");
      refresh(value => value + 1);
    }
  }
  const key = pending || retryKey.current;
  return { task, setTask, submit, busy, blocked: !!blocked, error, clearError: () => setError(""),
    quote: current, retryQuote: () => refresh(value => value + 1),
    recover: key && !busy ? () => recover(key) : undefined };
}
