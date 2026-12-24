import type { ChatInputModality, ChatInputProfile, PublicModel } from "../../lib/unified-models/types";

export type MediaModel = Pick<PublicModel, "available" | "input_modalities" | "supports_attachments" | "input_modality_options" | "supports_tools">;
export type PdfInputMode = "native_pdf" | "parsed_text";
export type ChatAttachment = {
  id: string; filename: string; size_bytes: number; content_type: string; kind: "image" | "document" | "audio" | "video";
  resource_id?: string; version?: number; available?: boolean; reference_only?: boolean;
  text_fallback_available?: boolean; input_mode?: PdfInputMode;
};

type MediaKind = ChatAttachment["kind"] | "pdf";
type FileInfo = { name: string; contentType?: string; size: number };

/** 使用与本次请求的 option ID 完全一致的线路集合，不用默认档补缺。 */
export function mediaForThinking<T extends MediaModel & Pick<PublicModel, "input_modality_options_by_thinking_option">>(model: T | undefined, optionId: string): T | undefined {
  const byOption = model?.input_modality_options_by_thinking_option;
  if (!model || !optionId || !byOption) return model;
  const options = Object.hasOwn(byOption, optionId) ? byOption[optionId] : [];
  const primary = options[0];
  return { ...model, input_modality_options: options, input_modalities: primary?.input_modalities ?? [],
    supports_attachments: primary?.supports_attachments ?? false, supports_tools: primary?.supports_tools === true };
}

export function mediaKind(name: string, type = ""): MediaKind | null {
  if (/\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(name)) return "video";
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

export function plannedRouteSupportsTools(items: ChatAttachment[], model: MediaModel | undefined, modes: Record<string, PdfInputMode>, requireTools: boolean) {
  const inputs = items.filter(item => !item.reference_only);
  const required = new Set(inputs.flatMap(item => item.kind === "image" || item.kind === "audio" ? [item.kind] : []));
  const nativePdf = Object.values(modes).includes("native_pdf");
  const route = profiles(model).find(option => (!inputs.length || option.supports_attachments !== false)
    && (!requireTools || (option.supports_tools ?? model?.supports_tools) !== false)
    && (!nativePdf || option.input_modalities.includes("pdf"))
    && [...required].every(kind => option.input_modalities.includes(kind)));
  return !!route && (route.supports_tools ?? model?.supports_tools) !== false;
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
  if (!acceptsAttachments(model)) return "当前思考设置不支持附件，请切换思考档位或模型，或移除附件。";
  if (kind === "image" && !supportsMedia(model, "image")) return "当前思考设置不支持图片，请切换思考档位或模型，或移除图片。";
  if (kind === "audio" && !supportsMedia(model, "audio")) return "当前思考设置不支持音频，请切换思考档位或模型，或移除音频。";
  if (kind === "pdf" && !supportsMedia(model, "pdf") && fallback === false)
    return "此 PDF 没有可提取的文字，请切换到支持原生 PDF 的思考档位或模型，或移除该文件。";
  return "";
}

export function validateMediaBatch(incoming: FileInfo[], existing: { size: number }[], model?: MediaModel) {
  if (!incoming.length) return "";
  if (existing.length + incoming.length > 6) return "每次最多添加 6 个附件";
  for (const file of incoming) {
    const kind = mediaKind(file.name, file.contentType);
    if (!kind) return "请选择 PNG、JPEG、WebP、PDF、WAV、MP3、MP4、M4V、MOV、WebM、MKV、AVI、TXT、Markdown、CSV、Word 或 Excel 文件。";
    if (file.size > (kind === "image" ? 10 : 20) * 1024 * 1024) continue;
    const blocked = mediaBlockReason(kind, model);
    if (blocked) return blocked;
  }
  return "";
}

export function attachmentDecision(item: ChatAttachment, model?: MediaModel): { error?: string; mode?: PdfInputMode } {
  if (item.available === false) return { error: "附件已不可用，请移除后重试。" };
  if (item.reference_only) return {};
  const kind = item.kind !== "document" ? item.kind : mediaKind(item.filename, item.content_type) === "pdf" ? "pdf" : "document";
  const error = mediaBlockReason(kind, model, item.text_fallback_available === true);
  if (error) return { error };
  return kind === "pdf" ? { mode: supportsMedia(model, "pdf") ? "native_pdf" : "parsed_text" } : {};
}

export function planAttachments(items: ChatAttachment[], model?: MediaModel, requireTools = false) {
  if (model?.available && model.input_modality_options?.length === 0)
    return { error: "当前思考档位没有可用线路，请切换思考档位或模型。", modes: {} };
  const pdfs: ChatAttachment[] = [];
  const required = new Set<ChatInputModality>();
  for (const item of items) {
    const { error, mode } = attachmentDecision(item, model);
    if (error) return { error, modes: {} };
    if (item.reference_only) continue;
    if (item.kind === "image" || item.kind === "audio") required.add(item.kind);
    if (mode) {
      pdfs.push(item);
      if (item.text_fallback_available !== true) required.add("pdf");
    }
  }
  const needsAttachments = items.some(item => !item.reference_only);
  const fitting = profiles(model).filter(option => (!needsAttachments || option.supports_attachments !== false)
    && [...required].every(kind => option.input_modalities.includes(kind)));
  if (items.length && !fitting.length) return { error: "当前思考档位没有可同时处理这些附件的线路，请移除部分附件或切换思考档位或模型。", modes: {} };
  const candidates = requireTools ? fitting.filter(option => (option.supports_tools ?? model?.supports_tools) !== false) : fitting;
  if (requireTools && !candidates.length) return { error: items.length
    ? "当前思考档位无法同时使用这些附件和工具，请切换思考档位或模型，或关闭联网、移除扩展或引用。"
    : "当前思考档位不支持所选工具，请切换思考档位或模型，或关闭联网、移除扩展或引用。", modes: {} };
  const mode: PdfInputMode = candidates.some(option => option.input_modalities.includes("pdf")) ? "native_pdf" : "parsed_text";
  const modes = Object.fromEntries(pdfs.map(item => [item.id, mode]));
  return { error: "", modes };
}

export function pdfModeLabel(mode: PdfInputMode) {
  return mode === "native_pdf" ? "原生 PDF" : "仅解析文字，不发送 PDF 原件";
}
