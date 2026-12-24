import { useEffect, useState } from "react";
import { Sparkles } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { request } from "../../lib/http/api";
import { message } from "./use-studio-task";

type Rate = { credits_per_unit: string; unit_size: number; context_tiers?: { above_tokens: number; credits_per_unit: string }[] };
type Model = { id: string; name: string; prices: { chat: Record<string, Rate> } };
const labels: Record<string, string> = { input_tokens: "输入", output_tokens: "输出", cached_input_tokens: "缓存读取",
  cache_creation_input_tokens: "缓存写入", cache_creation_5m_input_tokens: "5 分钟写入", cache_creation_1h_input_tokens: "1 小时写入" };

export function PromptAssist({ text, references, apply }: { text: string; references: number; apply: (value: string) => void }) {
  const [mode, setMode] = useState("");
  const [models, setModels] = useState<Model[]>([]);
  const [modelId, select] = useState("");
  const [draft, edit] = useState("");
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [credits, charge] = useState("");
  const model = models.find(m => m.id === modelId);
  useEffect(() => {
    if (!mode) return;
    let active = true;
    setModels([]); fail(""); charge(""); edit(text);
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
      const result = await request<{ text: string; credits: string }>("/image-studio/prompt", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: draft, references, request_id: crypto.randomUUID(), model_id: model.id,
          action: mode === "优化" ? "optimize" : "generate", rates: model.prices.chat }),
      });
      edit(result.text); charge(result.credits);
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
        {credits && text && <details><summary>查看原稿</summary><p>{text}</p></details>}
        <textarea aria-label={credits ? "提示词预览" : "创作想法"} rows={6} disabled={busy} value={draft}
          maxLength={12000} placeholder="输入主题，或留空让 AI 自由创作" onChange={e => edit(e.target.value)} />
        {references > 0 && <span>仅发送文字和参考图数量，不发送图片。</span>}
        {model && !credits && <>
          <label>对话模型 <select disabled={busy} value={modelId} onChange={e => select(e.target.value)}>
            {models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
          {Object.entries(model.prices.chat).map(([key, rate]) => <span key={key}>
            {labels[key]}：{rate.credits_per_unit} 积分 / {rate.unit_size} Token
            {rate.context_tiers?.map(t => `；超过 ${t.above_tokens} Token 时 ${t.credits_per_unit} 积分 / ${rate.unit_size} Token`)}
          </span>)}
          <button className="studio-submit" disabled={busy || (mode === "优化" && !draft.trim())} onClick={run}>
            {busy ? "正在生成…" : `确认${mode} · 按用量计费`}</button>
        </>}
        {!model && !error && <span>正在加载模型…</span>}
        {credits && <><span>本次 {credits} 积分{draft.length > 12000 && " · 请缩短至 12000 字以内"}</span>
          <button className="studio-submit" disabled={!draft.trim() || draft.length > 12000}
            onClick={() => { setMode(""); apply(draft); }}>采用提示词</button></>}
        {error && <p role="alert">{error}</p>}
      </div>
    </Dialog>}
  </>;
}
