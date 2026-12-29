import { useEffect, useState } from "react";
import { Check, RotateCcw, Sparkles } from "lucide-react";
import { StudioMenu } from "./studio-menu";
import { ApiError, request } from "../../lib/http/api";
import { message } from "./use-studio-task";

type Model = { id: string; name: string; prices: { chat: Record<string, unknown> } };
type Mode = "生成" | "优化";
type Pending = {
  body: { source?: string; text: string; references: number; request_id: string; model_id: string;
    action: "generate" | "optimize"; rates: Model["prices"]["chat"] };
  modelName: string;
  originalText?: string;
  accepted?: boolean;
};

export function PromptAssist({ videoSource, account, text, references, apply, preview, setPreview, busy, wait, focus }: {
  videoSource?: string; account: string; text: string; references: number; apply: (value: string) => void;
  preview?: string; setPreview: (value?: string) => void; busy: boolean; wait: (value: boolean) => void; focus: () => void;
}) {
  const studio = videoSource ? "video" : "image";
  const storage = videoSource ? `video-studio-prompt:${account}` : `studio-prompt:${account}`;
  const [confirm, setConfirm] = useState<Mode>();
  const [pending, setPending] = useState<Partial<Record<Mode, Pending>>>({});
  const recovery: Mode | undefined = pending.生成 ? "生成" : pending.优化 ? "优化" : undefined;
  const mode = recovery ?? confirm ?? (text.trim() ? "优化" : "生成");
  const previous = pending[mode];
  const visibleText = preview ?? text;
  const invalid = visibleText.length > 12000 || (mode === "优化" && !visibleText.trim());
  useEffect(() => {
    setPending(JSON.parse(sessionStorage.getItem(storage) || "{}"));
  }, [storage]);
  function remember(label: Mode, entry?: Pending) {
    const next = { ...pending, [label]: entry };
    if (next.生成 || next.优化) sessionStorage.setItem(storage, JSON.stringify(next));
    else sessionStorage.removeItem(storage);
    setPending(next);
  }
  const [models, setModels] = useState<Model[]>([]);
  const [modelId, select] = useState("");
  const [error, fail] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, reload] = useState(0);
  const [original, showOriginal] = useState(false);
  const [resultMode, setResultMode] = useState<Mode>("生成");
  const model = models.find(m => m.id === modelId);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setModels([]);
    request<{ providers: Model[]; default_model_id: string }>("/models/available").then(data => {
      if (!active) return;
      setModels(data.providers);
      select(data.providers.find(m => m.id === data.default_model_id)?.id ?? data.providers[0]?.id ?? "");
    }).catch(e => { if (active) fail(message(e)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [account, revision]);
  async function run() {
    if (busy || previous?.accepted || (!previous && invalid)) return;
    const entry = previous ?? (model && {
      modelName: model.name,
      // 撤销用的原稿只留在本地，重新生成时提交确认框里的文字。
      originalText: preview === undefined ? undefined : text,
      body: { source: videoSource, text: visibleText, references, request_id: crypto.randomUUID(), model_id: model.id,
        action: mode === "优化" ? "optimize" : "generate", rates: model.prices.chat },
    } satisfies Pending);
    if (!entry) return;
    wait(true); fail("");
    try {
      // 先保存整笔请求，再发送；超时或刷新后不能用新草稿覆盖原请求。
      if (!previous) remember(mode, entry);
      const result = await request<{ text: string }>(`/${studio}-studio/prompt`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(entry.body),
      });
      remember(mode);
      // 刷新后重试仍可撤销回原稿，但不覆盖用户在等待期间另写的内容。
      if (previous && !text && preview === undefined) apply(previous.originalText ?? previous.body.text);
      setResultMode(mode); setPreview(result.text); setConfirm(undefined); showOriginal(false);
      focus();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.detail && typeof e.detail === "object"
          && "code" in e.detail && e.detail.code === "prompt_already_accepted") {
        remember(mode, { ...entry, accepted: true });
      } else if (e instanceof ApiError && [400, 401, 402, 403, 409, 422].includes(e.status)) {
        if (!previous) remember(mode);
        if (e.status === 403 || e.status === 409) reload(n => n + 1);
        fail(message(e));
      } else if (!(e instanceof ApiError)) fail("无法保存请求，请检查浏览器存储后重试。");
    }
    finally { wait(false); }
  }
  function close() {
    setPreview(undefined); setConfirm(undefined); showOriginal(false); fail(""); focus();
  }
  const reviewing = preview !== undefined;
  return <div className="studio-tools prompt-buttons" data-open={!!(confirm || previous || reviewing || error || busy)}>
    {busy ? <span role="status">正在{mode}提示词…</span> : previous ? <>
      <span role="status">{previous.modelName} · {previous.accepted
        ? "原请求已受理，未收到提示词。请在积分记录中核对。"
        : "未收到结果，可重试原请求。新请求会再次调用模型。"}</span>
      {previous.body.text && <details><summary>查看原请求</summary>{previous.body.text}</details>}
      {!previous.accepted && <button type="button" onClick={run}>重试原请求</button>}
      <button type="button" onClick={() => {
        if (!text && preview === undefined) {
          apply(previous.originalText ?? previous.body.text);
          if (previous.originalText !== undefined) setPreview(previous.body.text);
        }
        remember(mode); fail(""); setConfirm(mode); focus();
      }}>新建{mode}请求</button>
    </> : confirm && model ? <>
      <StudioMenu label="对话模型" width={226} value={modelId} onChange={select}
        options={models.map(m => ({value:m.id, label:m.name}))}/>
      {references > 0 && <span>{videoSource ? "仅发送文字和素材用途，不发送文件。" : "仅发送文字和参考图数量，不发送图片。"}</span>}
      <button type="button" onClick={() => {setConfirm(undefined); fail(""); focus();}}>取消</button>
      {visibleText.length > 12000 && <span>请缩短至 12000 字以内</span>}
      <button type="button" className="prompt-accept" disabled={invalid} onClick={run}>
        <Sparkles size={15}/>确认{mode}</button>
    </> : reviewing ? <>
      <span role="status"><Sparkles size={15}/> AI 已{resultMode}</span>
      {text && <button type="button" aria-expanded={original} onClick={() => showOriginal(!original)}>{original ? "收起原文" : "查看原文"}</button>}
      <button type="button" onClick={() => {setConfirm(resultMode); showOriginal(false);}}>重新生成</button>
      <button type="button" onClick={close}><RotateCcw size={14}/>撤销</button>
      <button type="button" className="prompt-accept" disabled={!preview.trim() || preview.length > 12000}
        onClick={() => {apply(preview); close();}}><Check size={15}/>采用</button>
      {preview.length > 12000 && <span>请缩短至 12000 字以内</span>}
      {original && <div className="prompt-original">{text}</div>}
    </> : model ? <button type="button" onClick={() => setConfirm(mode)}>
      <Sparkles size={15}/>{mode === "生成" ? "帮我构思" : "优化描述"}</button>
      : loading ? <span role="status">正在加载对话模型…</span>
      : <button type="button" title="请联系管理员授权对话模型，点击刷新" onClick={() => {fail(""); reload(n => n + 1);}}>
        <Sparkles size={15}/>暂无可用的对话模型 · 刷新</button>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
