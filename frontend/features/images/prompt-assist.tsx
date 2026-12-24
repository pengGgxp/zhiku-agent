import { useEffect, useState } from "react";
import { Sparkles } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { ApiError, request } from "../../lib/http/api";
import { message } from "./use-studio-task";

type Model = { id: string; name: string; prices: { chat: Record<string, unknown> } };
type Mode = "生成" | "优化";
type Pending = {
  body: { text: string; references: number; request_id: string; model_id: string;
    action: "generate" | "optimize"; rates: Model["prices"]["chat"] };
  modelName: string;
  accepted?: boolean;
};

export function PromptAssist({ account, text, references, apply }: {
  account: string; text: string; references: number; apply: (value: string) => void;
}) {
  const storage = `studio-prompt:${account}`;
  const [mode, setMode] = useState<Mode>();
  const [pending, setPending] = useState<Partial<Record<Mode, Pending>>>({});
  const previous = mode && pending[mode];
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
  const [draft, edit] = useState("");
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [preview, setPreview] = useState(false);
  const model = models.find(m => m.id === modelId);
  useEffect(() => {
    if (!mode || previous || preview) return;
    let active = true;
    setModels([]);
    request<{ providers: Model[]; default_model_id: string }>("/models/available").then(data => {
      if (!active) return;
      setModels(data.providers);
      select(data.providers.find(m => m.id === data.default_model_id)?.id ?? data.providers[0]?.id ?? "");
      if (!data.providers.length) fail("暂无可用的对话模型，请联系管理员。");
    }).catch(e => { if (active) fail(message(e)); });
    return () => { active = false; };
  }, [mode, previous, preview]);
  async function run() {
    if (!mode || busy || previous?.accepted) return;
    const entry = previous ?? (model && {
      modelName: model.name,
      body: { text: draft, references, request_id: crypto.randomUUID(), model_id: model.id,
        action: mode === "优化" ? "optimize" : "generate", rates: model.prices.chat },
    } satisfies Pending);
    if (!entry) return;
    wait(true); fail("");
    try {
      // 先保存整笔请求，再发送；超时或刷新后不能用新草稿覆盖原请求。
      if (!previous) remember(mode, entry);
      const result = await request<{ text: string }>("/image-studio/prompt", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(entry.body),
      });
      remember(mode);
      edit(result.text); setPreview(true);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.detail && typeof e.detail === "object"
          && "code" in e.detail && e.detail.code === "prompt_already_accepted") {
        remember(mode, { ...entry, accepted: true });
      } else if (e instanceof ApiError && [400, 401, 402, 403, 409, 422].includes(e.status)) {
        if (!previous) remember(mode);
        fail(message(e));
      } else if (!(e instanceof ApiError)) fail("无法保存请求，请检查浏览器存储后重试。");
    }
    finally { wait(false); }
  }
  return <>
    <div className="studio-tools prompt-buttons">
      {(["生成", "优化"] as const).map(label => <button key={label} id={`prompt-${label}`} type="button"
        disabled={label === "优化" && !text.trim() && !pending[label]} onClick={() => {
          fail(""); setModels([]); setPreview(false); edit(pending[label]?.body.text ?? text); setMode(label);
        }}>
        <Sparkles size={15} />{label}提示词</button>)}
    </div>
    {mode && <Dialog title={`AI ${mode}提示词`} busy={busy} restoreFocusSelector={`#prompt-${mode}`} onClose={() => setMode(undefined)}>
      <div className="studio-assist">
        {preview && text && <details><summary>查看原稿</summary><p>{text}</p></details>}
        <textarea aria-label={preview ? "提示词预览" : "创作想法"} rows={6} disabled={busy} readOnly={!!previous} value={draft}
          maxLength={12000} placeholder="输入主题，或留空让 AI 自由创作" onChange={e => edit(e.target.value)} />
        {(previous?.body.references ?? references) > 0 && <span>仅发送文字和参考图数量，不发送图片。</span>}
        {previous && !busy && <>
          <p role="status">{previous.modelName} · {previous.accepted
            ? "原请求已受理，未收到提示词。请在积分记录中核对。"
            : "未收到结果，可重试原请求。新请求会再次调用模型。"}</p>
          {!previous.accepted && <button className="studio-submit" onClick={run}>重试原请求</button>}
          <div className="studio-tools"><button onClick={() => {
            remember(mode); fail(""); setModels([]); edit(text || previous.body.text);
          }}>新建{mode}请求</button></div>
        </>}
        {busy && <span role="status">正在{mode}…</span>}
        {model && !previous && !busy && !preview && <>
          <label>对话模型 <select value={modelId} onChange={e => select(e.target.value)}>
            {models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
          <button className="studio-submit" disabled={mode === "优化" && !draft.trim()} onClick={run}>
            确认{mode}</button>
        </>}
        {!model && !previous && !busy && !preview && !error && <span>正在加载模型…</span>}
        {preview && <>{draft.length > 12000 && <span>请缩短至 12000 字以内</span>}
          <button className="studio-submit" disabled={!draft.trim() || draft.length > 12000}
            onClick={() => { setMode(undefined); apply(draft); }}>采用提示词</button></>}
        {error && <p role="alert">{error}</p>}
      </div>
    </Dialog>}
  </>;
}
