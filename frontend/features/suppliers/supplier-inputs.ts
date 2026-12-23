import type { ChatProtocol } from "../models/model-types";
import type { ModelTechnicalParameters } from "../../lib/unified-models";

const allInputs = ["text", "image", "pdf", "audio"] as const;
const protocolInputs: Record<ChatProtocol, readonly string[]> = {
  chat_completions: allInputs,
  responses: allInputs,
  anthropic: ["text", "image", "pdf"],
  gemini: allInputs,
};

const inputLabels: Record<string, string> = { text: "文本", image: "图片理解", pdf: "原生 PDF", audio: "音频" };

/** Astra 在 Chat Completions 的实际能力不同于 Responses。 */
export function isAstraChatCompletions(protocol: ChatProtocol, canonicalModelId?: string | null) {
  return protocol === "chat_completions" && canonicalModelId === "openai/gpt-6.3-astra";
}

/** 对话协议随已保存线路保留；新线路沿用后端的连接协议默认值。 */
export function lineChatProtocol(protocol: string | null | undefined): ChatProtocol {
  return protocol && Object.hasOwn(protocolInputs, protocol) ? protocol as ChatProtocol : "chat_completions";
}

/** 仅用于草稿预计；已保存线路直接显示服务端解析结果。 */
export function previewChatInputs({ standard, line, protocol, canonicalModelId, legacyImage = false }: {
  standard: ModelTechnicalParameters;
  line: ModelTechnicalParameters;
  protocol: ChatProtocol;
  canonicalModelId?: string | null;
  legacyImage?: boolean;
}) {
  const declared = standard.input_modalities ?? line.input_modalities ?? (legacyImage ? ["text", "image"] : ["text"]);
  return protocolInputs[protocol].filter((input) => declared.includes(input)
    && (line.input_modalities == null || line.input_modalities.includes(input))
    && !(input === "audio" && isAstraChatCompletions(protocol, canonicalModelId))
    && (input === "text" || (standard.supports_attachments !== false && line.supports_attachments !== false)));
}

export function chatInputsText(inputs: readonly string[] | null | undefined) {
  if (!inputs) return "未返回";
  return allInputs.filter((input) => inputs.includes(input)).map((input) => inputLabels[input]).join("、") || "无可用输入";
}
