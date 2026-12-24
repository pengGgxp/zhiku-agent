import { useEffect, useState } from "react";
import { Sparkles } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { request } from "../../lib/http/api";
import { message } from "./use-studio-task";

type Model = { id: string; name: string; prices: { chat: Record<string, unknown> } };

export function PromptAssist({ text, references, apply }: { text: string; references: number; apply: (value: string) => void }) {
  const [mode, setMode] = useState("");
  const [models, setModels] = useState<Model[]>([]);
  const [modelId, select] = useState("");
  const [draft, edit] = useState("");
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [preview, setPreview] = useState(false);
  const model = models.find(m => m.id === modelId);
  useEffect(() => {
    if (!mode) return;
    let active = true;
    setModels([]); fail(""); setPreview(false); edit(text);
    request<{ providers: Model[]; default_model_id: string }>("/models/available").then(data => {
      if (!active) return;
      setModels(data.providers);
      select(data.providers.find(m => m.id === data.default_model_id)?.id ?? data.providers[0]?.id ?? "");
      if (!data.providers.length) fail("暂无可用的对话模型，请联系管理员。");
    }).catch(e => { if (active) fail(message(e)); });
    return () => { active = false; };
  }, [mode, text]);
  async function run() {
    if (!model || busy) return;
    wait(true); fail("");
    try {
      const result = await request<{ text: string }>("/image-studio/prompt", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: draft, references, request_id: crypto.randomUUID(), model_id: model.id,
          action: mode === "优化" ? "optimize" : "generate", rates: model.prices.chat }),
      });
      edit(result.text); setPreview(true);
    } catch (e) { fail(message(e)); }
    finally { wait(false); }
  }
  return <>
    <div className="studio-tools prompt-buttons">
      {["生成", "优化"].map(label => <button key={label} id={`prompt-${label}`} type="button"
        disabled={label === "优化" && !text.trim()} onClick={() => setMode(label)}>
        <Sparkles size={15} />{label}提示词</button>)}
    </div>
    {mode && <Dialog title={`AI ${mode}提示词`} busy={busy} restoreFocusSelector={`#prompt-${mode}`} onClose={() => setMode("")}>
      <div className="studio-assist">
        {preview && text && <details><summary>查看原稿</summary><p>{text}</p></details>}
        <textarea aria-label={preview ? "提示词预览" : "创作想法"} rows={6} disabled={busy} value={draft}
          maxLength={12000} placeholder="输入主题，或留空让 AI 自由创作" onChange={e => edit(e.target.value)} />
        {references > 0 && <span>仅发送文字和参考图数量，不发送图片。</span>}
        {model && !preview && <>
          <label>对话模型 <select disabled={busy} value={modelId} onChange={e => select(e.target.value)}>
            {models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
          <button className="studio-submit" disabled={busy || (mode === "优化" && !draft.trim())} onClick={run}>
            {busy ? `正在${mode}…` : `确认${mode}`}</button>
        </>}
        {!model && !error && <span>正在加载模型…</span>}
        {preview && <>{draft.length > 12000 && <span>请缩短至 12000 字以内</span>}
          <button className="studio-submit" disabled={!draft.trim() || draft.length > 12000}
            onClick={() => { setMode(""); apply(draft); }}>采用提示词</button></>}
        {error && <p role="alert">{error}</p>}
      </div>
    </Dialog>}
  </>;
}
