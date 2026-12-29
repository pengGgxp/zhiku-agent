import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

// 源文件按 Next 约定省略扩展名；这里只为原生 Node 测试补齐解析。
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && !/\.(?:ts|tsx|mjs|js|json)$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

// 解析钩子必须在模块链接前生效，因此这里用动态导入。
const {
  actionOptions,
  buildSyncPlan,
  enableValue,
  initialRows,
  multiplierField,
  planSummary,
  previewCounts,
  priorityField,
  restoreSyncSelection,
} = await import("../features/models/providers/supplier-sync-plan.ts");
const {
  draftError,
  draftOf,
  mappingPayload,
  probeBlockedReason,
  readbackOf,
  imageConfigError,
} = await import("../features/models/providers/supplier-mapping.ts");
const { capacityValue, limitDraftOf, lineLimitError, parseLimits, previewLineLimits, resolveLineLimits, limitText } =
  await import("../features/models/providers/supplier-limits.ts");
const { catalogBindingHref, duplicateUpstream } = await import("../features/models/providers/supplier-binding.ts");
const { chatInputsText, isAstraChatCompletions, lineChatProtocol, previewChatInputs } = await import("../features/models/providers/supplier-inputs.ts");
const { automaticThinking, changedThinkingError, manualThinking, thinkingAdapters, thinkingDraftOf, thinkingSummary } =
  await import("../features/models/providers/supplier-thinking.ts");
const { emptyThinking } = await import("../features/models/model-types.ts");
const {
  blockerAction,
  blockerLabel,
  createRequestOwner,
  impactEffect,
  impactLabel,
  isCurrentRequest,
  removalReadiness,
  shouldRepreview,
} = await import("../features/models/providers/supplier-removal.ts");
const {
  candidateActionLabel,
  chatDefaultCandidates,
  conflictLabel,
  costMultiplierText,
  legacyConnectionHref,
  legacyConnectionTarget,
  mappingAvailabilityLabel,
  matchSourceLabel,
  platformLabel,
  protocolLabel,
  trimDecimal,
} = await import("../features/models/providers/supplier-types.ts");

test.after(() => hooks.deregister());

const preview = {
  connection_version: 3,
  preview_token: "c".repeat(64),
  candidates: [
    { upstream_model: "exact-alias", action: "match", model_id: "model-a",
      matches: [{ model_id: "model-a", name: "标准 A", match: "exact_name" }], confirmed_model_id: null },
    { upstream_model: "ambiguous-alias", action: "ambiguous", model_id: null,
      matches: [{ model_id: "model-a", name: "标准 A", match: "cross_connection_alias", mapping_id: "map-x" },
        { model_id: "model-b", name: "标准 B", match: "cross_connection_alias", mapping_id: "map-y" }],
      confirmed_model_id: null },
    { upstream_model: "known-alias", action: "existing", model_id: "model-b", mapping_id: "map-z",
      matches: [{ model_id: "model-b", name: "标准 B", match: "confirmed_alias", mapping_id: "map-z" }],
      confirmed_model_id: "model-b" },
    { upstream_model: "new-alias", action: "unmatched", model_id: null, matches: [], confirmed_model_id: null },
  ],
  removals: [{ mapping_id: "map-missing", upstream_model: "gone-alias", enabled: true }],
};
const modelIds = new Set(["model-a", "model-b"]);

test("初始行不预选精确匹配，也不处理其他候选或已绑定行", () => {
  const rows = initialRows(preview);
  assert.deepEqual(rows.map((row) => row.action), ["skip", "skip", "skip", "skip", "skip"]);
  assert.equal(rows[0].model_id, "");
  assert.equal(rows[4].upstream_model, "gone-alias");
  assert.equal(rows[4].kind, "removed");
  assert.deepEqual(planSummary(rows), { bind: 0, update: 0, disable: 0, total: 0 });
  // 已绑定行默认 multiplierMode 为 keep，避免同步静默清空管理员设置的覆盖。
  assert.equal(rows[2].multiplierMode, "keep");
});

test("无论有无匹配线索都只能绑定现有模型，既有线路仅更新设置", () => {
  const rows = initialRows(preview);
  for (const row of [rows[0], rows[1], rows[3]]) {
    assert.deepEqual(actionOptions(row.kind).map((item) => item.value), ["skip", "bind"]);
  }
  assert.deepEqual(actionOptions(rows[2].kind).map((item) => item.value), ["skip", "update"]);
  assert.deepEqual(actionOptions(rows[4].kind).map((item) => item.value), ["skip", "disable"]);
  assert.equal(rows[1].action, "skip");
});

test("上游已移除的映射只能停用，且不携带改写身份的字段", () => {
  const rows = initialRows(preview);
  rows[4] = { ...rows[4], action: "disable" };
  const plan = buildSyncPlan(rows, modelIds);
  assert.deepEqual(plan.errors, []);
  const removal = plan.selections.find((item) => item.upstream_model === "gone-alias");
  assert.deepEqual(removal, { upstream_model: "gone-alias", action: "map", enabled: false });
});

test("拒绝空选择、未知模型、重复上游和不适用的同步处理", () => {
  assert.deepEqual(buildSyncPlan([], modelIds).errors,
    [{ upstream_model: "", message: "请至少选择一项要应用的处理" }]);
  const rows = initialRows(preview);
  assert.match(buildSyncPlan([{ ...rows[3], action: "create" }], modelIds).errors[0].message, /不适用/);
  assert.match(buildSyncPlan([{ ...rows[3], action: "bind", model_id: "unknown" }], modelIds).errors[0].message, /已有/);
  const bound = { ...rows[3], action: "bind", model_id: "model-b" };
  assert.match(buildSyncPlan([bound, { ...bound, upstream_model: " new-alias " }], modelIds).errors[0].message, /只能处理一次/);
  assert.deepEqual(buildSyncPlan([bound], modelIds).selections, [{ upstream_model: "new-alias", action: "map", model_id: "model-b" }]);
});

test("绑定歧义候选时必须显式选择标准模型", () => {
  const rows = initialRows(preview);
  rows[1] = { ...rows[1], action: "bind" };
  const missing = buildSyncPlan(rows, modelIds);
  assert.ok(missing.errors.some((item) => item.upstream_model === "ambiguous-alias"));

  rows[1] = { ...rows[1], model_id: "model-b" };
  const plan = buildSyncPlan(rows, modelIds);
  assert.deepEqual(plan.errors, []);
  const selection = plan.selections.find((item) => item.upstream_model === "ambiguous-alias");
  assert.equal(selection?.model_id, "model-b");
  assert.equal(selection?.action, "map");
});

test("已有映射不能改绑；合法更新只提交配置", () => {
  const row = initialRows(preview)[2];
  assert.match(buildSyncPlan([{ ...row, action: "bind", model_id: "model-a" }], modelIds).errors[0].message, /不适用/);
  assert.deepEqual(buildSyncPlan([{ ...row, action: "update", model_id: "model-a", priority: "120" }], modelIds).selections,
    [{ upstream_model: "known-alias", action: "map", priority: 120 }]);
});

test("目录回跳保留连接和上游 ID，只恢复未绑定目标，不写入或改绑", () => {
  const href = new URL(catalogBindingHref("a/b", "discover", " openai/gpt-qa+1 "), "https://site.test");
  assert.equal(href.pathname, "/admin/unified-models");
  assert.equal(href.searchParams.get("catalog"), "1");
  assert.equal(href.searchParams.get("catalog_query"), "openai/gpt-qa+1");
  const returnUrl = new URL(href.searchParams.get("return_to"), href.origin);
  assert.equal(returnUrl.pathname, "/admin/model-connections/a%2Fb/models");
  assert.equal(returnUrl.searchParams.get("upstream_model"), "openai/gpt-qa+1");
  assert.equal(returnUrl.searchParams.get("binding"), "discover");
  const rows = initialRows(preview);
  assert.equal(restoreSyncSelection(rows, "new-alias", "unknown", modelIds), rows);
  assert.deepEqual(restoreSyncSelection(rows, "known-alias", "model-a", modelIds), rows);
  assert.equal(restoreSyncSelection(rows, "new-alias", "model-a", modelIds)[3].model_id, "model-a");
  assert.ok(duplicateUpstream(" exact-alias ", new Set(["exact-alias"])));
  assert.equal(duplicateUpstream("EXACT-ALIAS", new Set(["exact-alias"])), false);
});

test("成本倍率区分保持、继承与自定义，并拒绝越界值", () => {
  const base = { ...initialRows(preview)[0], action: "bind", model_id: "model-a" };

  assert.deepEqual(multiplierField({ ...base, multiplierMode: "keep" }), {});
  assert.deepEqual(multiplierField({ ...base, multiplierMode: "inherit" }), { value: null });
  assert.deepEqual(multiplierField({ ...base, multiplierMode: "custom", multiplier: "0" }), { value: "0" });
  assert.deepEqual(multiplierField({ ...base, multiplierMode: "custom", multiplier: "1.2500" }),
    { value: "1.2500" });
  assert.ok(multiplierField({ ...base, multiplierMode: "custom", multiplier: "" }).error);
  assert.ok(multiplierField({ ...base, multiplierMode: "custom", multiplier: "1000.1" }).error);
  assert.ok(multiplierField({ ...base, multiplierMode: "custom", multiplier: "1.23456" }).error);

  // 显式 0 与省略是两种语义，提交后必须保持字符串而不是数字。
  const zero = buildSyncPlan([{ ...base, multiplierMode: "custom", multiplier: "0" }], modelIds);
  assert.equal(zero.selections[0].multiplier_override, "0");
  const keep = buildSyncPlan([base], modelIds);
  assert.equal("multiplier_override" in keep.selections[0], false);
});

test("优先级空表示保持，非整数与越界被拒绝", () => {
  assert.deepEqual(priorityField(""), {});
  assert.deepEqual(priorityField("125"), { value: 125 });
  assert.deepEqual(priorityField("-100000"), { value: -100000 });
  assert.ok(priorityField("1.5").error);
  assert.ok(priorityField("100001").error);
  assert.ok(priorityField("abc").error);
});

test("启用状态只有明确选择才进入请求", () => {
  const base = initialRows(preview)[2];
  assert.equal(enableValue({ ...base, enableMode: "keep" }), undefined);
  assert.equal(enableValue({ ...base, enableMode: "on" }), true);
  assert.equal(enableValue({ ...base, enableMode: "off" }), false);
  const created = { ...initialRows(preview)[3], action: "bind", model_id: "model-a" };
  assert.equal(enableValue({ ...created, enableMode: "keep" }), undefined);
  assert.equal(enableValue({ ...created, enableMode: "on" }), true);
  assert.equal(enableValue({ ...created, enableMode: "off" }), false);
});

test("预览计数按候选事实统计", () => {
  assert.deepEqual(previewCounts(preview), { existing: 1, match: 1, ambiguous: 1, unmatched: 1, removals: 1 });
});

const mapping = {
  id: "map-1", connection_id: "conn-1", connection_version: 4, connection_name: "主线路",
  model_id: "model-a", model_name: "标准 A", name: "线路 A", model: "upstream-a",
  enabled: false, published: true, priority: 100, multiplier_override: null,
  effective_multiplier: "1", capabilities: null, effective_capabilities: ["chat"],
  embedding_revision: null, embedding_dimension: null, available: false,
  unavailable_reason: "model_disabled", version: 2,
};

test("修改视频线路优先级时保留专属协议，允许切回标准请求", () => {
  const saved = { ...mapping, effective_capabilities: ["video_generation"],
    technical_parameters: { video_protocol: "dragonapi_minimax_h3" } };
  const draft = { ...draftOf(saved), priority: "15" };
  const write = mappingPayload(draft, readbackOf(saved), 2);
  assert.equal(write.technical_parameters.video_protocol, "dragonapi_minimax_h3");
  const reset = mappingPayload({ ...draft, video_protocol: "openai_videos" }, readbackOf(saved), 2);
  assert.equal(reset.technical_parameters.video_protocol, "openai_videos");
});

test("检索协议保留线路覆盖，恢复继承时提交空值而非生效值", () => {
  const enabled = { ...draftOf(mapping), enabled: true };
  assert.match(draftError(enabled, []), /至少一项能力/);
  assert.match(draftError(enabled, ["embedding"]), /向量空间版本和向量维度/);
  const saved = { ...mapping, embedding_protocol: "bailian_embeddings", rerank_protocol: "bailian_rerank" };
  const draft = draftOf(saved);
  const write = mappingPayload(draft, readbackOf(saved), 2);
  assert.equal(write.embedding_protocol, "bailian_embeddings");
  assert.equal(write.rerank_protocol, "bailian_rerank");
  const reset = mappingPayload({ ...draft, rerank_protocol: "" }, readbackOf(saved), 2);
  assert.equal(reset.rerank_protocol, null);
  assert.equal(reset.embedding_protocol, "bailian_embeddings");
});

test("映射草稿保留读回字段，整体覆盖语义不被削弱", () => {
  const draft = draftOf(mapping);
  assert.deepEqual(draft, {
    name: "线路 A", model: "upstream-a", enabled: false, published: true, priority: "100",
    multiplier: "", capabilities: [], limits: limitDraftOf(), thinking: automaticThinking,
    image_config: {
      protocol: "openai_images", generate: false, edit: false, max_count: 1, max_references: 1,
      default_size: "1024x1024", default_quality: "standard", specs: [],
    },
    embedding_revision: "", embedding_dimension: "", embedding_protocol: "", rerank_protocol: "",
  });

  const readback = readbackOf({ ...mapping, chat_protocol: "responses", supports_images: false });
  assert.equal(readback.connection_version, 4);
  assert.equal(readback.chat_protocol, "responses");
  assert.equal(readback.supports_chat, true);
  assert.deepEqual(readback.originalThinking, automaticThinking);

  const payload = mappingPayload(draft, readback, 2);
  assert.equal(payload.version, 2);
  assert.equal(payload.multiplier_override, null);
  assert.equal(payload.capabilities, null);
  assert.deepEqual(payload.technical_parameters, {});
  assert.equal(payload.chat_protocol, "responses");
  assert.equal("supports_images" in payload, false);
  assert.equal("context_capacity" in payload, false);
  assert.equal("max_output_tokens" in payload, false);
  assert.ok(payload.image_config);
  assert.equal("thinking" in payload, false);
});

test("手动绑定不写旧开关、不覆盖连接协议，发现绑定同样不指定模态限制", () => {
  const newLine = { ...mapping, id: "", chat_protocol: "chat_completions", supports_images: false };
  const payload = mappingPayload(draftOf(newLine), readbackOf(newLine), 0);
  assert.equal("chat_protocol" in payload, false);
  assert.equal("supports_images" in payload, false);
  assert.equal("thinking" in payload, false);
  assert.deepEqual(payload.technical_parameters, {});
  const row = { ...initialRows(preview)[3], action: "bind", model_id: "model-a" };
  assert.deepEqual(buildSyncPlan([row], modelIds).selections,
    [{ upstream_model: "new-alias", action: "map", model_id: "model-a" }]);
});

const inheritedThinking = {
  ...emptyThinking, kind: "effort", adapter: "openai",
  options: ["low", "medium", "high", "xhigh", "max"].map((value) => ({ id: value, label: value, value })),
};

test("新增或普通编辑保持自动，不能将解析出的五档写成线路覆盖", () => {
  const automatic = { ...mapping, thinking: emptyThinking, effective_thinking: inheritedThinking, thinking_source: "inherited" };
  const draft = draftOf(automatic);
  assert.deepEqual(draft.thinking, automaticThinking);
  const payload = mappingPayload({ ...draft, name: "另一个名字" }, readbackOf(automatic), 3);
  assert.equal("thinking" in payload, false);
  assert.equal(thinkingSummary(automatic.effective_thinking, automatic.thinking_source), "默认跟随供应商");
  const candidate = manualThinking(automatic.effective_thinking);
  assert.deepEqual(candidate.config.options.map((item) => item.value), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(candidate.config.default_option_id, null);
});

test("只提交实际改过的手动配置；恢复自动用 null，raw 与生效配置不可互换", () => {
  const manual = { ...inheritedThinking, default_option_id: "high" };
  const existing = { ...mapping, thinking: manual, effective_thinking: { ...emptyThinking, kind: "unsupported" }, thinking_source: "restricted" };
  const draft = draftOf(existing);
  assert.equal(draft.thinking.config.default_option_id, "high");
  const write = (thinking) => mappingPayload({ ...draft, thinking }, readbackOf(existing), 3);
  assert.equal("thinking" in write(structuredClone(draft.thinking)), false);
  assert.equal(write(automaticThinking).thinking, null);
  assert.equal(write({ mode: "manual", config: { ...manual, default_option_id: "xhigh" } }).thinking.default_option_id, "xhigh");
  assert.equal(write({ mode: "manual", config: { ...manual, default_option_id: null } }).thinking.default_option_id, null);
  assert.equal(thinkingSummary(existing.effective_thinking, existing.thinking_source), "已禁用思考");
  assert.match(thinkingSummary(manual, "manual"), /默认 high/);
});

test("区分固定思考、不支持和供应商默认，并按协议校验手动配置", () => {
  assert.equal(thinkingSummary(emptyThinking, "provider_default"), "跟随供应商（无已确认的可选档位）");
  assert.equal(thinkingSummary(emptyThinking, "unconfigured"), "未确认思考能力");
  assert.match(thinkingSummary({ ...emptyThinking, kind: "fixed" }, "manual"), /固定思考/);
  assert.equal(thinkingSummary({ ...emptyThinking, kind: "unsupported" }, "manual"), "不支持思考");
  assert.deepEqual(thinkingAdapters("responses"), ["openai"]);
  assert.deepEqual(thinkingAdapters("anthropic"), ["anthropic"]);
  assert.deepEqual(thinkingAdapters("gemini"), ["gemini"]);
  const draft = manualThinking(inheritedThinking);
  assert.equal(changedThinkingError(draft, automaticThinking, "responses", false, inheritedThinking), "");
  assert.match(changedThinkingError(draft, automaticThinking, "anthropic", false), /协议不兼容/);
  assert.match(changedThinkingError(draft, automaticThinking, "responses", true), /已禁用思考/);
  draft.config.options.push({ id: "minimal", label: "最少", value: "minimal" });
  assert.match(changedThinkingError(draft, automaticThinking, "responses", false, inheritedThinking), /已确认的思考档位/);
  assert.equal(changedThinkingError(draft, thinkingDraftOf({ thinking: draft.config }), "responses", true, inheritedThinking), "");
});

test("Astra Chat Completions 草稿不误报工具或温度支持，Responses 尊重声明", () => {
  const astra = "openai/gpt-6.3-astra";
  const standard = { supports_tools: true, supports_temperature: true };
  const preview = (protocol, model) => previewLineLimits(standard, {}, isAstraChatCompletions(protocol, model));
  assert.deepEqual(preview("chat_completions", astra), { supports_tools: false, supports_temperature: false });
  assert.deepEqual(preview("responses", astra), standard);
  assert.deepEqual(preview("chat_completions", "other/gpt-6.3-astra"), standard);
});

test("已声明输入的模型不受旧图片默认 false 压制；未知时保留旧 true 兼容", () => {
  const base = { standard: { input_modalities: ["text", "image", "pdf", "audio"] }, line: {}, protocol: "responses" };
  assert.deepEqual(previewChatInputs(base), ["text", "image", "pdf", "audio"]);
  assert.deepEqual(previewChatInputs({ ...base, standard: {}, legacyImage: true }), ["text", "image"]);
  assert.deepEqual(previewChatInputs({ ...base, standard: {} }), ["text"]);
  assert.deepEqual(previewChatInputs({ ...base, standard: {}, line: { input_modalities: ["text", "pdf"] } }), ["text", "pdf"]);
  assert.deepEqual(previewChatInputs({ ...base, standard: { input_modalities: [] }, legacyImage: true }), []);
});

test("线路与模型均可禁用附件；线路只收窄已声明的输入，不把空数组误读为继承", () => {
  const standard = { input_modalities: ["text", "image", "pdf"] };
  const base = { standard, line: { input_modalities: ["text", "pdf", "audio"] }, protocol: "gemini" };
  assert.deepEqual(previewChatInputs(base), ["text", "pdf"]);
  assert.deepEqual(previewChatInputs({ ...base, line: { ...base.line, supports_attachments: false } }), ["text"]);
  assert.deepEqual(previewChatInputs({ ...base, standard: { ...standard, supports_attachments: false },
    line: { supports_attachments: true } }), ["text"]);
  const line = { input_modalities: [], output_modalities: [], supports_attachments: false };
  const existing = { ...mapping, technical_parameters: line, supports_images: true };
  const payload = mappingPayload(draftOf(existing), readbackOf(existing), 3);
  assert.deepEqual(payload.technical_parameters, line);
  assert.deepEqual(previewChatInputs({ ...base, line: payload.technical_parameters }), []);
});

test("协议矩阵区分图片理解、原生 PDF 和音频，只按规范 ID 限制 Astra 音频", () => {
  const base = { standard: { input_modalities: ["text", "image", "pdf", "audio", "video"] }, line: {} };
  assert.deepEqual(previewChatInputs({ ...base, protocol: "anthropic" }), ["text", "image", "pdf"]);
  assert.deepEqual(previewChatInputs({ ...base, protocol: "chat_completions", canonicalModelId: "openai/gpt-6.3-astra" }),
    ["text", "image", "pdf"]);
  assert.deepEqual(previewChatInputs({ ...base, protocol: "responses", canonicalModelId: "openai/gpt-6.3-astra" }),
    ["text", "image", "pdf", "audio"]);
  assert.deepEqual(previewChatInputs({ ...base, protocol: "chat_completions", canonicalModelId: "other/gpt-6.3-astra" }),
    ["text", "image", "pdf", "audio"]);
  assert.equal(lineChatProtocol("gemini"), "gemini");
  assert.equal(lineChatProtocol("openai_images"), "chat_completions");
  assert.equal(chatInputsText(undefined), "未返回");
  assert.equal(chatInputsText([]), "无可用输入");
  assert.equal(chatInputsText(["pdf", "image", "text", "audio"]), "文本、图片理解、原生 PDF、音频");
  assert.equal(draftError(draftOf(mapping), ["chat"], base.standard), "");
});

test("已保存线路显示服务端输入能力，不把旧图片开关或生图配置当作对话输入", () => {
  const source = (relative) => readFileSync(new URL(relative, import.meta.url), "utf8");
  const models = source("../features/models/providers/supplier-models.tsx") +
    source("../features/models/providers/supplier-mapping-dialog.tsx");
  assert.match(models, /chatInputsText\(mapping\.effective_technical_parameters\?\.input_modalities\)/);
  assert.match(models, /inputsUnchanged \? saved\?\.input_modalities/);
  assert.match(models, /保存后预计支持的对话输入/);
  assert.match(models, /<h3>图片生成与编辑<\/h3>/);
  assert.doesNotMatch(source("../features/models/model-config-fields.tsx"), /supports_images|支持图片输入/);
  assert.doesNotMatch(source("../features/models/model-provider-panel.tsx"), /supports_images/);
});

test("映射提交把显式能力与自定义倍率原样发送", () => {
  const readback = readbackOf({ ...mapping, multiplier_override: "0.8" });
  const payload = mappingPayload({
    ...draftOf(mapping), multiplier: "0", capabilities: ["embedding", "chat"],
    model: "invalid-mutation", limits: limitDraftOf({ context_window: 128000, max_output_tokens: 32000 }),
  }, readback, 5);
  assert.equal(payload.multiplier_override, "0");
  assert.deepEqual(payload.capabilities, ["chat", "embedding"]);
  assert.equal(payload.model, "upstream-a");
  assert.equal(payload.model_id, "model-a");
  assert.deepEqual(payload.technical_parameters, { context_window: 128000, max_output_tokens: 32000 });
});

test("映射校验覆盖名称、优先级、倍率、能力收窄与容量余量", () => {
  const draft = draftOf(mapping);
  assert.equal(draftError(draft, ["chat"]), "");
  assert.match(draftError({ ...draft, name: " " }, ["chat"]), /显示名称/);
  assert.match(draftError({ ...draft, model: "" }, ["chat"]), /上游模型 ID/);
  assert.match(draftError({ ...draft, priority: "x" }, ["chat"]), /整数/);
  assert.match(draftError({ ...draft, multiplier: "1.23456" }, ["chat"]), /成本倍率/);
  assert.match(draftError({ ...draft, capabilities: ["rerank"] }, ["chat"]), /能力范围/);
  assert.equal(draftError({ ...draft, limits: limitDraftOf({ context_window: 1000 }) }, ["chat"]), "");
  assert.match(draftError({ ...draft, limits: limitDraftOf({ context_window: 1000 }) }, ["chat"], { max_output_tokens: 950 }),
    /安全余量/);
});

test("容量字段空串表示未设置，非数字被拒绝", () => {
  assert.deepEqual(capacityValue(""), { value: null });
  assert.deepEqual(capacityValue("1024"), { value: 1024 });
  assert.ok(capacityValue("-1").error);
  assert.ok(capacityValue("0").error);
  assert.ok(capacityValue("2147483648").error);
  assert.ok(capacityValue("1e3").error);
});

test("线路限制取交集和较小上限，未知、显式 false 与无共同模态不同", () => {
  const standard = { context_window: 64000, max_input_tokens: 32000, max_output_tokens: 8000,
    input_modalities: ["text", "image"], output_modalities: ["text"], supports_reasoning: false };
  const line = { context_window: 128000, max_input_tokens: 16000, input_modalities: ["audio", "image"],
    output_modalities: ["audio"], supports_reasoning: true, supports_temperature: false };
  const effective = resolveLineLimits(standard, line);
  assert.deepEqual(effective, { context_window: 64000, max_input_tokens: 16000, max_output_tokens: 8000,
    input_modalities: ["image"], output_modalities: [], supports_reasoning: false, supports_temperature: false });
  assert.equal(limitText(effective.output_modalities), "无共同模态");
  assert.equal(limitText(effective.supports_reasoning), "不支持");
  assert.equal(limitText(effective.supports_attachments), "未声明");
  assert.match(lineLimitError(limitDraftOf(line), standard, "openai_reasoning"), /思考适配器/);
  assert.deepEqual(parseLimits(limitDraftOf(line)).parameters, line);
  assert.match(parseLimits({ ...limitDraftOf(), input_modalities: "text,text" }).error, /不能重复/);
  assert.match(parseLimits(limitDraftOf({ context_window: 200, max_input_tokens: 201 })).error, /不能大于/);
});

test("存量线路限制转写不会在编辑时丢失，清空后只继承标准模型", () => {
  const legacy = { ...mapping, context_capacity: 64000, max_output_tokens: 16000, technical_parameters: { supports_tools: false } };
  const legacyDraft = draftOf(legacy);
  assert.deepEqual(mappingPayload(legacyDraft, readbackOf(legacy), 3).technical_parameters,
    { context_window: 64000, max_output_tokens: 16000, supports_tools: false });
  assert.deepEqual(mappingPayload({ ...legacyDraft, limits: limitDraftOf() }, readbackOf(legacy), 3).technical_parameters, {});
});

test("没有可用能力时不提供付费诊断", () => {
  assert.equal(probeBlockedReason(undefined), "映射尚未加载");
  assert.match(probeBlockedReason({ ...mapping, effective_capabilities: [] }), /至少一项能力/);
  assert.equal(probeBlockedReason({ ...mapping, effective_capabilities: ["chat"] }), "");
});

test("图片能力必须先配好协议与默认规格，才允许启用映射", () => {
  const draft = draftOf(mapping);
  // 标准模型声明了图片生成，但映射没有启用任何图片操作。
  assert.match(draftError(draft, ["chat", "image_generation"]), /至少启用图片生成或图片编辑/);

  const generating = {
    ...draft,
    image_config: { ...draft.image_config, generate: true, specs: [
      { operation: "generate", size: "1024x1024", quality: "high", credits_per_image: null, cost_per_image: null },
    ] },
  };
  // 缺少默认规格指向时后端会拒绝，界面必须提前拦住。
  assert.match(draftError(generating, ["chat", "image_generation"]), /默认规格/);

  const ready = {
    ...generating,
    image_config: { ...generating.image_config,
      defaults: { generate: { size: "1024x1024", quality: "high" } } },
  };
  assert.equal(draftError(ready, ["chat", "image_generation"]), "");
  const payload = mappingPayload(ready, readbackOf(mapping), 3);
  assert.equal(payload.image_config.generate, true);
  assert.deepEqual(payload.image_config.defaults, { generate: { size: "1024x1024", quality: "high" } });
  // 传输规格不得携带价格，避免与标准模型售价重复。
  assert.deepEqual(payload.image_config.specs.map((spec) => spec.credits_per_image), [null]);

  const editing = {
    ...draft,
    capabilities: ["image_edit"],
    image_config: { ...draft.image_config, generate: true, specs: [] },
  };
  assert.match(draftError(editing, ["image_generation", "image_edit"]), /图片编辑/);
});

test("图片协议细节与重复规格被拒绝", () => {
  const base = { ...draftOf(mapping).image_config, generate: true };
  assert.equal(imageConfigError({ ...base, specs: [] }), "");
  assert.match(imageConfigError({ ...base, specs: [], defaults: { generate: { size: "", quality: "high" } } }), /格式/);
  assert.match(imageConfigError({ ...base, protocol: "responses" }), /图片工具模型/);
  assert.match(imageConfigError({ ...base, protocol: "gemini", max_count: 2 }), /只能生成一张/);
  assert.match(imageConfigError({ ...base, specs: [
    { operation: "generate", size: "1024x1024", quality: "high", credits_per_image: null, cost_per_image: null },
    { operation: "generate", size: "1024x1024", quality: "high", credits_per_image: null, cost_per_image: null },
  ] }), /重复/);
  assert.match(imageConfigError({ ...base, specs: [
    { operation: "generate", size: "bad size!", quality: "high", credits_per_image: null, cost_per_image: null },
  ] }), /格式/);
  // 未启用任何图片操作时不需要协议配置。
  assert.equal(imageConfigError(draftOf(mapping).image_config), "");
});

test("向量空间两项成对出现，留空表示暂不提供向量化", () => {
  const draft = draftOf(mapping);
  // 两项同时留空允许保存，便于只为调整倍率/优先级而打开映射。
  assert.equal(draftError(draft, ["embedding"]), "");
  assert.match(draftError({ ...draft, embedding_revision: "space-v1" }, ["embedding"]), /同时填写/);
  assert.match(draftError({ ...draft, embedding_revision: "space-v1", embedding_dimension: "0" }, ["embedding"]),
    /1 到 65536/);
  assert.match(draftError({ ...draft, embedding_revision: "space-v1", embedding_dimension: "abc" }, ["embedding"]),
    /正整数/);
  assert.match(draftError({ ...draft, embedding_revision: "space-v1", embedding_dimension: "65537" }, ["embedding"]),
    /1 到 65536/);
  const ready = { ...draft, embedding_revision: "space-v1", embedding_dimension: "1024" };
  assert.equal(draftError(ready, ["embedding"]), "");
  const payload = mappingPayload(ready, readbackOf(mapping), 4);
  assert.equal(payload.embedding_revision, "space-v1");
  assert.equal(payload.embedding_dimension, 1024);

  // 不涉及向量能力时不携带这两项，避免改写其它配置。
  const chatOnly = mappingPayload(draft, readbackOf(mapping), 4);
  assert.equal("embedding_revision" in chatOnly, false);
  assert.equal("embedding_dimension" in chatOnly, false);
});

test("供应商侧文案把内部状态翻译成管理员可执行的说明", () => {
  assert.equal(protocolLabel("openai_embeddings"), "OpenAI Embeddings");
  assert.equal(protocolLabel("custom"), "自定义兼容接口");
  assert.equal(protocolLabel(null), "未设置");
  assert.equal(platformLabel("bailian"), "阿里云百炼");
  assert.equal(mappingAvailabilityLabel(null), "可用");
  assert.equal(mappingAvailabilityLabel("pricing_unconfigured"), "价格待配置");
  assert.equal(candidateActionLabel("ambiguous"), "需要人工确认");
  assert.equal(matchSourceLabel("cross_connection_alias"), "其他连接的同名别名（只是线索）");
  assert.equal(conflictLabel("mapping_identity_conflict"), "该上游模型 ID 已绑定其他标准模型，不可更换");
  assert.equal(trimDecimal("0.8000"), "0.8");
  assert.equal(trimDecimal("1000"), "1000");
  assert.equal(costMultiplierText(null, "1"), "继承默认（1×）");
  assert.equal(costMultiplierText("0", "0"), "自定义 0×");
});
test("删除文案不把历史引用说成永久无法删除，也不解释内部实现", () => {
  const connectionForm = readFileSync(new URL("../features/models/providers/supplier-connection-form.tsx", import.meta.url), "utf8");
  const models = readFileSync(new URL("../features/models/providers/supplier-models.tsx", import.meta.url), "utf8") +
    readFileSync(new URL("../features/models/providers/supplier-removal-dialog.tsx", import.meta.url), "utf8");
  const copy = `${connectionForm}\n${models}`;
  // 已终止的图片/思考记录不再拦截移除，不能再说供应商永远删不掉。
  assert.equal(copy.includes("仍被历史任务引用"), false);
  assert.equal(copy.includes("此时供应商只能保持停用"), false);
  // 面向管理员只给事实与下一步，不解释后端内部语义。
  assert.equal(copy.includes("本来就不会承接调用"), false);
  assert.equal(copy.includes("与停用不是同一回事"), false);
  assert.equal(copy.includes("停用不能代替删除"), false);
  // 依赖不再用「去停用」绕开，而是走预览确认。
  assert.equal(models.includes("去停用"), false);
  assert.equal(models.includes("setEditing(target)"), false);
  // 连接页仍保留「先逐条移除再删空供应商」的指引。
  assert.ok(connectionForm.includes("逐个移除"));
});

test("移除影响说明不夸大后果，也不承诺自动接管", () => {
  // 清空默认偏好不等于替账号保存新的默认模型。
  assert.doesNotMatch(impactEffect("account_default"), /站点默认|接管/);
  assert.match(impactEffect("account_default"), /清空/);
  // 默认指向只清空，不自动挑选替代。
  for (const code of ["site_default", "image_generate_default", "image_edit_default"]) {
    assert.match(impactEffect(code), /清空/);
    assert.doesNotMatch(impactEffect(code), /自动/);
  }
  assert.match(impactEffect("legacy_prices"), /不会被改动/);
  // legacy_prices 属于「处理」而非「解除」：确认文案不能承诺解除它。
  const modelsSource = readFileSync(new URL("../features/models/providers/supplier-removal-dialog.tsx", import.meta.url), "utf8");
  assert.equal(modelsSource.includes("我确认解除以上"), false);
  assert.ok(modelsSource.includes("移除会一并处理"));
  // 未知代码不给具体承诺。
  assert.equal(impactEffect("brand_new_code"), "相关配置会被一并处理");
});

test("移除弹窗的可点控件满足窄屏触控尺寸", () => {
  const css = readFileSync(new URL("../features/models/providers/supplier-admin.css", import.meta.url), "utf8");
  const summaryRule = css.match(/\.supplier-removal-clues summary\s*\{[^}]*\}/)?.[0] ?? "";
  // docs/ui-ux-spec.md：移动端触控目标至少 44px。
  assert.match(summaryRule, /min-height:\s*44px/);
  // 折叠线索是交互控件，必须保留可点提示。
  assert.match(summaryRule, /cursor:\s*pointer/);
});

test("移除预览按阻断与可解除影响决定可执行性", () => {
  const clean = { version: 3, preview_token: "t", impacts: [], blockers: [], affected_accounts: 0 };
  const idle = removalReadiness(clean);
  assert.equal(idle.blocked, false);
  assert.equal(idle.needsConfirm, false);
  assert.equal(idle.impactTotal, 0);

  // 有可解除影响：必须显式确认，且要带令牌。
  const impacted = removalReadiness({ ...clean,
    impacts: [{ code: "account_default", count: 2 }, { code: "site_default", count: 1 }],
    affected_accounts: 2 });
  assert.equal(impacted.needsConfirm, true);
  assert.equal(impacted.impactTotal, 3);
  assert.equal(impacted.impactKinds, 2);
  assert.equal(impacted.accounts, 2);

  // 有阻断：不可移除，后端此时也不会发令牌。
  const blocked = removalReadiness({ ...clean, preview_token: null,
    impacts: [{ code: "workspace_binding", count: 4 }],
    blockers: [{ code: "ingestion_job", count: 3, library_ids: ["a", "b"] }] });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.needsConfirm, false);
  assert.equal(blocked.blockerTotal, 3);
});

test("阻断与影响文案给出可执行下一步而不是绕过入口", () => {
  assert.match(blockerAction("active_embedding_index"), /重建/);
  assert.match(blockerAction("ingestion_job"), /等待|取消/);
  assert.match(blockerAction("unresolved_dependency"), /核实/);
  assert.doesNotMatch(blockerAction("unresolved_dependency"), /强制|忽略|仍要移除/);
  for (const code of ["chat_execution", "image_task", "thinking_test", "paid_probe", "title_task", "billing_snapshot"]) {
    assert.match(blockerAction(code), /等待/);
    assert.ok(blockerLabel(code).length > 1);
  }
  // 未知代码也不能出现「仍要删除」这类绕过话术。
  assert.doesNotMatch(blockerAction("mystery"), /仍要|强制/);
  assert.equal(impactLabel("account_allowlist"), "其它配置");
});

test("移除请求按代号归属，旧响应不得落地到新线路", () => {
  const owner = createRequestOwner();
  const first = owner.begin();
  assert.equal(owner.owns(first), true);
  // 重新预览或换线路后，先前请求的响应必须被丢弃。
  const second = owner.begin();
  assert.equal(owner.owns(first), false);
  assert.equal(owner.owns(second), true);
  // 卸载后在途响应不落地。
  owner.dispose();
  assert.equal(owner.owns(second), false);
  assert.equal(isCurrentRequest(second, first), false);
  assert.equal(isCurrentRequest(second, second), true);
});

test("StrictMode 重复挂载后新预览仍能完成，旧响应不会串线", () => {
  // React StrictMode 与热更新会对同一实例先 setup 再 cleanup 再 setup；
  // 若 dispose 把守卫永久置死，重挂载后的预览会永远停在加载态。
  const owner = createRequestOwner();

  // 第一次挂载：发出预览 A，随后被模拟卸载清理。
  const previewA = owner.begin();
  owner.dispose();
  assert.equal(owner.owns(previewA), false, "卸载后旧预览响应必须作废");

  // 第二次挂载：同一实例必须还能登记并完成新请求。
  const previewB = owner.begin();
  assert.equal(owner.owns(previewB), true, "重挂载后的新预览必须能落地");

  // 期间返回的旧响应不得覆盖新请求。
  assert.equal(owner.owns(previewA), false);

  // 再次重新预览：只有最新一次有效。
  const previewC = owner.begin();
  assert.equal(owner.owns(previewB), false);
  assert.equal(owner.owns(previewC), true);

  // 反复卸载/挂载不会让守卫失去工作能力。
  for (let round = 0; round < 3; round += 1) {
    owner.dispose();
    const next = owner.begin();
    assert.equal(owner.owns(next), true, `第 ${round + 1} 轮重挂载后仍可完成请求`);
  }
});

test("移除冲突一律要求重新预览而不是沿用旧结果", () => {
  assert.equal(shouldRepreview(409), true);
  assert.equal(shouldRepreview(500), false);
  assert.equal(shouldRepreview(204), false);
});

test("问答默认候选只纳入对话线路并按优先级降序稳定排序", () => {
  const lines = [
    { name: "乙线路", priority: 50, effective_capabilities: ["chat"] },
    { name: "甲线路", priority: 200, effective_capabilities: ["chat", "embedding"] },
    { name: "仅向量", priority: 999, effective_capabilities: ["embedding"] },
    { name: "丙线路", priority: 50, effective_capabilities: null },
    { name: "丁线路", priority: 120, effective_capabilities: [] },
  ];
  const candidates = chatDefaultCandidates(lines);
  // 只保留声明对话能力的线路：仅向量、能力为 null/空的都不进入候选。
  assert.deepEqual(candidates.map((item) => item.name), ["甲线路", "乙线路"]);
  // 同优先级按名称排序，保证稳定顺序。
  assert.equal(chatDefaultCandidates([
    { name: "zz", priority: 10, effective_capabilities: ["chat"] },
    { name: "aa", priority: 10, effective_capabilities: ["chat"] },
  ]).map((item) => item.name).join(","), "aa,zz");
});

test("默认模型页与供应商页文案不把站点默认说成用户个人默认", () => {
  const board = readFileSync(new URL("../features/models/providers/default-models-board.tsx", import.meta.url), "utf8");
  // 站点默认只影响无单独设置的账号，不承诺覆盖用户个人默认。
  assert.match(board, /站点级默认/);
  assert.doesNotMatch(board, /用户的默认会被覆盖|个人默认会被覆盖/);
  // 图片默认模型统一入口，供应商页只保留指向入口的链接，不重复维护。
  const catalog = readFileSync(new URL("../features/models/providers/supplier-catalog.tsx", import.meta.url), "utf8");
  assert.equal(catalog.includes("<ImageModelSettings"), false);
  assert.ok(catalog.includes("默认模型"));
});

test("旧模型入口迁移桥按映射语义定位，不混淆连接与映射 ID", () => {
  const detail = readFileSync(new URL("../app/admin/models/[id]/page.tsx", import.meta.url), "utf8");
  const list = readFileSync(new URL("../app/admin/models/page.tsx", import.meta.url), "utf8");
  const newPage = readFileSync(new URL("../app/admin/models/new/page.tsx", import.meta.url), "utf8");
  // 列表与新建直接跳到供应商入口。
  assert.ok(list.includes("redirect(\"/admin/model-connections\")"));
  assert.ok(newPage.includes("redirect(\"/admin/model-connections/new\")"));
  // 映射详情先读映射再定位，价格深链进标准模型定价，其余进线路页且带 mapping_id。
  assert.ok(detail.includes("/site/admin/model-mappings/"));
  assert.ok(detail.includes("/admin/model-connections/${encodeURIComponent(detail.connection_id)}/models?mapping_id="));
  assert.ok(detail.includes("/admin/unified-models/${encodeURIComponent(detail.model_id)}/pricing"));
});

test("旧连接详情按 tab/models/add 真实语义分别落地，无参数不落到连接设置", () => {
  // 基线默认页签是模型列表：无参数与 tab=models 都必须落到上游模型列表。
  assert.equal(legacyConnectionTarget(undefined, undefined), "models");
  assert.equal(legacyConnectionTarget(null, null), "models");
  assert.equal(legacyConnectionTarget("", ""), "models");
  assert.equal(legacyConnectionTarget("models", null), "models");
  // 只有显式 tab=connection 才进连接设置。
  assert.equal(legacyConnectionTarget("connection", null), "connection");
  assert.equal(legacyConnectionTarget("connection", "1"), "connection");
  // add=1（含 tab=models&add=1）进列表并打开添加流程。
  assert.equal(legacyConnectionTarget(null, "1"), "add");
  assert.equal(legacyConnectionTarget("models", "1"), "add");
  // 重复参数取首个，不因数组形态误判。
  assert.equal(legacyConnectionTarget(["connection", "models"], null), "connection");
  assert.equal(legacyConnectionTarget(null, ["1", "0"]), "add");
  // 未知 tab 仍按基线默认落列表，不静默换成别的编辑面。
  assert.equal(legacyConnectionTarget("whatever", null), "models");

  // 拼出的路径使用连接 ID，且 add 保留到线路页参数。
  assert.equal(legacyConnectionHref("c-1", "connection"), "/admin/model-connections/c-1");
  assert.equal(legacyConnectionHref("c-1", "models"), "/admin/model-connections/c-1/models");
  assert.equal(legacyConnectionHref("c-1", "add"), "/admin/model-connections/c-1/models?add=1");
  assert.equal(legacyConnectionHref("a b/c", "models"), "/admin/model-connections/a%20b%2Fc/models");
});

test("线路页读取 mapping_id 定位，命中高亮并提示，未命中静默不处理", () => {
  const models = readFileSync(new URL("../features/models/providers/supplier-models.tsx", import.meta.url), "utf8");
  // 读取 mapping_id 定位参数。
  assert.match(models, /useSearchParams/);
  assert.match(models, /mapping_id/);
  // 命中后高亮并给弱提示，不自动打开编辑。
  assert.match(models, /data-highlight/);
  assert.match(models, /已从模型详情定位到线路/);
  // 目标不在当前连接时静默，不报错、不假装成功。
  assert.equal(models.includes("setError(`无法定位到线路"), false);
  // 列表行晚于 effect 挂载（连接与标准模型目录分页加载完才渲染），
  // 必须按帧重试直到目标行真的在文档里，否则非首屏线路只提示不滚动。
  assert.match(models, /isConnected/);
  assert.match(models, /requestAnimationFrame/);
  assert.match(models, /cancelAnimationFrame/);
  // 尊重减少动效：不做平滑滚动。
  assert.match(models, /prefers-reduced-motion/);
});

test("旧 add=1 落到线路页并打开真实添加流程，关闭后清掉瞬时参数", () => {
  const models = readFileSync(new URL("../features/models/providers/supplier-models.tsx", import.meta.url), "utf8");
  assert.match(models, /location\.get\("add"\) === "1"/);
  // 打开的是真实流程（发现并同步），不是空弹窗。
  assert.match(models, /setSyncOpen\(true\)/);
  // 连接就绪后才打开，避免在空数据上弹窗。
  assert.match(models, /!connection\.data/);
  // 关闭后清掉 add 参数，刷新不会反复弹窗。
  assert.match(models, /router\.replace\(\`\$\{PAGE\}\/\$\{encodeURIComponent\(id\)\}\/models/);
});
