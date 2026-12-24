import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { acceptsAttachments, mediaKind, modelMediaLabel, pdfModeLabel, planAttachments, plannedRouteSupportsTools, validateMediaBatch } from "../features/chat/agent-media.ts";

test("视频以工作区附件发送，不要求原生视频或音频输入", () => {
  const model = { available: true, supports_attachments: true, input_modalities: [] };
  for (const ext of ["MP4", "m4v", "mov", "webm", "mkv", "avi"]) {
    const name = `片段.${ext}`;
    assert.equal(mediaKind(name), "video");
    assert.equal(validateMediaBatch([{ name, size: 1024 }], [], model), "");
    assert.equal(planAttachments([{ id: "1", filename: name, kind: "video" }], model).error, "");
  }
});

const model = (...input_modalities) => ({ available: true, input_modalities });
const profiles = (...modalities) => ({ ...model("text"), input_modality_options: modalities.map(input_modalities => ({ input_modalities })) });
const image = { id: "image", filename: "image.png", size_bytes: 10, content_type: "image/png", kind: "image" };
const audio = { id: "audio", filename: "sound.wav", size_bytes: 10, content_type: "audio/wav", kind: "audio" };
const pdf = { id: "pdf", filename: "sample.pdf", size_bytes: 10, content_type: "application/pdf", kind: "document", text_fallback_available: true };
const scanned = { ...pdf, id: "scan", text_fallback_available: false };
const MiB = 1024 * 1024;

test("纯工作区引用可走文本工具线路，混合附件仍校验原生输入", () => {
  const video = { id: "video", filename: "large.mp4", kind: "video", reference_only: true, size_bytes: 5120 * MiB };
  const text = { ...model("text"), supports_tools: true, supports_attachments: false };
  assert.equal(planAttachments([video], text, true).error, "");
  assert.equal(plannedRouteSupportsTools([video], text, {}, true), true);
  assert.match(planAttachments([video, image], text).error, /不支持附件/);
  assert.equal(plannedRouteSupportsTools([video, image], text, {}, true), false);
  const mixed = { ...text, input_modality_options: [text, { ...model("image"), supports_tools: false }] };
  assert.equal(planAttachments([video, image], mixed).error, "");
  assert.match(planAttachments([video, image], mixed, true).error, /工具/);
});

test("Agent 只读有效输入模态：旧图片开关不放行，显式禁用附件优先", () => {
  assert.match(planAttachments([image], { ...model("text"), supports_images: true }).error, /不支持图片/);
  assert.match(planAttachments([audio], { ...model("text", "audio"), supports_attachments: false }).error, /不支持附件/);
  assert.equal(acceptsAttachments(model("text")), true);
  assert.equal(modelMediaLabel(model("text", "image", "pdf", "audio")), "图片、原生 PDF、音频");
  assert.equal(planAttachments([audio], model("text", "audio")).error, "");
  assert.match(planAttachments([audio], model("text")).error, /不支持音频/);
});

test("多种附件必须能由同一实际线路接收，备选线路能启用首线路缺少的模态", () => {
  const separate = profiles(["text"], ["text", "image"], ["text", "pdf"], ["text", "audio"]);
  assert.equal(planAttachments([image], separate).error, "");
  assert.match(planAttachments([image, audio], separate).error, /同时处理/);
  assert.match(planAttachments([scanned, audio], separate).error, /同时处理/);
  assert.deepEqual(planAttachments([pdf, audio], separate), { error: "", modes: { pdf: "parsed_text" } });
  const together = profiles(["text"], ["text", "image", "pdf", "audio"]);
  assert.deepEqual(planAttachments([image, scanned, audio], together), { error: "", modes: { scan: "native_pdf" } });
});

test("PDF 原件或提取文字的实际发送方式随模型重新判定，历史与缺失状态不会被误当为回退", () => {
  assert.deepEqual(planAttachments([pdf], model("text", "pdf")).modes, { pdf: "native_pdf" });
  assert.deepEqual(planAttachments([pdf], model("text")).modes, { pdf: "parsed_text" });
  assert.match(planAttachments([scanned], model("text")).error, /没有可提取的文字/);
  assert.match(planAttachments([{ ...pdf, text_fallback_available: undefined, input_mode: "native_pdf" }], model("text")).error, /没有可提取的文字/);
  assert.match(planAttachments([{ ...audio, available: false }], model("text", "audio")).error, /不可用/);
  assert.match(pdfModeLabel("parsed_text"), /不发送 PDF 原件/);
});

test("设备上传、拖放、粘贴及资源选择共用 MIME、数量和大小规则", () => {
  const wav = { name: "folder/clip", contentType: "audio/x-wav", size: 20 * MiB };
  assert.equal(mediaKind("voice.MP3"), "audio");
  assert.equal(mediaKind("voice.ogg", "audio/ogg"), null);
  assert.equal(validateMediaBatch([wav], [{ size: 20 * MiB }], model("text", "audio")), "");
  assert.equal(validateMediaBatch([wav], [{ size: 21 * MiB }], model("text", "audio")), "");
  assert.equal(validateMediaBatch([{ ...wav, size: 5120 * MiB }], [], model("text")), "");
  assert.equal(validateMediaBatch([{ name: "a.jpg", size: 11 * MiB }], [], model("text")), "");
  assert.deepEqual(planAttachments([{ kind: "document", filename: "big.pdf", content_type: "application/pdf",
    reference_only: true }], model("text")), { error: "", modes: {} });
  assert.match(validateMediaBatch(Array(7).fill(wav), [], model("text", "audio")), /6 个/);
  assert.match(validateMediaBatch([wav], [], model("text")), /不支持音频/);
  assert.equal(validateMediaBatch([{ name: "file.pdf", size: 1 }], [], model("text")), "");
});

test("发送和补充请求提交明确 PDF 模式；历史用服务端标记，音频只走授权下载", () => {
  const workspace = readFileSync(new URL("../features/chat/chat-workspace.tsx", import.meta.url), "utf8");
  const attachments = readFileSync(new URL("../features/chat/chat-attachments.tsx", import.meta.url), "utf8");
  assert.match(workspace, /attachment_modes: media\.modes/);
  assert.match(workspace, /attachment_modes: draftMedia\.modes/);
  assert.match(workspace, /addAttachmentFiles\(Array\.from\(event\.dataTransfer\.files\)\)/);
  assert.match(workspace, /add=\{addAttachmentFiles\}/);
  assert.doesNotMatch(workspace, /supports_images/);
  assert.match(attachments, /item\.input_mode \? pdfModeLabel\(item\.input_mode\)/);
  assert.match(attachments, /item\.kind === "audio" \? void download\(\) : setOpen\(true\)/);
  assert.match(attachments, /downloadFile\(`\/chat\/attachments\/\$\{encodeURIComponent\(item\.id\)\}\/content`/);
});
