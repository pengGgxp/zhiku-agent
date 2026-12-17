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

test("按成本计算只回填对话三段草稿，不直接保存", async () => {
  const {
    CHAT_CALCULATOR_CAPABILITY,
    calculableSegment,
    decimalText,
    validCalculatedPrice,
  } = await import("../features/admin-pricing/cost-calculator-mapping.ts");

  // 三段映射到后端既有定价能力标识，不新造能力。
  assert.deepEqual(CHAT_CALCULATOR_CAPABILITY, {
    input_tokens: "llm_input_tokens",
    cached_input_tokens: "llm_cached_input_tokens",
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
});

test("对照口径：不可比较时换算成本与毛利不报零、不虚构", async (t) => {
  const {
    comparisonStatusText,
    costSourceText,
    costMultiplierText,
    lineReasonText,
    quoteText,
  } = await import("../features/admin-pricing/pricing-comparison-labels.ts");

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
  const { comparisonDimLabel } = await import("../features/admin-pricing/pricing-comparison-labels.ts");
  const dim = (capability, dimension, spec_key = null) =>
    ({ capability, dimension, spec_key, spec_label: null, sale: null, lines: [] });
  assert.equal(comparisonDimLabel(dim("chat", "input_tokens")), "对话 · 输入 Token");
  assert.equal(comparisonDimLabel(dim("chat", "output_tokens")), "对话 · 输出 Token");
  assert.equal(comparisonDimLabel(dim("embedding", null)), "向量化");
  assert.equal(comparisonDimLabel(dim("rerank", null)), "重排");
  assert.equal(comparisonDimLabel(dim("image_generation", null)), "图片生成");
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
  const { setCsrfToken } = await import("../app/api.ts");
  setCsrfToken("fixture-csrf");

  const catalog = "/site/admin/unified-models";
  const id = "fdaff759-2ce3-4143-b44b-d5edb040294e";
  const detail = `${catalog}/${id}`;
  const comparison = [{ capability: "chat", dimension: "input_tokens", spec_key: null, spec_label: null,
    sale: { unit: "tokens", unit_size: 1000, credits_per_unit: "1.5" },
    lines: [{ mapping_id: "m1", connection_id: "c1", connection_name: "供应商甲", name: "线路甲",
      status: "ready", reason: null,
      current_sale: { unit: "tokens", unit_size: 1000, credits_per_unit: "1.2" }, current_sale_source: "legacy_mapping_sale",
      cost: { unit: "tokens", unit_size: 10000, credits_per_unit: "5" }, cost_source: "catalog_cost",
      cost_multiplier: "1", cost_multiplier_source: "connection_default",
      comparison_status: "comparable", cost_for_sale_unit: "0.5", gross_margin_credits: "1",
      cost_changes_on_apply: false, after_cost: null, after_gross_margin_credits: null }]}];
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
  const draft = { version: 3, prices: {}, sales_multiplier: "1" };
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

  assert.equal(failures.length, 0, `契约不匹配：${failures.join("；")}`);
});
