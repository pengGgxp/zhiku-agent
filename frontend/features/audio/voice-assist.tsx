import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, MessageCirclePlus } from "lucide-react";
import { useAuth } from "../auth/session";
import { stageWork, type WorkMention } from "../workspace/work-reference";
import { useWorkspaceWork } from "../workspace/work-surface";

// 仅向发起协作且仍打开的草稿传递建议，历史回答不直接改写声音库。
function channel(account: string, id: string) {
  return new BroadcastChannel(`voice-design:${account}:${id}`);
}

export function VoiceAssist({ account, inline, description, preview, suggest }: {
  account: string; inline: boolean; description: string; preview: string; suggest: (text: string) => void;
}) {
  const surface = useWorkspaceWork();
  const [id] = useState(() => crypto.randomUUID?.());
  const [error, setError] = useState("");
  useEffect(() => {
    if (!id || !window.BroadcastChannel) return;
    const port = channel(account, id);
    port.onmessage = ({ data }) => {
      if (typeof data?.text !== "string" || !data.text.trim()) return;
      suggest(data.text);
      port.postMessage({ received: data.key });
    };
    return () => port.close();
  }, [account, id, suggest]);
  function assist() {
    if (!id || !window.BroadcastChannel) return setError("请使用支持跨页协作的浏览器，通过 HTTPS 打开工作台。");
    const mention: WorkMention = { label: "声音设计", reference: { kind: "audio_creation", mode: "声音设计", draft_id: id } };
    const prompt = `请结合试读文案，写一段可直接用于声音设计的音色、语气和节奏描述。只返回一段 500 字以内的描述，不生成音频。\n当前描述：${description || "尚未填写"}\n试读文案：${preview}`;
    setError("");
    if (inline && surface) return surface.mention(mention, prompt);
    // 独立页面和全屏选声器保留原位，避免丢失未上传的录音和文稿选区。
    try {
      const url = stageWork(account, mention, prompt);
      const tab = window.open(url, "_blank");
      if (!tab) setError("浏览器阻止了打开对话，请允许新标签页后重试。");
      else tab.opener = null;
    } catch { setError("无法暂存声音描述，请检查浏览器存储后重试。"); }
  }
  return <><button type="button" onClick={assist}><MessageCirclePlus size={16}/>Agent 协作</button>
    {error && <small role="alert">{error}</small>}</>;
}

export function VoiceSuggestion({ id, text }: { id: string; text: string }) {
  const { session } = useAuth();
  const [status, setStatus] = useState("");
  const cleanup = useRef<() => void>(() => {});
  useEffect(() => () => cleanup.current(), []);
  function send() {
    if (!crypto.randomUUID || !window.BroadcastChannel) return setStatus("当前浏览器无法送回，请复制回答到声音描述。");
    cleanup.current();
    const key = crypto.randomUUID();
    const port = channel(session.user.id, id);
    const timeout = setTimeout(() => { port.close(); setStatus("原设计页已关闭，可复制回答到声音描述。"); }, 3000);
    cleanup.current = () => { clearTimeout(timeout); port.close(); };
    port.onmessage = ({ data }) => {
      if (data?.received !== key) return;
      cleanup.current();
      setStatus("已送回声音设计，请在原页面确认采用。");
    };
    setStatus("正在送回…");
    port.postMessage({ key, text });
  }
  return <div className="audio-answer"><button onClick={send}>带回声音设计<ArrowUpRight size={15}/></button>
    <small role="status">{status}</small></div>;
}
