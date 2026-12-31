import { MessageCirclePlus } from "lucide-react";
import { useDraftAssist } from "../workspace/draft-assist";

export function VoiceAssist({ account, inline, description, preview, suggest }: {
  account: string; inline: boolean; description: string; preview: string; suggest: (text?: string) => void;
}) {
  const { assist, error } = useDraftAssist(account, "audio", JSON.stringify([description, preview]), suggest);
  function send() {
    const prompt = `请结合试读文案，写一段可直接用于声音设计的音色、语气和节奏描述。只返回一段 500 字以内的描述，不生成音频。\n当前描述：${description || "尚未填写"}\n试读文案：${preview}`;
    assist({ label: "声音设计", reference: { kind: "audio_creation", mode: "声音设计" } }, prompt, inline);
  }
  return <><button type="button" onClick={send}><MessageCirclePlus size={16}/>Agent 协作</button>
    {error && <small role="alert">{error}</small>}</>;
}
