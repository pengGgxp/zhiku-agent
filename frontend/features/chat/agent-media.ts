import type { ChatInputModality, ChatInputProfile, PublicModel } from "../../lib/unified-models/types";

export type MediaModel = Pick<PublicModel, "available" | "input_modalities" | "supports_attachments" | "input_modality_options" | "supports_tools">;
export type PdfInputMode = "native_pdf" | "parsed_text";
export type ChatAttachment = {
  id: string; filename: string; size_bytes: number; content_type: string; kind: "image" | "document" | "audio";
  resource_id?: string; version?: number; available?: boolean;
  text_fallback_available?: boolean; input_mode?: PdfInputMode;
};

type MediaKind = "image" | "pdf" | "audio" | "document";
type FileInfo = { name: string; contentType?: string; size: number };

export function mediaKind(name: string, type = ""): MediaKind | null {
  if (/\.(png|jpe?g|webp)$/i.test(name) || /^(image\/png|image\/jpeg|image\/webp)$/.test(type)) return "image";
  if (/\.pdf$/i.test(name) || type === "application/pdf") return "pdf";
  if (/\.(wav|mp3)$/i.test(name) || /^(audio\/(wav|wave|x-wav|vnd\.wave|mpeg|mp3|x-mp3))$/.test(type)) return "audio";
  if (/\.(txt|md|csv|docx|xlsx)$/i.test(name)) return "document";
  return null;
}

function profiles(model?: MediaModel): ChatInputProfile[] {
  if (!model?.available) return [];
  return model.input_modality_options ?? [{ input_modalities: model.input_modalities ?? [],
    supports_attachments: model.supports_attachments, supports_tools: model.supports_tools }];
}

export function acceptsAttachments(model?: MediaModel) { return profiles(model).some(option => option.supports_attachments !== false); }

export function supportsMedia(model: MediaModel | undefined, kind: ChatInputModality) {
  return profiles(model).some(option => option.supports_attachments !== false && option.input_modalities.includes(kind));
}

export type WebSearchMode = "auto" | "on" | "off";

export function resolveWebSearch(mode: WebSearchMode, available: boolean, toolsFit: boolean) {
  if (mode === "on") return true;
  return mode === "off" || !available || !toolsFit ? false : undefined;
}

const modalityNames = { image: "图片", pdf: "原生 PDF", audio: "音频" } as const;
export function modelMediaLabel(model: MediaModel) {
  return (Object.keys(modalityNames) as (keyof typeof modalityNames)[])
    .filter(kind => supportsMedia(model, kind)).map(kind => modalityNames[kind]).join("、");
}

export function mediaBlockReason(kind: MediaKind, model: MediaModel | undefined, fallback?: boolean) {
  if (!model?.available) return "请先选择可用的模型。";
  if (!acceptsAttachments(model)) return "当前模型不支持附件，请切换模型或移除附件。";
  if (kind === "image" && !supportsMedia(model, "image")) return "当前模型不支持图片，请切换模型或移除图片。";
  if (kind === "audio" && !supportsMedia(model, "audio")) return "当前模型不支持音频，请切换模型或移除音频。";
  if (kind === "pdf" && !supportsMedia(model, "pdf") && fallback === false)
    return "此 PDF 没有可提取的文字，请切换到支持原生 PDF 的模型或移除该文件。";
  return "";
}

export function validateMediaBatch(incoming: FileInfo[], existing: { size: number }[], model?: MediaModel) {
  if (!incoming.length) return "";
  if (existing.length + incoming.length > 6) return "每次最多添加 6 个附件";
  for (const file of incoming) {
    const kind = mediaKind(file.name, file.contentType);
    if (!kind) return "请选择 PNG、JPEG、WebP、PDF、WAV、MP3、TXT、Markdown、CSV、Word 或 Excel 文件。";
    const blocked = mediaBlockReason(kind, model);
    if (blocked) return blocked;
    if (file.size > (kind === "image" ? 10 : 20) * 1024 * 1024) return "图片不能超过 10 MiB，其他附件不能超过 20 MiB。";
  }
  return [...existing, ...incoming].reduce((total, file) => total + file.size, 0) > 40 * 1024 * 1024
    ? "每次附件总计不能超过 40 MiB" : "";
}

export function attachmentDecision(item: ChatAttachment, model?: MediaModel): { error?: string; mode?: PdfInputMode } {
  if (item.available === false) return { error: "附件已不可用，请移除后重试。" };
  const kind = item.kind !== "document" ? item.kind : mediaKind(item.filename, item.content_type) === "pdf" ? "pdf" : "document";
  const error = mediaBlockReason(kind, model, item.text_fallback_available === true);
  if (error) return { error };
  return kind === "pdf" ? { mode: supportsMedia(model, "pdf") ? "native_pdf" : "parsed_text" } : {};
}

export function planAttachments(items: ChatAttachment[], model?: MediaModel, requireTools = false) {
  const pdfs: ChatAttachment[] = [];
  const required = new Set<ChatInputModality>();
  for (const item of items) {
    const { error, mode } = attachmentDecision(item, model);
    if (error) return { error, modes: {} };
    if (item.kind === "image" || item.kind === "audio") required.add(item.kind);
    if (mode) {
      pdfs.push(item);
      if (item.text_fallback_available !== true) required.add("pdf");
    }
  }
  const fitting = profiles(model).filter(option => (!items.length || option.supports_attachments !== false)
    && [...required].every(kind => option.input_modalities.includes(kind)));
  if (items.length && !fitting.length) return { error: "当前模型没有可同时处理这些附件的线路，请移除部分附件或切换模型。", modes: {} };
  const candidates = requireTools ? fitting.filter(option => (option.supports_tools ?? model?.supports_tools) !== false) : fitting;
  if (requireTools && !candidates.length) return { error: items.length
    ? "当前模型无法同时使用这些附件和工具，请关闭联网、移除扩展或引用，或更换模型。"
    : "当前模型不支持所选工具，请关闭联网、移除扩展或引用，或更换模型。", modes: {} };
  const mode: PdfInputMode = candidates.some(option => option.input_modalities.includes("pdf")) ? "native_pdf" : "parsed_text";
  const modes = Object.fromEntries(pdfs.map(item => [item.id, mode]));
  return { error: "", modes };
}

export function pdfModeLabel(mode: PdfInputMode) {
  return mode === "native_pdf" ? "原生 PDF" : "仅解析文字，不发送 PDF 原件";
}
