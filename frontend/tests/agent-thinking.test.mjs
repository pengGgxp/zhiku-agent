import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { resolveAgentThinking, scopedThinkingOverride } from "../features/chat/agent-thinking.ts";
import { acceptsAttachments, mediaForThinking, planAttachments, plannedRouteSupportsTools, resolveWebSearch, supportsMedia, validateMediaBatch } from "../features/chat/agent-media.ts";
import { resolveAgentExtensions } from "../features/chat/agent-extensions.ts";

const options = ["low", "medium", "high", "xhigh", "max"].map(id => ({ id, label: id, detail: "" }));
const astra = { kind: "effort", source: "inherited", version: 41, default_option_id: null, options };
const manual = { ...astra, source: "manual", default_option_id: "medium" };
const workspace = readFileSync(new URL("../features/chat/chat-workspace.tsx", import.meta.url), "utf8");
const picker = readFileSync(new URL("../features/models/request-model-picker.tsx", import.meta.url), "utf8");
const selectionSource = workspace.match(/^function chatModelSelection\([^]*?^\}/m)?.[0];
assert.ok(selectionSource, "请求参数使用工作区现有序列化函数");
const serialize = runInNewContext(`${stripTypeScriptTypes(selectionSource)}\nchatModelSelection`);

function payload(id, capability, choice) {
  const { version, optionId } = resolveAgentThinking(capability, choice);
  return JSON.parse(JSON.stringify(serialize(id, version, optionId)));
}

test("Astra 未操作即跟随供应商，手动仅使用后端五档并可回到默认", () => {
  const thinking = resolveAgentThinking(astra);
  assert.equal(thinking.selectedLabel, "跟随供应商");
  assert.equal(thinking.followsSupplier, true);
  assert.deepEqual(thinking.options.map(item => item.id), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(payload("astra", astra), { model_id: "astra", thinking_config_version: 41 });
  for (const { id } of options)
    assert.deepEqual(payload("astra", astra, { version: 41, optionId: id }),
      { model_id: "astra", thinking_config_version: 41, thinking_option_id: id });
  assert.deepEqual(payload("astra", astra, { version: 41, optionId: "" }), payload("astra", astra));
  assert.match(picker, /跟随供应商[\s\S]*?默认 · 不指定思考档位/);
});

test("明确默认档无需点击就提交，非法或过期档位回落到当前配置的默认", () => {
  assert.equal(resolveAgentThinking(manual).defaultOption.id, "medium");
  assert.equal(resolveAgentThinking(manual).followsSupplier, false);
  assert.deepEqual(payload("manual", manual), { model_id: "manual", thinking_config_version: 41, thinking_option_id: "medium" });
  assert.equal(payload("manual", manual, { version: 41, optionId: "removed" }).thinking_option_id, "medium");
  const updated = { ...manual, version: 42, default_option_id: "low" };
  assert.deepEqual(payload("manual", updated, { version: 41, optionId: "max" }),
    { model_id: "manual", thinking_config_version: 42, thinking_option_id: "low" });
});

test("相同档位 ID 和版本也不能跨模型或跨对话套用", () => {
  const override = { scope: "chat-a", modelId: "astra", version: 41, optionId: "high" };
  assert.equal(scopedThinkingOverride(override, "chat-a", "astra", astra), override);
  assert.equal(scopedThinkingOverride(override, "chat-a", "other", astra), null);
  assert.equal(scopedThinkingOverride(override, "chat-b", "astra", astra), null);
  assert.equal(scopedThinkingOverride(override, "chat-a", "astra", { ...astra, version: 42 }), null);
});

test("固定、不可调、未配置及仅供应商默认均不生成可选项或虚构档位", () => {
  for (const [kind, source, status] of [
    ["fixed", "manual", "固定思考"], ["unsupported", "restricted", "思考不可调"],
    ["unconfigured", "unconfigured", "未配置思考"], ["unconfigured", "provider_default", "跟随供应商"],
  ]) {
    const capability = { ...astra, kind, source, default_option_id: "high" };
    assert.equal(resolveAgentThinking(capability).statusLabel, status);
    assert.deepEqual(resolveAgentThinking(capability).options, []);
    assert.deepEqual(payload("other", capability), { model_id: "other", thinking_config_version: 41 });
  }
});

test("请求配置冲突刷新后才可确认，历史只显示消息快照", () => {
  assert.match(workspace, /error\.status !== 409 \|\| !error\.message\.includes\("思考配置"\)/);
  assert.match(workspace, /setThinkingStale\(true\);\s*setModelAttempt\(value => value \+ 1\)/);
  assert.match(workspace, /disabled=\{modelLoading \|\| !!modelError\} onClick=\{\(\) => setThinkingStale\(false\)\}/);
  const message = readFileSync(new URL("../features/chat/chat-message.tsx", import.meta.url), "utf8");
  assert.match(message, /message\.thinking && <div><dt>思考模式<\/dt><dd>\{message\.thinking\.label\}/);
});

const cc = { input_modalities: ["text", "image"], supports_tools: false };
const responses = { input_modalities: ["text", "image", "audio"], supports_tools: true };
const available = (...input_modality_options) => ({ available: true, supports_tools: false, input_modality_options });
const image = { id: "image", filename: "test.png", size_bytes: 10, content_type: "image/png", kind: "image" };

test("普通 CC 对话不被默认联网阻断，显式联网不被悄悄省略", () => {
  assert.equal(planAttachments([], available(cc)).error, "");
  assert.match(planAttachments([], available(cc), true).error, /所选工具/);
  assert.equal(resolveWebSearch("auto", true, false), false);
  assert.equal(resolveWebSearch("auto", true, true), undefined);
  assert.equal(resolveWebSearch("on", true, false), true);
  assert.equal(resolveWebSearch("off", true, true), false);
  assert.match(workspace, /if \(draftWebSearch !== undefined\) params\.set\("web_search"/);
  assert.match(workspace, /webSearch !== undefined \? \{ web_search: webSearch \}/);
});

test("同价工具线路必须同时支持附件；扩展在不兼容时仍可移除", () => {
  assert.equal(planAttachments([image], available(cc, responses), true).error, "");
  const toolWithoutImages = { input_modalities: ["text"], supports_tools: true };
  assert.match(planAttachments([image], available(cc, toolWithoutImages), true).error, /同时使用这些附件和工具/);
  assert.equal(planAttachments([image], available(cc, toolWithoutImages), false).error, "");
  assert.match(workspace, /draftExtensions \?\? \(toolMedia\.error \? noExtensions : \{\}\)/);
  const slash = readFileSync(new URL("../features/extensions/extension-slash-menu.tsx", import.meta.url), "utf8");
  const extensions = readFileSync(new URL("../features/extensions/extension-picker.tsx", import.meta.url), "utf8");
  assert.match(slash, /onChange\(\{ \.\.\.effective, skill_ids: \[\.\.\.effective\.skill_ids, item\.id\]/);
  assert.match(extensions, /!supportsTools && !effective\.mcp_server_ids\.includes\(item\.id\)/);
  assert.match(extensions, /!supportsTools && !effective\.skill_ids\.includes\(item\.id\)/);
  assert.match(extensions, /skill_ids: effective\.skill_ids\.includes\(item\.id\)\s*\? effective\.skill_ids\.filter\(id => id !== item\.id\)/);
});

const scan = { id: "scan", filename: "scan.pdf", size_bytes: 10, content_type: "application/pdf", kind: "document", text_fallback_available: false };
const nativeTools = { input_modalities: ["text", "pdf"], supports_tools: true };

function currentMedia(model, optionId) {
  return mediaForThinking(model, resolveAgentThinking(model.thinking, { version: model.thinking.version, optionId }).optionId);
}

test("默认 CC 不借 Responses 默认 low；选共同 high 后原生 PDF 和工具可同时发送，重置不丢附件", () => {
  const model = { ...available(cc), thinking: astra, input_modality_options_by_thinking_option: { high: [cc, nativeTools] } };
  const draft = Object.freeze([Object.freeze(scan)]);
  const initial = currentMedia(model, "");
  assert.equal(supportsMedia(initial, "pdf"), false);
  assert.match(planAttachments(draft, initial, true).error, /没有可提取的文字/);
  const high = currentMedia(model, "high");
  assert.equal(high.supports_tools, false, "首条 CC 保持默认不联网");
  assert.equal(supportsMedia(high, "pdf"), true);
  assert.deepEqual(planAttachments(draft, high, true), { error: "", modes: { scan: "native_pdf" } });
  assert.equal(plannedRouteSupportsTools([], high, {}, false), false);
  assert.equal(plannedRouteSupportsTools(draft, high, { scan: "native_pdf" }, false), true);
  assert.equal(resolveWebSearch("on", true, !planAttachments(draft, high, true).error), true);
  const reset = currentMedia(model, "");
  assert.strictEqual(reset, initial);
  assert.match(planAttachments(draft, reset, true).error, /切换到支持原生 PDF 的思考档位/);
  assert.deepEqual(draft, [scan]);
});

test("能用工具和 PDF 的默认不会借给不兼容的显式档，文本 PDF 只在确有文字时可降级", () => {
  const model = { ...available(nativeTools), thinking: astra, supports_tools: true,
    input_modality_options_by_thinking_option: { high: [cc], max: [] } };
  assert.equal(currentMedia(model, "").supports_tools, true);
  assert.equal(planAttachments([scan], currentMedia(model, ""), true).modes.scan, "native_pdf");
  const high = currentMedia(model, "high");
  assert.match(planAttachments([], high, true).error, /当前思考档位不支持所选工具/);
  assert.deepEqual(planAttachments([{ ...scan, text_fallback_available: true }], high), { error: "", modes: { scan: "parsed_text" } });
  assert.match(planAttachments([], currentMedia(model, "max")).error, /没有可用线路/);
  assert.match(planAttachments([], currentMedia(model, "low")).error, /没有可用线路/);
  assert.match(validateMediaBatch([{ name: "photo.png", size: 12 }], [], currentMedia(model, "low")), /切换思考档位/);
  assert.equal(currentMedia(model, "low").supports_tools, false);
  assert.equal(acceptsAttachments(currentMedia(model, "low")), false);
});

test("具体默认档也按实际请求 ID 查找；旧目录没有逐档表时保持原兼容行为", () => {
  const model = { ...available(cc), thinking: manual, input_modality_options_by_thinking_option: { medium: [nativeTools] } };
  assert.deepEqual(payload("manual", manual), { model_id: "manual", thinking_config_version: 41, thinking_option_id: "medium" });
  assert.equal(currentMedia(model, "").supports_tools, true);
  const legacy = { ...model, input_modality_options_by_thinking_option: undefined };
  assert.strictEqual(currentMedia(legacy, "medium"), legacy);
  assert.match(workspace, /useMemo\(\(\) => mediaForThinking\(model, thinkingId\), \[model, thinkingId\]\)/);
  assert.match(workspace, /attachments\.add\(files, selectedModel\)/);
  assert.doesNotMatch(workspace, /selectResource\(item, selectedModel\)/);
});

test("已加载会话以服务端过滤后的扩展为准；残留草稿不阻止无工具对话", () => {
  const oldDraft = { scope: "chat", selected: { skill_ids: ["old-skill"], mcp_server_ids: ["old-mcp"] } };
  const effective = resolveAgentExtensions({ skill_ids: [], mcp_server_ids: [] }, oldDraft, "chat", false).selected;
  assert.deepEqual(effective, { skill_ids: [], mcp_server_ids: [] });
  assert.equal(planAttachments([], available(cc), !!(effective.skill_ids.length || effective.mcp_server_ids.length)).error, "");
  for (const active of [{ skill_ids: ["current-skill"], mcp_server_ids: [] }, { skill_ids: [], mcp_server_ids: ["current-mcp"] }]) {
    const selected = resolveAgentExtensions(active, oldDraft, "chat", false).selected;
    assert.deepEqual(selected, active);
    assert.match(planAttachments([], available(cc), !!(selected.skill_ids.length || selected.mcp_server_ids.length)).error, /所选工具/);
  }
});

test("首次提交只包含当前草稿的显式选择，切档不清空，同名路由以外不继承", () => {
  const chosen = { skill_ids: ["actual-skill"], mcp_server_ids: ["actual-mcp"] };
  const draft = { scope: "new-library:a", selected: chosen };
  assert.equal(resolveAgentExtensions(null, draft, "new-library:a", true).draft, chosen);
  assert.equal(resolveAgentExtensions(null, draft, "new-library:a", false).selected, chosen);
  assert.deepEqual(resolveAgentExtensions(null, draft, "new-library:b", false), { draft: null, selected: { skill_ids: [], mcp_server_ids: [] } });
  assert.deepEqual(resolveAgentExtensions(null, draft, "new", true), { draft: null, selected: null });
  assert.match(workspace, /resolveAgentExtensions\(conversation, draftExtensionChoice, draftRouteKey, toolsFit\)/);
  assert.match(workspace, /setDraftExtensions\(choice => choice\?\.scope === sourceDraftKey \? null : choice\)/);
});
