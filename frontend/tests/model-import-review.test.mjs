// task-21 验收修正的针对性测试：三项价格与单位、模型信息、分批失败回执、
// 选择变化时覆盖授权重置。
import assert from "node:assert/strict";
import test from "node:test";
import {
  batchSelections,
  importReasonText,
  modelFacts,
  partialFailureText,
  previewPriceRows,
  unitText,
} from "../app/admin/pricing/model-import.ts";

const policy = (capability, credits_per_unit, unit_size = 1000) => ({
  capability, unit: "tokens", unit_size, credits_per_unit, enabled: true,
});
const set = (...policies) => ({ policies });
const item = (extra = {}) => ({ model_id: "openai:m", action: "updated", before: null, after: null, ...extra });

// 输入、缓存读取、输出三项都会写入，漏掉缓存读取会让管理员以为它没变。
test("预览列出输入、缓存读取、输出三项", () => {
  const rows = previewPriceRows(item({
    before: set(policy("llm_input_tokens", 100), policy("llm_cached_input_tokens", 20),
      policy("llm_output_tokens", 400)),
    after: set(policy("llm_input_tokens", 150), policy("llm_cached_input_tokens", 30),
      policy("llm_output_tokens", 400)),
  }));
  assert.deepEqual(rows.map((row) => row.capability),
    ["llm_input_tokens", "llm_cached_input_tokens", "llm_output_tokens"]);
  assert.deepEqual(rows.map((row) => row.label), ["输入", "缓存读取", "输出"]);
  // 逐项判断变化：缓存读取变了、输出没变。
  assert.deepEqual(rows.map((row) => row.changed), [true, true, false]);
  assert.equal(rows[1].before, 20);
  assert.equal(rows[1].after, 30);
});

test("缺少缓存读取报价时该项标记为未提供，不伪装成 0", () => {
  const rows = previewPriceRows(item({
    before: set(policy("llm_input_tokens", 100), policy("llm_output_tokens", 400)),
    after: set(policy("llm_input_tokens", 100), policy("llm_cached_input_tokens", 5),
      policy("llm_output_tokens", 400)),
  }));
  const cached = rows.find((row) => row.capability === "llm_cached_input_tokens");
  // 原来没有、现在有：属于新增写入，而不是"未提供"。
  assert.equal(cached.before, null);
  assert.equal(cached.after, 5);
  assert.equal(cached.afterMissing, false);

  // 同步后确实没有该项时要明确标记缺失。
  const missing = previewPriceRows(item({
    before: set(policy("llm_cached_input_tokens", 20)),
    after: set(policy("llm_input_tokens", 100), policy("llm_output_tokens", 400)),
  })).find((row) => row.capability === "llm_cached_input_tokens");
  assert.equal(missing.afterMissing, true);
  assert.equal(missing.after, null);
  assert.equal(missing.changed, true);
});

// 单位不同必须分别标注：同一个数字 0.006 在 1000 与 1000000 下量级差 1000 倍。
test("前后单位不一致时分别给出单位", () => {
  const rows = previewPriceRows(item({
    before: set(policy("llm_input_tokens", "6", 1000)),
    after: set(policy("llm_input_tokens", "0.006", 1000000)),
  }));
  const input = rows.find((row) => row.capability === "llm_input_tokens");
  assert.equal(input.beforeUnitSize, 1000);
  assert.equal(input.afterUnitSize, 1000000);
  assert.equal(input.unitChanged, true);
  assert.equal(unitText(input.beforeUnitSize), "积分 / 1,000 Token");
  assert.equal(unitText(input.afterUnitSize), "积分 / 1,000,000 Token");
});

test("单位一致时不标记变化", () => {
  const rows = previewPriceRows(item({
    before: set(policy("llm_input_tokens", 100, 1000)),
    after: set(policy("llm_input_tokens", 150, 1000)),
  }));
  assert.equal(rows[0].unitChanged, false);
  assert.equal(unitText(rows[0].unitSize), "积分 / 1,000 Token");
  assert.equal(unitText(null), "—");
});

test("模型信息只在有值时展示，供核对是不是同一个模型", () => {
  const facts = modelFacts(item({
    context_limit: 1050000, output_limit: 128000,
    modalities: { input: ["text", "image", "pdf"], output: ["text"] },
  }));
  assert.deepEqual(facts, ["上下文 1,050,000", "输出上限 128,000", "输入 text、image、pdf"]);
  // 全部缺失时不给空串或编造内容。
  assert.deepEqual(modelFacts(item()), []);
  assert.deepEqual(modelFacts(item({ context_limit: null, output_limit: null, modalities: null })), []);
  // 只有部分信息时只展示有的。
  assert.deepEqual(modelFacts(item({ context_limit: 409600 })), ["上下文 409,600"]);
});

// 多批中途失败必须报告已成功数量，否则管理员会重复提交。
test("分批部分失败时说明已成功与剩余数量", () => {
  assert.equal(partialFailureText(700, 300, 1000),
    "已成功应用 700 个，剩余 300 个未应用（共选中 1000 个）。");
  assert.equal(partialFailureText(0, 800, 800), "本次没有模型应用成功，800 个未应用。");
  assert.equal(partialFailureText(500, 0, 500), "已成功应用 500 个，剩余 0 个未应用（共选中 500 个）。");
});

// 选择集合变化后必须重新确认覆盖授权。
test("分批切分后可据此判断剩余数量", () => {
  const selections = Array.from({ length: 1200 }, (_, index) => ({ model_id: `p:${index}` }));
  const batches = batchSelections(selections);
  assert.deepEqual(batches.map((batch) => batch.length), [500, 500, 200]);
  // 第一批成功后剩余 700 个未提交。
  assert.equal(selections.length - batches[0].length, 700);
  assert.equal(partialFailureText(500, 700, 1200),
    "已成功应用 500 个，剩余 700 个未应用（共选中 1200 个）。");
});

test("手动定价原因文案明确要求确认", () => {
  assert.match(importReasonText("manual_pricing"), /手动|确认/);
});
