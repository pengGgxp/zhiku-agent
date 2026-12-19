import assert from "node:assert/strict";
import test from "node:test";
import {
  applyRequest, directoryPath, emptyImportSelection, hasConvertedBasePrices, newModelImportSelection,
  priceImportNextStep, priceIssueText, priceRows, publicImportEndpoint, supplierReturnPath,
} from "../features/admin-models/public-model-catalog.ts";
import {
  modelKeyError, parameterDraft, parameterPayload, parameterRows, parameterValueText,
} from "../features/admin-models/model-parameters.ts";

const preview = (resolution, available = true) => ({
  resolution, item: { source_key: "p:org/m" }, preview_token: "single-preview",
  parameters: { available }, pricing: { available },
});
const all = { parameters: true, prices: true, allowParameters: true, allowPrices: true };
const tokenPrice = (credits_per_unit, unit_size = 1_000_000) => ({ unit: "tokens", unit_size, credits_per_unit, enabled: true });
const convertiblePreview = (resolution = "new") => ({
  ...preview(resolution),
  parameters: { available: true, after: { context_window: 8192 } },
  pricing: { available: true, after: { chat: { input_tokens: tokenPrice("0"), output_tokens: tokenPrice("125.5") } } },
});

test("公开查询正确编码关键词，并按服务端分页取下一批", () => {
  const url = new URL(directoryPath(" Chat & 预览 ", 3), "https://local.invalid");
  assert.equal(publicImportEndpoint, "/site/admin/model-pricing/import");
  assert.equal(url.pathname, "/site/admin/model-pricing/import/models.dev");
  assert.equal(url.searchParams.get("q"), "Chat & 预览");
  assert.equal(url.searchParams.get("offset"), "30");
  assert.equal(url.searchParams.get("limit"), "15");
});

test("公开目录将厂商和能力作为独立筛选，并与关键词和分页一起传给服务端", () => {
  const url = new URL(directoryPath("model/m", 2, " 厂商 + ID ", "embedding"), "https://local.invalid");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    q: "model/m", limit: "15", offset: "15", provider: "厂商 + ID", capability: "embedding",
  });
  const empty = new URL(directoryPath("", 1, "  "), "https://local.invalid");
  assert.equal(empty.searchParams.has("provider"), false);
  assert.equal(empty.searchParams.has("capability"), false);
});

test("首次单项添加默认写入可用参数和转换后的基准价，不授权覆盖", () => {
  const entry = convertiblePreview();
  assert.deepEqual(applyRequest(entry, { source_key: "p:org/m", model_key: "org/m" }, "add", newModelImportSelection(entry, "add")), {
    source_key: "p:org/m", preview_token: "single-preview", model_key: "org/m",
    apply_parameters: true, apply_prices: true, allow_manual_parameters: false, allow_manual_prices: false,
  });
});

test("每项可单独取消，切换预览时不继承旧选择或覆盖授权", () => {
  const entry = convertiblePreview();
  const defaults = newModelImportSelection(entry, "add");
  const parameterOnly = applyRequest(entry, {}, "add", { ...defaults, prices: false });
  assert.equal(parameterOnly.apply_parameters, true);
  assert.equal(parameterOnly.apply_prices, false);
  const priceOnly = applyRequest(entry, {}, "add", { ...defaults, parameters: false });
  assert.equal(priceOnly.apply_parameters, false);
  assert.equal(priceOnly.apply_prices, true);
  const anotherSource = { ...entry, pricing: { ...entry.pricing, available: false } };
  assert.deepEqual(newModelImportSelection(anotherSource, "add"), { ...emptyImportSelection, parameters: true });
  assert.deepEqual(newModelImportSelection(convertiblePreview("existing"), "add"), emptyImportSelection);
  assert.deepEqual(newModelImportSelection(convertiblePreview("ambiguous"), "add"), emptyImportSelection);
  assert.deepEqual(newModelImportSelection(entry, "prices"), emptyImportSelection);
});

test("空参数和无法换算的报价不默认选用；明确的 false、空数组和零价不丢失", () => {
  const entry = convertiblePreview();
  const noReference = { ...entry, parameters: { available: true, after: { context_window: null } },
    pricing: { available: false, after: {}, issues: { reference: "reference_unavailable" } } };
  assert.deepEqual(newModelImportSelection(noReference, "add"), emptyImportSelection);
  const partial = { chat: { input_tokens: tokenPrice("0") } };
  assert.equal(hasConvertedBasePrices(partial), false);
  assert.equal(hasConvertedBasePrices(entry.pricing.after), true);
  assert.deepEqual(newModelImportSelection({ ...entry, parameters: { available: true, after: { supports_tools: false, input_modalities: [] } },
    pricing: { available: true, after: partial } }, "add"), { ...emptyImportSelection, parameters: true });
  assert.deepEqual(newModelImportSelection({ ...noReference, item: { ...entry.item, capabilities: ["embedding"] } }, "add"),
    { ...emptyImportSelection, parameters: true });
});

test("复用已有模型不能顺带改价或改参数，且保留显式选中的标准模型归属", () => {
  const body = applyRequest(preview("existing"), { catalog_model_id: "chosen-id" }, "add", all);
  assert.equal(body.catalog_model_id, "chosen-id");
  assert.equal(body.apply_parameters, false);
  assert.equal(body.apply_prices, false);
  assert.equal(body.allow_manual_parameters, false);
  assert.equal(body.allow_manual_prices, false);
});

test("两个更新入口严格隔离，未获准或不可用的组不写入", () => {
  const parameters = applyRequest(preview("existing"), { catalog_model_id: "m" }, "parameters", { ...all, allowParameters: false });
  assert.equal(parameters.apply_parameters, true);
  assert.equal(parameters.allow_manual_parameters, false);
  assert.equal(parameters.apply_prices, false);
  assert.equal(parameters.allow_manual_prices, false);
  const prices = applyRequest(preview("existing"), {}, "prices", all);
  assert.equal(prices.apply_parameters, false);
  assert.equal(prices.apply_prices, true);
  assert.equal(prices.allow_manual_prices, true);
  assert.equal(applyRequest(preview("existing", false), {}, "prices", all).apply_prices, false);
  assert.equal(applyRequest(convertiblePreview("ambiguous"), {}, "prices", all).apply_prices, false);
});

test("既有模型无能力或价格时可单独补价；缺价给出原因和下一步", () => {
  const entry = { ...convertiblePreview("existing"), model: { capabilities: [], prices: {} } };
  assert.equal(hasConvertedBasePrices(entry.model.prices), false);
  const body = applyRequest(entry, { catalog_model_id: "existing-id" }, "prices", { ...emptyImportSelection, prices: true });
  assert.equal(body.catalog_model_id, "existing-id");
  assert.equal(body.apply_parameters, false);
  assert.equal(body.apply_prices, true);
  assert.equal(body.allow_manual_prices, false);
  assert.match(priceImportNextStep({ reference: "reference_unavailable" }, false), /配置充值档位后重新预览/);
  assert.match(priceImportNextStep({ chat: "tiered_cost" }, true), /换一个公开来源.*手动定价/);
  assert.match(priceImportNextStep({ chat: "legacy_price_conflict" }, false), /处理旧售价/);
  assert.deepEqual(priceIssueText({ input_audio: "unsupported_cost_dimension", chat: "unsupported_price_schema" }),
    ["音频输入：此项独立报价不自动导入", "公开报价格式无法安全换算为基准售价"]);
});

test("供应商回跳只回当前站点线路，不隐式提交绑定", () => {
  const destination = "/admin/model-connections/c-1/models?binding=discover&upstream_model=p%2Fm";
  assert.equal(supplierReturnPath(destination, "m-2"), `${destination}&catalog_model_id=m-2`);
  assert.equal(supplierReturnPath(`${destination}&catalog_model_id=stale`), destination);
  for (const path of ["https://example.org/admin/model-connections/c/models", "//example.org", "/admin/model-connections/../models", "/admin/model-connections/c/models/other"]) {
    assert.equal(supplierReturnPath(path, "m"), null);
  }
});

test("手工唯一 ID 校验与不可变约束的字符范围一致", () => {
  assert.equal(modelKeyError("vendor/a.b-c_d:003"), "");
  for (const key of ["", "/a", ".a", "UPPER", "name with spaces", "模型", "a".repeat(201)]) assert.ok(modelKeyError(key));
});

test("参数部分更新区分清除、false 和未维护字段，容量必须为正整数", () => {
  const original = parameterDraft({ context_window: 1000, max_output_tokens: 50, input_modalities: [] });
  const modified = { ...original, max_output_tokens: "", supports_tools: "false", output_modalities: "text、 image, text" };
  assert.deepEqual(parameterPayload(modified, original), { values: {
    max_output_tokens: null, supports_tools: false, output_modalities: ["text", "image"],
  } });
  for (const value of ["0", "-1", "2.5", "1e9", "999999999999999999"]) {
    assert.match(parameterPayload({ ...original, context_window: value }, original).error, /正整数/);
  }
  assert.deepEqual(parameterPayload({ ...original, input_modalities: "" }, original), { values: { input_modalities: null } });
  assert.deepEqual(parameterPayload({ ...original, output_modalities: "无" }, original), { values: { output_modalities: [] } });
  assert.match(parameterPayload({ ...original, max_output_tokens: "2000" }, original).error, /不能大于/);
  assert.match(parameterPayload({ ...original, input_modalities: "Image" }, original).error, /小写/);
  assert.equal(parameterValueText(null), "未知");
  assert.equal(parameterValueText([]), "无");
  assert.equal(parameterValueText(false), "不支持");
  assert.equal(parameterRows({ before: { supports_tools: false }, after: { supports_tools: true },
    manual_fields: ["supports_tools"] })[0].manual, true);
});

test("价格预览保留精确 Token 单位并显示缓存、零报价与不可用原因", () => {
  const price = (credits_per_unit, unit_size) => ({ unit: "tokens", unit_size, credits_per_unit, enabled: true });
  const rows = priceRows({ before: { chat: { input_tokens: price("7", 1000) } }, after: {
    chat: { input_tokens: price("0.0123", 1_000_000), cached_input_tokens: price("0", 1_000_000),
      cache_creation_input_tokens: price("2", 1_000_000) },
  }, manual_fields: ["input_tokens"] });
  assert.deepEqual(rows.map((row) => row.label), ["输入", "缓存读取", "缓存创建", "输出"]);
  assert.equal(rows[0].before, "7 积分 / 1,000 Token");
  assert.equal(rows[0].after, "0.0123 积分 / 1,000,000 Token");
  assert.equal(rows[0].manual, true);
  assert.equal(rows[1].after, "0 积分 / 1,000,000 Token");
  assert.equal(rows[3].after, "未设置");
  assert.deepEqual(priceIssueText({ output_tokens: "missing_cost", reference: "reference_unavailable" }),
    ["输出：公开目录未提供报价", "请先配置可用的充值参考套餐"]);
});

test("没有参考套餐时仍保留公开原价、超长小数及缓存创建的零价", () => {
  const original = "0.1234567891234567890123456789012";
  const rows = priceRows({ before: {}, after: {}, manual_fields: [], available: false,
    issues: { reference: "reference_unavailable" } }, {
    input: original, output: [0.25], cache_read: "1e-23", cache_write: 0,
  });
  assert.deepEqual(rows.map((row) => row.sourcePrice), [
    `$${original} / 百万 Token`, "$1e-23 / 百万 Token", "$0 / 百万 Token", "无单一报价",
  ]);
  assert.equal(rows[0].after, "未设置");
  assert.equal(priceRows({ before: {}, after: {}, manual_fields: [] }, {})[0].sourcePrice, "未提供");
});
