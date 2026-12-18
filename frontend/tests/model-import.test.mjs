import assert from "node:assert/strict";
import test from "node:test";
import {
  batchSelections,
  cacheAgeText,
  fetchedAtText,
  formatDecimal,
  importReasonText,
  importSummary,
  isManualPricingWarning,
  previewPriceRows,
  selectable,
  selectableIds,
  sourceHealth,
  usdPriceText,
} from "../app/admin/pricing/model-import.ts";

const policy = (capability, credits_per_unit, unit_size = 1000) => ({
  capability, unit: "tokens", unit_size, credits_per_unit, enabled: true,
});
// 同步接口的 before/after 统一为 {policies:[...]} 对象。
const set = (...policies) => ({ policies });
const item = (modelId, action, extra = {}) => ({
  model_id: modelId, action, before: null, after: null, ...extra,
});

test("只有新增和更新可以被选中应用", () => {
  assert.equal(selectable(item("a", "new")), true);
  assert.equal(selectable(item("b", "updated")), true);
  assert.equal(selectable(item("c", "unchanged")), false);
  assert.equal(selectable(item("d", "skipped")), false);
  assert.deepEqual(selectableIds([item("a", "new"), item("b", "unchanged"),
    item("c", "updated"), item("d", "skipped")]), ["a", "c"]);
});

test("预览统计按动作分桶", () => {
  const summary = importSummary([
    item("a", "new"), item("b", "new"), item("c", "updated"),
    item("d", "unchanged"), item("e", "skipped"), item("f", "skipped"),
  ]);
  assert.deepEqual(summary, { total: 6, addable: 2, updatable: 1, unchanged: 1, skipped: 2 });
});

test("不可同步原因都有面向管理员的中文说明", () => {
  const reasons = ["missing_cost", "tiered_cost", "unsupported_unit",
    "missing_capability_price", "invalid_price", "precision_overflow",
    "alias_conflict", "version_conflict", "source_unavailable"];
  for (const reason of reasons) {
    const text = importReasonText(reason);
    assert.ok(text.length > 4, `${reason} 应有说明`);
    assert.doesNotMatch(text, /[a-z_]{6,}/, `${reason} 的说明不应泄露枚举名`);
  }
  assert.equal(importReasonText(null), "");
  assert.equal(importReasonText(undefined), "");
  // 未知原因不给裸枚举名。
  assert.equal(importReasonText("some_new_reason"), "暂不支持同步该模型");
});

test("手动定价是警告而不是阻断，仍可被显式选择覆盖", () => {
  const manual = item("a", "updated", { reason: "manual_pricing" });
  assert.equal(isManualPricingWarning(manual), true);
  assert.equal(selectable(manual), true, "警告项仍可勾选，但需用户明确选择");
  assert.match(importReasonText("manual_pricing"), /确认|手动/);
  assert.equal(isManualPricingWarning(item("b", "updated", { reason: "precision_overflow" })), false);
});

test("来源健康度区分失败、过期缓存与实时抓取", () => {
  const base = { url: "https://models.dev/api.json", version: "abc", fetched_at: null, cached: false, error: null };
  assert.equal(sourceHealth({ ...base }).tone, "muted");
  assert.match(sourceHealth({ ...base }).text, /最新/);
  assert.equal(sourceHealth({ ...base, error: "网络错误" }).tone, "error");
  assert.equal(sourceHealth({ ...base, cached: true, stale: true }).tone, "warning");
  assert.match(sourceHealth({ ...base, cached: true, stale: true }).text, /缓存/);
});

test("缓存年龄按量级给出可读文案", () => {
  assert.equal(cacheAgeText(0), "0 秒前");
  assert.equal(cacheAgeText(45), "45 秒前");
  assert.equal(cacheAgeText(120), "2 分钟前");
  assert.equal(cacheAgeText(7200), "2 小时前");
  assert.equal(cacheAgeText(172800), "2 天前");
  // 缺失或非法时不编造时长，交给调用方省略。
  assert.equal(cacheAgeText(null), "");
  assert.equal(cacheAgeText(undefined), "");
  assert.equal(cacheAgeText(-1), "");
});

test("抓取时间缺失时说明未知而不是 Invalid Date", () => {
  assert.equal(fetchedAtText(null), "未知");
  assert.equal(fetchedAtText(undefined), "未知");
  assert.equal(fetchedAtText("not-a-date"), "未知");
  assert.match(fetchedAtText("2026-12-12T10:00:00Z"), /\d/);
});

test("美元报价保留原始单位，不换算货币", () => {
  assert.equal(usdPriceText(0.3), "$0.3 / 百万 Token");
  assert.equal(usdPriceText(0), "$0 / 百万 Token");
  assert.equal(usdPriceText(15), "$15 / 百万 Token");
  assert.equal(usdPriceText(null), "—");
  assert.equal(usdPriceText(undefined), "—");
  // 不出现人民币符号，也不出现汇率字样。
  assert.doesNotMatch(usdPriceText(1.5), /¥|CNY|汇率/);
});

test("高精度美元报价按原文展示，不丢失小数位或指数", () => {
  for (const value of ["0", "0.0000", "0.123456789012345678901", "1.234567890123456789e-40", "1E+309"]) {
    assert.equal(usdPriceText(value), `$${value} / 百万 Token`);
  }
});

test("无效的美元报价不会被展示为金额", () => {
  for (const value of ["", " ", " 0.2", "0.2\n", "-1", "NaN", "Infinity", "0x10", "1e", "1.2.3",
    -1, Number.NaN, Number.POSITIVE_INFINITY, false, [], {}]) {
    assert.equal(usdPriceText(value), "—");
  }
});

test("浮点尾差不进入展示", () => {
  assert.equal(formatDecimal(0.1 + 0.2), "0.3");
  assert.equal(formatDecimal(0.000001), "0.000001");
  assert.equal(formatDecimal(Number.NaN), "—");
  assert.equal(formatDecimal(Number.POSITIVE_INFINITY), "—");
});

test("预览逐项对比前后积分，并识别是否变化", () => {
  const rows = previewPriceRows(item("a", "updated", {
    before: set(policy("llm_input_tokens", 100), policy("llm_output_tokens", 400)),
    after: set(policy("llm_input_tokens", 150), policy("llm_output_tokens", 400)),
  }));
  // 现在固定列出三项（输入、缓存读取、输出），缓存读取前后都没有时为 null。
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { capability: "llm_input_tokens", label: "输入",
    before: 100, after: 150, beforeUnitSize: 1000, afterUnitSize: 1000,
    unitSize: 1000, unitChanged: false, changed: true, afterMissing: false });
  assert.deepEqual(rows[2], { capability: "llm_output_tokens", label: "输出",
    before: 400, after: 400, beforeUnitSize: 1000, afterUnitSize: 1000,
    unitSize: 1000, unitChanged: false, changed: false, afterMissing: false });
  assert.equal(rows[1].capability, "llm_cached_input_tokens");
  assert.equal(rows[1].before, null);
  assert.equal(rows[1].after, null);
});

test("新增模型没有基准价时对比为空，并按后端 unit_size 展示", () => {
  const created = previewPriceRows(item("a", "new", {
    after: set(policy("llm_input_tokens", "12.5", 1000000), policy("llm_output_tokens", "40", 1000000)),
  }));
  assert.equal(created[0].before, null);
  assert.equal(created[0].after, "12.5");
  assert.equal(created[0].unitSize, 1000000);
  assert.equal(created[0].changed, true);
  // 单位必须原样取后端返回值，前端不得自行假定 1000。
  assert.equal(created[2].unitSize, 1000000);
  // 缓存读取在这条预览里没有写入：标记缺失，单位回落到默认值而不冒充有价。
  assert.equal(created[1].afterMissing, true);
  assert.equal(created[1].after, null);
});

test("缺失前后价时不产生虚假的变化", () => {
  const rows = previewPriceRows(item("a", "skipped", { reason: "missing_cost" }));
  assert.deepEqual(rows.map((row) => row.changed), [false, false, false]);
  assert.deepEqual(rows.map((row) => row.before), [null, null, null]);
  assert.deepEqual(rows.map((row) => row.after), [null, null, null]);
});

test("价格补零与数字字符串都按原值比较", () => {
  const rows = previewPriceRows(item("a", "updated", {
    before: set(policy("llm_input_tokens", "100.00"), policy("llm_output_tokens", "400")),
    after: set(policy("llm_input_tokens", 100), policy("llm_output_tokens", "400.0000")),
  }));
  // 数值语义相同即视为无变化，避免把等价报价标成 update。
  assert.equal(rows[0].changed, false);
  assert.equal(rows[1].changed, false);
});

// 后端单次 selections 上限 500，超出会 422，前端必须分批。
test("超过 500 条时按上限分批提交", () => {
  const items = Array.from({ length: 1203 }, (_, index) => ({ model_id: `p:${index}` }));
  const batches = batchSelections(items);
  assert.equal(batches.length, 3);
  assert.deepEqual(batches.map((batch) => batch.length), [500, 500, 203]);
  // 不丢项、不重复。
  assert.equal(batches.flat().length, 1203);
  assert.equal(new Set(batches.flat().map((entry) => entry.model_id)).size, 1203);
});

test("恰好 500 条为单批，空输入不产生请求", () => {
  assert.equal(batchSelections(Array.from({ length: 500 }, (_, index) => index)).length, 1);
  assert.equal(batchSelections(Array.from({ length: 501 }, (_, index) => index)).length, 2);
  assert.deepEqual(batchSelections([]), []);
  // 自定义上限也遵守，便于以后调整。
  assert.deepEqual(batchSelections([1, 2, 3], 2).map((batch) => batch.length), [2, 1]);
});
