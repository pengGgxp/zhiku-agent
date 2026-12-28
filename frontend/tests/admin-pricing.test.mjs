import assert from "node:assert/strict";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import test from "node:test";

// 价格与成本（task-97）：对照视图的口径文案与客户端对新字段的透传。
//
// 覆盖：不可比较时不报零、不虚构毛利；成本来源与倍率来源如实标注；
// 详情与预览的 pricing_comparison 原样透传；独立成本是独立写入。

// Next 支持省略扩展名；为原生 Node 测试解析这些模块的相对 .ts 导入。
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith(".") && !/\.[tj]sx?$/.test(specifier)) {
    try { return next(`${specifier}.ts`, context); } catch { /* 回退到默认解析 */ }
  }
  return next(specifier, context);
} });

test("音频混合计量保留免费项、区分未配置并按实际单位预览", async () => {
  const { pricingPayload, describePrice } = await import("../features/billing/pricing/pricing-draft.ts");
  const price = { unit: "spec", enabled: true, unit_size: 1, credits_per_unit: null, specs: [
    { key: "input:characters", unit_size: 10000, credits_per_unit: "1.25" },
    { key: "output:ms", unit_size: 60000, credits_per_unit: "0" },
  ] };
  const result = pricingPayload({ speech_synthesis: price, audio_edit: { ...price, specs: [] } }, "sale");
  assert.deepEqual(result.prices, { speech_synthesis: price });
  const preview = describePrice(result.prices.speech_synthesis);
  assert.match(preview, /输入字符 1\.25/);
  assert.match(preview, /输出时长 0.*分钟/);
  assert.doesNotMatch(preview, /张/);
});

test("按成本计算只回填对话各段草稿，不直接保存", async () => {
  const {
    CHAT_CALCULATOR_CAPABILITY,
    calculableSegment,
    calculatedUnitError,
    decimalText,
    validCalculatedPrice,
  } = await import("../features/billing/pricing/cost-calculator-mapping.ts");

  // 对话输入、输出与缓存各项使用后端定价能力标识。
  assert.deepEqual(CHAT_CALCULATOR_CAPABILITY, {
    input_tokens: "llm_input_tokens",
    cached_input_tokens: "llm_cached_input_tokens",
    cache_creation_input_tokens: "llm_cache_creation_input_tokens",
    cache_creation_5m_input_tokens: "llm_cache_creation_5m_input_tokens",
    cache_creation_1h_input_tokens: "llm_cache_creation_1h_input_tokens",
    output_tokens: "llm_output_tokens",
  });

  // 结果还原成十进制字符串，避免浮点指数写法污染草稿。
  assert.equal(decimalText(0.1), "0.1");
  assert.equal(decimalText(1.25), "1.25");
  assert.equal(decimalText(100), "100");
  assert.equal(decimalText(1.00005), "1.0001");
  assert.equal(decimalText(0), "0");
  assert.equal(decimalText(null), null);
  assert.equal(decimalText(Number.NaN), null);
  assert.equal(decimalText(Number.POSITIVE_INFINITY), null);
  // 极小值也保持普通十进制，不会出现 1e-7。
  assert.doesNotMatch(String(decimalText(1e-7)), /e/i);

  // 只有合法价格能进草稿：四位小数、正整数用量、不超上限。
  assert.equal(validCalculatedPrice("1.25", 1000), true);
  assert.equal(validCalculatedPrice("0", 1), true);
  assert.equal(validCalculatedPrice(null, 1000), false);
  assert.equal(validCalculatedPrice("1.25", 0), false);
  assert.equal(validCalculatedPrice("1.25", 1.5), false);
  assert.equal(validCalculatedPrice("1.25", 2_147_483_648), false);
  assert.equal(validCalculatedPrice("1.25000", 1000), false);

  // 对话段按 Token 计价都有可换算基准价；显式免费也允许改价，不按规格的行不提供。
  assert.equal(calculableSegment(undefined), true);
  assert.equal(calculableSegment({ unit: "tokens", unit_size: 1000, credits_per_unit: null, enabled: true }), true);
  assert.equal(calculableSegment({ unit: "tokens", unit_size: 1000, credits_per_unit: "0", enabled: true }), true);
  assert.equal(calculableSegment({ unit: "spec", unit_size: 1, credits_per_unit: null, enabled: true, specs: [] }), false);

  const tiered = { unit: "tokens", unit_size: 1000, credits_per_unit: "2", enabled: true,
    context_tiers: [{ above_tokens: 272000, credits_per_unit: "4" }] };
  assert.equal(calculatedUnitError(tiered, 1000), null);
  assert.match(calculatedUnitError(tiered, 1_000_000), /请使用原计价用量（1,000 Token）/);
  assert.equal(calculatedUnitError({ ...tiered, context_tiers: [] }, 1_000_000), null);
  assert.equal(calculatedUnitError(undefined, 1_000_000), null);
});

test("对照口径：不可比较时换算成本与毛利不报零、不虚构", async (t) => {
  const {
    comparisonStatusText,
    costSourceText,
    costMultiplierText,
    lineReasonText,
    quoteText,
  } = await import("../features/billing/pricing/pricing-comparison-labels.ts");

  // 不可比较的四种状态都有明确文案，不落到 0。
  assert.equal(comparisonStatusText("comparable"), "可比较");
  assert.equal(comparisonStatusText("sale_missing"), "售价缺失");
  assert.equal(comparisonStatusText("cost_missing"), "成本缺失");
  assert.equal(comparisonStatusText("unit_mismatch"), "单位不符");
  assert.equal(comparisonStatusText("spec_unsupported"), "规格不支持");

  // 成本来源如实标注，区分真实成本与回退。
  assert.equal(costSourceText("legacy_mapping_cost"), "旧映射成本");
  assert.equal(costSourceText("catalog_cost"), "标准独立成本");
  assert.equal(costSourceText("catalog_sale_base"), "按售价基准回退");
  assert.equal(costSourceText(null), "无独立成本");

  // 倍率来源：覆盖替代默认，旧成本倍率固定 1，不与默认相乘。
  assert.equal(costMultiplierText({ cost_source: "legacy_mapping_cost", cost_multiplier_source: "legacy_mapping_cost" }),
    "旧成本倍率固定 1");
  assert.equal(costMultiplierText({ cost_source: "catalog_cost", cost_multiplier: "1.2", cost_multiplier_source: "mapping_override" }),
    "覆盖倍率 1.2×");
  assert.equal(costMultiplierText({ cost_source: "catalog_cost", cost_multiplier: "0.8", cost_multiplier_source: "connection_default" }),
    "继承默认 0.8×");

  // 未就绪原因翻译成可执行提示。
  assert.equal(lineReasonText("pricing_unconfigured"), "先到价格与成本补全");
  assert.equal(lineReasonText("no_line"), "先绑定供应商线路");

  // 缺价报价显示「—」，不显示 0。
  assert.equal(quoteText(null), "—");
  assert.match(quoteText({ unit: "tokens", unit_size: 1000, credits_per_unit: "3" }), /^3 \/ .+Token/);
});

test("对照维度标题：对话带维度，图片与其余能力不堆叠", async () => {
  const { comparisonDimLabel, inheritanceText } = await import("../features/billing/pricing/pricing-comparison-labels.ts");
  const dim = (capability, dimension, spec_key = null) =>
    ({ capability, dimension, spec_key, spec_label: null, sale: null, lines: [] });
  assert.equal(comparisonDimLabel(dim("chat", "input_tokens")), "对话 · 输入 Token");
  assert.equal(comparisonDimLabel(dim("chat", "output_tokens")), "对话 · 输出 Token");
  assert.equal(comparisonDimLabel(dim("chat", "cache_creation_5m_input_tokens")), "对话 · 缓存创建 Token（5 分钟）");
  assert.equal(comparisonDimLabel(dim("chat", "cache_creation_1h_input_tokens")), "对话 · 缓存创建 Token（1 小时）");
  assert.equal(inheritanceText({ inherited_from: "cache_creation_input_tokens" }), "继承缓存创建 Token（默认）");
  assert.equal(inheritanceText({ credits_per_unit: "0" }), "");
  assert.equal(comparisonDimLabel(dim("embedding", null)), "向量化");
  assert.equal(comparisonDimLabel(dim("rerank", null)), "重排");
  assert.equal(comparisonDimLabel(dim("image_generation", null)), "图片生成");
});

const price = (unit, credits, unit_size = 1) => ({ unit, credits_per_unit: credits, unit_size, enabled: true });
const spec = (key, credits) => ({ key, label: "", unit_size: 1, credits_per_unit: credits });

test("售价、成本普通保存保留分档；省略与显式移除区别处理", async () => {
  const { describePrice, normalizePriceDraft, pricingPayload } = await import("../features/billing/pricing/pricing-draft.ts");
  const { chatPriceWithInheritance, contextTierLabel } = await import("../features/models/unified-types.ts");
  const tiers = [{ above_tokens: 272000, credits_per_unit: "16" }, { above_tokens: 0, credits_per_unit: "0.0000" }];
  const input = { ...price("tokens", "5", 1_000_000), context_tiers: tiers };
  const output = { ...price("tokens", "15", 1000), context_tiers: [] };
  const model = { chat: { input_tokens: input, output_tokens: output, cached_input_tokens: price("tokens", "0", 1_000_000) } };
  for (const side of ["sale", "cost"]) {
    const draft = normalizePriceDraft(model);
    const body = pricingPayload(draft, side).prices;
    assert.deepEqual(body.chat.input_tokens.context_tiers, [...tiers].reverse());
    assert.deepEqual(body.chat.output_tokens.context_tiers, []);
    assert.ok(!Object.hasOwn(body.chat.cached_input_tokens, "context_tiers"));
    assert.equal(body.chat.output_tokens.unit_size, 1000);
    assert.deepEqual(model.chat.input_tokens.context_tiers, tiers);
  }
  const { price: inherited } = chatPriceWithInheritance(model.chat, "cache_creation_5m_input_tokens");
  assert.equal(inherited, input);
  assert.match(contextTierLabel(272000), /总输入 > 272,000 Token/);
  assert.match(describePrice({ ...model.chat, cached_input_tokens: null }), /总输入 > 272,000 Token：16 \/ 每 1,000,000 Token/);

  const cost = (context_tiers, credits_per_unit = "3") => pricingPayload({ chat: {
    cache_creation_1h_input_tokens: { ...price("tokens", credits_per_unit, 1_000_000), context_tiers },
  } }, "cost");
  assert.match(cost([{ above_tokens: 10, credits_per_unit: "1" }], null).error, /先填写.*默认积分/);
  assert.match(cost([{ above_tokens: Number.NaN, credits_per_unit: "1" }]).error, /分档门槛/);
  assert.match(cost([{ above_tokens: 2147483648, credits_per_unit: "1" }]).error, /分档门槛/);
  assert.match(cost([{ above_tokens: 7, credits_per_unit: "0" }, { above_tokens: 7, credits_per_unit: "1" }]).error,
    /不重复/);
  assert.match(cost([{ above_tokens: 7, credits_per_unit: "0.00001" }]).error, /分档积分无效/);
  assert.match(cost(Array.from({ length: 33 }, (_, above_tokens) => ({ above_tokens, credits_per_unit: "0" }))).error,
    /最多可配置 32/);
});

test("手工售价和成本的空白 Token 行默认每百万，历史金额和单位不变", async () => {
  const { editablePrice, normalizePriceDraft, priceUnitPatch, pricingPayload } = await import("../features/billing/pricing/pricing-draft.ts");
  const { chatSegments } = await import("../features/models/unified-types.ts");
  const { chatCalculatorPolicy } = await import("../features/billing/pricing/cost-calculator-mapping.ts");
  const legacyAmount = price("tokens", "0.0375", 1000);
  const legacyZero = price("tokens", "0.0000", 1000);
  const empty = { ...price("tokens", null, 1000), enabled: false };
  const million = 1_000_000;
  const legacy = { chat: { input_tokens: legacyAmount, output_tokens: legacyZero, cache_creation_5m_input_tokens: empty },
    embedding: empty, rerank: price("requests", "9", 10), image_edit: price("images", "5", 2) };
  for (const side of ["sale", "cost"]) {
    const draft = normalizePriceDraft(legacy);
    for (const { key } of chatSegments) {
      const row = editablePrice("chat", draft.chat[key]);
      const expected = key === "input_tokens" || key === "output_tokens" ? 1000 : million;
      assert.equal(row.unit_size, expected, `${side} ${key}`);
      assert.equal(chatCalculatorPolicy(key, draft.chat[key], 2).unit_size, expected);
      const edited = { ...row, enabled: true, credits_per_unit: row.credits_per_unit ?? "2" };
      draft.chat[key] = edited;
    }
    assert.equal(editablePrice("embedding").unit_size, million);
    assert.equal(editablePrice("embedding", draft.embedding).unit_size, million);
    draft.embedding = { ...draft.embedding, enabled: true, credits_per_unit: "4" };
    const body = pricingPayload(draft, side).prices;
    assert.deepEqual(body.chat.input_tokens, legacyAmount);
    assert.deepEqual(body.chat.output_tokens, legacyZero);
    assert.equal(body.chat.cache_creation_5m_input_tokens.unit_size, million);
    assert.equal(body.embedding.unit_size, million);
    assert.deepEqual(body.rerank, legacy.rerank);
    assert.deepEqual(body.image_edit, legacy.image_edit);
    assert.equal(legacy.embedding.unit_size, 1000);
  }
  const blankRerank = editablePrice("rerank");
  assert.deepEqual(blankRerank, price("requests", null));
  const tokenPatch = priceUnitPatch(blankRerank, "tokens");
  assert.deepEqual(tokenPatch, { unit: "tokens", unit_size: million });
  assert.deepEqual(priceUnitPatch({ ...blankRerank, ...tokenPatch }, "requests"), { unit: "requests", unit_size: 1 });
  assert.equal(editablePrice("image_generation").unit_size, 1);
  assert.equal(editablePrice("image_edit").unit_size, 1);
  assert.deepEqual(priceUnitPatch(legacyZero, "requests"), { unit: "requests" });
  assert.equal(chatCalculatorPolicy("input_tokens", legacyAmount, 2).credits_per_unit, 0.0375);
  assert.equal(chatCalculatorPolicy("output_tokens", legacyZero, 2).credits_per_unit, 0);
  assert.equal(chatCalculatorPolicy("input_tokens", { ...empty, unit_size: 2000 }, 2).unit_size, 2000);
});

test("仅导入参数的模型可补公开价；回读只显示待用报价，不启用能力", async () => {
  const { canUpdatePublicPrices, inactiveBasePrices } = await import("../features/billing/pricing/pricing-draft.ts");
  const parametersOnly = { capabilities: [], prices: {}, technical_parameters: { context_window: 8192 },
    sources: [{ source: "models.dev", source_key: "test/chat", source_metadata: {} }] };
  assert.equal(canUpdatePublicPrices(parametersOnly), true);
  assert.equal(canUpdatePublicPrices({ ...parametersOnly, sources: [] }), false);
  const withPrice = { ...parametersOnly, prices: { chat: {
    input_tokens: price("tokens", "12", 1_000_000), output_tokens: price("tokens", "24", 1_000_000),
  } } };
  const rows = inactiveBasePrices(withPrice);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].capability, "chat");
  assert.match(rows[0].price, /输入 Token 12 \/ 每 1,000,000 Token/);
  assert.deepEqual(inactiveBasePrices({ ...withPrice, capabilities: ["chat"] }), []);
  assert.deepEqual(withPrice.capabilities, []);
});

test("生成售价、编辑售价、生成成本、编辑成本可独立双向切换并保存回读", async () => {
  const { normalizePriceDraft, pricingPayload, switchImageMode } = await import("../features/billing/pricing/pricing-draft.ts");
  const cases = [
    ["sale", "image_generation", "10.5", "1.1"], ["sale", "image_edit", "25", "0"],
    ["cost", "image_generation", "5", "4"], ["cost", "image_edit", "0", "3.25"],
  ];
  let state = {
    sale: { prices: normalizePriceDraft({ image_generation: { ...price("images", "10.5", 2), specs: [] },
      image_edit: price("images", "25", 2), embedding: price("tokens", "2", 1000) }), drafts: {} },
    cost: { prices: normalizePriceDraft({ image_generation: price("images", "5", 2),
      image_edit: price("images", "0", 2) }), drafts: {} },
  };
  for (const [side, capability, byImage, bySpec] of cases) {
    const otherSide = side === "sale" ? "cost" : "sale";
    const otherCap = capability === "image_generation" ? "image_edit" : "image_generation";
    const other = state[side].prices[otherCap];
    const untouched = state[otherSide];
    const initial = state[side];
    let active = switchImageMode(initial.prices, initial.drafts, capability, "spec");
    assert.deepEqual(active.prices[capability], { ...price("spec", null), specs: [] });
    assert.match(pricingPayload(active.prices, side).error, /1–100 个规格/);
    active.prices[capability] = { ...active.prices[capability], specs: [spec("1024x1024:standard", bySpec)] };
    active = switchImageMode(active.prices, active.drafts, capability, "images");
    assert.deepEqual(active.prices[capability], price("images", byImage, 2));
    assert.deepEqual(pricingPayload(active.prices, side).prices[capability], price("images", byImage, 2));
    active = switchImageMode(active.prices, active.drafts, capability, "spec");
    const submitted = pricingPayload(active.prices, side).prices;
    assert.deepEqual(submitted[capability], { ...price("spec", null), specs: [spec("1024x1024:standard", bySpec)] });
    assert.deepEqual(submitted[otherCap], other);
    assert.equal(state[otherSide], untouched);
    assert.equal(initial.prices[capability].credits_per_unit, byImage);
    state = { ...state, [side]: { prices: normalizePriceDraft(structuredClone(submitted)), drafts: {} } };

    // 服务端回读后的新会话从已保存方式继续，切回按张时须明确填写，而不会借用规格价。
    let readback = switchImageMode(state[side].prices, {}, capability, "images");
    assert.equal(readback.prices[capability].credits_per_unit, null);
    assert.match(pricingPayload(readback.prices, side).error, /请输入 0/);
    readback.prices[capability].credits_per_unit = byImage;
    assert.deepEqual(pricingPayload(readback.prices, side).prices[capability], price("images", byImage));
    readback = switchImageMode(readback.prices, readback.drafts, capability, "spec");
    assert.deepEqual(pricingPayload(readback.prices, side).prices[capability], submitted[capability]);
  }
  const initial = { embedding: price("tokens", "1", 1000) };
  const switched = switchImageMode(initial, {}, "image_generation", "spec");
  assert.deepEqual(switchImageMode(switched.prices, switched.drafts, "image_generation", "images").prices, initial);
});

test("图片规格校验阻止非法字段、重复或不完整规格；零合法", async () => {
  const { pricingPayload } = await import("../features/billing/pricing/pricing-draft.ts");
  const payload = (specs) => pricingPayload({ image_generation: { ...price("spec", "9", 50), specs } }, "sale");
  assert.ok(payload([spec("1024x1024", "1")]).error);
  assert.ok(payload([spec("1024x1024:standard", null)]).error);
  assert.ok(payload([spec("1024x1024:standard", "-1")]).error);
  assert.ok(payload([spec("1024x1024:standard", "1.00001")]).error);
  assert.ok(payload([spec("1024x1024:standard", "1"), spec(" 1024x1024:standard ", "0")]).error);
  assert.deepEqual(payload([spec(" 1024x1024:standard ", "0")]).prices.image_generation,
    { ...price("spec", null), specs: [spec("1024x1024:standard", "0")] });
  assert.deepEqual(pricingPayload({ image_edit: { ...price("images", "0"), specs: [spec("stale:key", "4")] } }, "cost").prices,
    { image_edit: price("images", "0") });
});

test("缓存售价和成本区分空值、显式零，按期限、默认、输入继承", async () => {
  const { describePrice, pricingPayload } = await import("../features/billing/pricing/pricing-draft.ts");
  const { chatPriceWithInheritance, modelReady, publicPriceRows, usageCapabilityLabel } = await import("../features/models/unified-types.ts");
  const input = price("tokens", "4", 1_000_000);
  const output = price("tokens", "8", 1_000_000);
  const zero = price("tokens", "0", 123);
  const chat = { input_tokens: input, output_tokens: output, cached_input_tokens: null,
    cache_creation_5m_input_tokens: price("tokens", null, 0), cache_creation_1h_input_tokens: zero };
  assert.deepEqual(pricingPayload({ chat }, "sale").prices,
    { chat: { input_tokens: input, output_tokens: output, cache_creation_1h_input_tokens: zero } });
  assert.deepEqual(chatPriceWithInheritance(chat, "cached_input_tokens"), { price: input, inheritedFrom: "input_tokens" });
  assert.deepEqual(chatPriceWithInheritance(chat, "cache_creation_5m_input_tokens"), { price: input, inheritedFrom: "input_tokens" });
  assert.deepEqual(chatPriceWithInheritance(chat, "cache_creation_1h_input_tokens"), { price: zero });
  const overridden = { ...chat, cache_creation_input_tokens: zero };
  assert.deepEqual(chatPriceWithInheritance(overridden, "cache_creation_5m_input_tokens"),
    { price: zero, inheritedFrom: "cache_creation_input_tokens" });
  assert.equal(modelReady({ capabilities: ["chat"], prices: { chat: { input_tokens: input, output_tokens: output } } }), true);
  const model = { capabilities: ["chat"], sales_multiplier: "1.5", prices: { chat: overridden } };
  const publicRows = publicPriceRows(model);
  assert.equal(publicRows.find((row) => row.key === "chat-cached_input_tokens").sale, "6");
  assert.equal(publicRows.find((row) => row.key === "chat-cache_creation_5m_input_tokens").sale, "0");
  assert.equal(usageCapabilityLabel("llm_cache_creation_1h_input_tokens"), "对话 · 缓存创建 Token（1 小时）");
  assert.match(describePrice(overridden), /缓存创建 Token（5 分钟） 0 \/ 每 123 Token（继承缓存创建 Token（默认））/);
  assert.match(pricingPayload({ chat: { cache_creation_1h_input_tokens: zero } }, "sale").error, /输入和输出/);
  assert.deepEqual(pricingPayload({ chat: { cache_creation_1h_input_tokens: zero } }, "cost").prices,
    { chat: { cache_creation_1h_input_tokens: zero } });
  assert.deepEqual(pricingPayload({ chat: { cache_creation_1h_input_tokens: null } }, "cost").prices, {});
});

test("客户端原样透传详情与预览的售价成本对照", async (t) => {
  const queue = [];
  const failures = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const expected = queue.shift();
    try {
      assert.ok(expected, `意外请求 ${req.method} ${req.url}`);
      const [method, url, body, status, result] = expected;
      assert.equal(req.method, method);
      assert.equal(req.url, url);
      if (body !== undefined) {
        assert.equal(req.headers["content-type"], "application/json");
        assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), body);
      }
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (error) {
      failures.push(error.message);
      t.diagnostic(error.stack);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "请求与契约不匹配" }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  process.env.NEXT_PUBLIC_API_URL = `http://127.0.0.1:${server.address().port}`;
  globalThis.window = { location: { protocol: "http:" }, setTimeout, clearTimeout, dispatchEvent() {} };
  t.after(() => hooks.deregister());
  const api = await import("../lib/unified-models/index.ts");
  const { setCsrfToken } = await import("../lib/http/api.ts");
  setCsrfToken("fixture-csrf");

  const catalog = "/site/admin/unified-models";
  const id = "fdaff759-2ce3-4143-b44b-d5edb040294e";
  const detail = `${catalog}/${id}`;
  const quote = (unit_size, credits_per_unit) => ({ unit: "tokens", unit_size, credits_per_unit });
  const tiers = [{ above_tokens: 272000, credits_per_unit: "3" }];
  const comparison = [{ capability: "chat", dimension: "input_tokens", spec_key: null, spec_label: null,
    sale: { ...quote(1000, "1.5"), context_tiers: tiers },
    lines: [{ mapping_id: "m1", connection_id: "c1", connection_name: "供应商甲", name: "线路甲",
      status: "ready", reason: null,
      current_sale: { unit: "tokens", unit_size: 1000, credits_per_unit: "1.2" }, current_sale_source: "legacy_mapping_sale",
      cost: { unit: "tokens", unit_size: 10000, credits_per_unit: "5" }, cost_source: "catalog_cost",
      cost_multiplier: "1", cost_multiplier_source: "connection_default",
      comparison_status: "comparable", cost_for_sale_unit: "0.5", gross_margin_credits: "1",
       cost_changes_on_apply: true, after_cost: quote(10000, "5"), after_gross_margin_credits: "1",
       context_tiers: [{ above_tokens: 272000, sale: quote(1000, "3"), current_sale: quote(1000, "1.2"),
         cost: quote(10000, "5"), after_cost: quote(10000, "6"), comparison_status: "comparable",
         cost_for_sale_unit: "0.5", gross_margin_credits: "2.5", after_gross_margin_credits: "2.4" }] }]}];
  const model = { id, name: "标准模型", capabilities: ["chat"], prices: {}, cost_prices: {},
    sales_multiplier: "1", version: 3, readiness: { status: "partial", line_count: 1, ready_line_count: 1,
      capabilities: [{ capability: "chat", status: "ready", reason: null, ready_line_count: 1 }] },
    lines: [{ mapping_id: "m1", connection_id: "c1", connection_name: "供应商甲", name: "线路甲",
      upstream_model: "chat-up", priority: 100, enabled: true, published: true, connection_enabled: true,
      capabilities: [{ capability: "chat", status: "ready", reason: null }] }],
    pricing_comparison: comparison };

  // 详情返回就绪、线路与对照，客户端原样透传，不丢字段、不改金额。
  queue.push(["GET", detail, undefined, 200, model]);
  const loaded = await api.getModel(id);
  assert.deepEqual(loaded.pricing_comparison, comparison);
  assert.equal(loaded.readiness.status, "partial");
  assert.equal(loaded.lines.length, 1);

  // 预览返回同一结构的试算，随预览一起透传。
  const draft = { version: 3, prices: { chat: { input_tokens: { ...price("tokens", "1.5", 1000), context_tiers: tiers },
    output_tokens: price("tokens", "2.5", 1000) } }, sales_multiplier: "1" };
  const preview = { preview_token: "b".repeat(64), items: [], legacy_conflicts: [], requires_confirmation: false,
    pricing_comparison: comparison };
  queue.push(["POST", `${detail}/price-preview`, draft, 200, preview]);
  const result = await api.previewModelPrices(id, draft);
  assert.deepEqual(result.pricing_comparison, comparison);
  assert.equal(result.requires_confirmation, false);

  // task-105 契约：无冲突（requires_confirmation:false）也必须带 preview_token 应用。
  // 编辑器始终回传令牌，因此成功；缺省令牌被后端拒绝（409），证明不可省略。
  const applied = { ...model, version: 4, sales_multiplier: "1" };
  queue.push(["POST", `${detail}/price-apply`,
    { ...draft, confirm_price_conflicts: false, preview_token: preview.preview_token }, 200, applied]);
  assert.equal((await api.applyModelPrices(id, {
    ...draft, confirm_price_conflicts: false, preview_token: preview.preview_token })).version, 4);
  queue.push(["POST", `${detail}/price-apply`,
    { ...draft, confirm_price_conflicts: false }, 409, { detail: "价格预览已失效，请重新预览后应用" }]);
  await assert.rejects(api.applyModelPrices(id, { ...draft, confirm_price_conflicts: false }),
    (error) => error instanceof api.ApiError && error.status === 409);

  // 独立成本仅写版本和成本；不会提交模型能力、标识或参数。
  const partialCost = { version: 4, cost_prices: { chat: {
    cache_creation_1h_input_tokens: { ...price("tokens", "0", 1000), context_tiers: [] } } } };
  queue.push(["PUT", detail, partialCost, 200, { ...applied, cost_prices: partialCost.cost_prices, version: 5 }]);
  assert.deepEqual((await api.updateModel(id, partialCost)).cost_prices, partialCost.cost_prices);

  assert.equal(failures.length, 0, `契约不匹配：${failures.join("；")}`);
});
