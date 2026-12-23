import assert from "node:assert/strict";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import test from "node:test";

test("统一模型客户端保留版本、金额、确认和供应商变更回执", async (t) => {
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
      assert.equal(req.headers["x-rag-request"], "1");
      if (body !== undefined) {
        assert.equal(req.headers["content-type"], "application/json");
        assert.equal(req.headers["x-csrf-token"], "fixture-csrf");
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
  // Next 支持省略扩展名；只为原生 Node 测试解析本模块的相对导入。
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/lib/unified-models/index.ts") && specifier.startsWith(".")) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const api = await import("../lib/unified-models/index.ts");
  const { setCsrfToken } = await import("../lib/http/api.ts");
  setCsrfToken("fixture-csrf");

  const rate = (unit, credits_per_unit) => ({ unit, unit_size: 1, credits_per_unit, enabled: true });
  const prices = {
    chat: { input_tokens: rate("tokens", "0.0001"), cached_input_tokens: rate("tokens", "0"), output_tokens: rate("tokens", "4") },
    image_generation: rate("images", "0.5"),
    image_edit: { ...rate("spec", null), specs: [{ key: "1024x1024:high", label: "1024 高", unit_size: 1, credits_per_unit: "1.25" }] },
    embedding: rate("tokens", "0.25"),
    rerank: rate("requests", "0"),
  };
  const row = { id: "fdaff759-2ce3-4143-b44b-d5edb040294e", name: "标准模型", capabilities: api.MODEL_CAPABILITIES,
    prices, cost_prices: {}, sales_multiplier: "1.0001", version: 3 };
  const catalog = "/site/admin/unified-models";
  const detail = `${catalog}/${row.id}`;
  // 两项默认独立配置，清空必须保留显式 null，不推断成任一映射或别名。
  const defaultsPath = `${catalog}/search-defaults`;
  const initialDefaults = { embedding_model_id: null, rerank_model_id: null, version: 1 };
  queue.push(["GET", defaultsPath, undefined, 200, initialDefaults]);
  assert.deepEqual(await api.getSearchModelDefaults(), initialDefaults);
  const rerankId = "0d9b25c9-bdbd-4ccd-b460-ebd3c414f587";
  const defaultChanges = [
    { embedding_model_id: row.id, rerank_model_id: null, version: 1 },
    { embedding_model_id: row.id, rerank_model_id: rerankId, version: 2 },
    { embedding_model_id: null, rerank_model_id: rerankId, version: 3 },
    { embedding_model_id: null, rerank_model_id: null, version: 4 },
  ];
  for (const change of defaultChanges) {
    const result = { ...change, version: change.version + 1 };
    queue.push(["PUT", defaultsPath, change, 200, result]);
    assert.deepEqual(await api.updateSearchModelDefaults(change), result);
  }
  const unchanged = { ...initialDefaults, version: 5 };
  queue.push(["PUT", defaultsPath, unchanged, 200, unchanged]);
  assert.deepEqual(await api.updateSearchModelDefaults(unchanged), unchanged);
  queue.push(["PUT", defaultsPath, defaultChanges[0], 409, { detail: "检索默认模型已更新，请重新加载后保存" }]);
  await assert.rejects(api.updateSearchModelDefaults(defaultChanges[0]), api.isVersionConflict);
  queue.push(["PUT", defaultsPath, defaultChanges[0], 422, { detail: "所选模型暂不支持向量化" }]);
  await assert.rejects(api.updateSearchModelDefaults(defaultChanges[0]),
    error => error instanceof api.ApiError && error.status === 422 && !api.isVersionConflict(error));
  queue.push(["GET", defaultsPath, undefined, 403, { detail: "需要管理员权限" }]);
  await assert.rejects(api.getSearchModelDefaults(), error => error instanceof api.ApiError && error.status === 403);
  const envelope = { items: [row], total: 1, limit: 50, offset: 0 };
  queue.push(["GET", `${catalog}?q=%E6%A0%87%E5%87%86&capability=rerank&limit=50&offset=0`, undefined, 200, envelope]);
  assert.deepEqual(await api.listModels({ q: " 标准 ", capability: "rerank", limit: 50, offset: 0 }), envelope);
  queue.push(["GET", detail, undefined, 200, row]);
  assert.deepEqual(await api.getModel(row.id), row);
  queue.push(["GET", `${catalog}/not%2Fa%20model`, undefined, 404, { detail: "标准模型不存在" }]);
  await assert.rejects(api.getModel("not/a model"), (error) => error instanceof api.ApiError && error.status === 404);
  const create = { name: row.name, capabilities: row.capabilities, prices, cost_prices: {}, sales_multiplier: "1.0001" };
  queue.push(["POST", catalog, create, 201, row]);
  assert.deepEqual(await api.createModel(create), row);
  const metadata = { version: row.version, name: "标准模型新版", capabilities: row.capabilities,
    cost_prices: { embedding: rate("tokens", "0.01") } };
  queue.push(["PUT", detail, metadata, 200, { ...row, ...metadata, version: 4 }]);
  assert.equal((await api.updateModel(row.id, metadata)).version, 4);

  const draft = { version: row.version, prices, sales_multiplier: "1.0001" };
  const preview = { preview_token: "b".repeat(64), items: [],
    legacy_conflicts: [{ mapping_id: "map-id", kind: "legacy_sale" }], requires_confirmation: true };
  queue.push(["POST", `${detail}/price-preview`, draft, 200, preview]);
  assert.deepEqual(await api.previewModelPrices(row.id, draft), preview);
  for (const [errorDetail, isStale] of [["请确认历史售价冲突", false], ["模型已更新，请重新加载", true]]) {
    const payload = { ...draft, confirm_price_conflicts: false };
    queue.push(["POST", `${detail}/price-apply`, payload, 409, { detail: errorDetail }]);
    await assert.rejects(api.applyModelPrices(row.id, payload), (error) =>
      error.status === 409 && error.detail === errorDetail && api.isVersionConflict(error) === isStale);
  }
  const payload = { ...draft, confirm_price_conflicts: true, preview_token: preview.preview_token };
  queue.push(["POST", `${detail}/price-apply`, payload, 200, { ...row, version: 4 }]);
  assert.equal((await api.applyModelPrices(row.id, payload)).version, 4);
  const usage = { items: [
    { id: "usage-1", capability: "embedding", units: 50, unit: "tokens", credits: "12.5", settlement_status: "settled" },
    { id: "usage-2", capability: "embedding", units: 25, unit: "tokens", credits: "6.25", settlement_status: "pending" },
    { id: "usage-3", capability: "rerank", units: 1, unit: "requests", credits: "0", settlement_status: "settled" },
  ], total: 3, limit: 50, offset: 0 };
  queue.push(["GET", `${detail}/usage?limit=50&offset=0`, undefined, 200, usage]);
  assert.deepEqual(await api.listModelUsage(row.id, { limit: 50, offset: 0 }), usage);

  const conn = "/site/admin/model-connections/supplier-id";
  const connectionWrite = { name: "隔离供应商", api_protocol: "openai_embeddings", platform: "custom",
    base_url: "https://supplier.example.test/v1", enabled: false, default_multiplier: "0.8", timeout_seconds: 60 };
  const connection = { ...connectionWrite, id: "supplier-id", has_api_key: true, version: 8 };
  queue.push(["GET", "/site/admin/model-connections", undefined, 200, [connection]]);
  assert.deepEqual(await api.listConnections(), [connection]);
  queue.push(["GET", conn, undefined, 200, connection]);
  assert.deepEqual(await api.getConnection(connection.id), connection);
  queue.push(["POST", "/site/admin/model-connections", connectionWrite, 201, connection]);
  assert.deepEqual(await api.createConnection(connectionWrite), connection);
  queue.push(["PUT", conn, { ...connectionWrite, version: 7 }, 200, connection]);
  assert.deepEqual(await api.updateConnection(connection.id, { ...connectionWrite, version: 7 }), connection);
  const connectionTest = { ok: true, protocol: "openai_embeddings", capabilities: [], latency_ms: 12,
    error_code: null, error_message: null, model_count: 1 };
  queue.push(["POST", `${conn}/test`, { version: 8 }, 200, connectionTest]);
  assert.deepEqual(await api.testConnection(connection.id, 8), connectionTest);
  const syncPreview = { connection_version: 8, preview_token: "a".repeat(64), candidates: [
    { upstream_model: "alias-a", action: "ambiguous", model_id: null,
      matches: [{ model_id: row.id, name: row.name, match: "cross_connection_alias" }] },
  ], removals: [] };
  queue.push(["POST", `${conn}/models/sync/preview`, { version: 8 }, 200, syncPreview]);
  assert.deepEqual(await api.previewSupplierModels("supplier-id", 8), syncPreview);
  const selection = { version: 8, preview_token: syncPreview.preview_token,
    selections: [
      { upstream_model: "alias-a", action: "map", model_id: row.id, enabled: false, multiplier_override: null },
      { upstream_model: "alias-b", action: "map", model_id: row.id, multiplier_override: "0" },
      { upstream_model: "removed-alias", action: "map", enabled: false },
    ] };
  const syncResult = { created: [], updated: [], ignored: [], conflicts: [{ upstream_model: "alias-a", reason: "mapping_identity_conflict" }] };
  queue.push(["POST", `${conn}/models/sync/apply`, selection, 200, syncResult]);
  assert.deepEqual(await api.applySupplierModels("supplier-id", selection), syncResult);
  const batch = { ...selection, connection_id: "supplier-id" };
  queue.push(["POST", "/site/admin/model-mappings/batch-match", batch, 200, syncResult]);
  assert.deepEqual(await api.batchMatchMappings(batch), syncResult);

  const mappingPath = "/site/admin/model-mappings/map-id";
  const mappingWrite = { connection_id: connection.id, connection_version: 8, model_id: row.id,
    model: "alias-a", name: "映射", priority: 100, enabled: false, multiplier_override: null };
  const mappingRead = { ...mappingWrite, id: "map-id", version: 1, effective_multiplier: "0.8" };
  queue.push(["POST", "/site/admin/model-mappings", mappingWrite, 201, mappingRead]);
  assert.deepEqual(await api.createMapping(mappingWrite), mappingRead);
  queue.push(["GET", "/site/admin/model-mappings", undefined, 200, [mappingRead]]);
  assert.deepEqual(await api.listMappings(), [mappingRead]);
  queue.push(["GET", mappingPath, undefined, 200, mappingRead]);
  assert.deepEqual(await api.getMapping("map-id"), mappingRead);
  for (const override of ["0", null]) {
    const write = { connection_id: "supplier-id", connection_version: 8, model_id: row.id, model: "alias-a",
      name: "映射", version: 1, multiplier_override: override, priority: 500, enabled: false,
      embedding_dimension: 1024, embedding_revision: "fixture-space-v1" };
    const mapping = { ...write, id: "map-id", version: 2, effective_multiplier: override ?? "0.8" };
    queue.push(["PUT", mappingPath, write, 200, mapping]);
    assert.deepEqual(await api.updateMapping("map-id", write), mapping);
  }
  // 仅请求本测试的 loopback 服务，不连接上游，也不执行真实付费探测。
  const probe = { version: 2, connection_version: 8, capability: "rerank",
    request_id: "ad867783-14e5-4d90-887f-63081a51c1a3", confirm_paid: true };
  const probeResult = { request_id: probe.request_id, capability: probe.capability, ok: false,
    latency_ms: 5, error_code: "outcome_unknown", error_message: "上游测试结果待确认，请勿立即重试" };
  queue.push(["POST", `${mappingPath}/test`, probe, 200, probeResult]);
  assert.deepEqual(await api.testMapping("map-id", probe), probeResult);
  queue.push(["DELETE", mappingPath, { version: 2 }, 204]);
  assert.equal(await api.deleteMapping("map-id", 2), undefined);
  queue.push(["DELETE", conn, { version: 8 }, 204]);
  assert.equal(await api.deleteConnection(connection.id, 8), undefined);

  const publicRate = ({ enabled, ...value }) => value;
  const publicPrices = { ...Object.fromEntries(Object.entries(prices).filter(([key]) => key !== "chat")
    .map(([key, value]) => [key, publicRate(value)])),
    chat: Object.fromEntries(Object.entries(prices.chat).map(([key, value]) => [key, publicRate(value)])) };
  const userModels = { default_model_id: row.id, models: [{ id: row.id, name: row.name, version: row.version,
    capabilities: row.capabilities, available: true, prices: publicPrices }] };
  queue.push(["GET", "/models/available", undefined, 200, userModels]);
  assert.deepEqual(await api.listPublicModels(), userModels);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(api.listPublicModels(controller.signal), (error) => error.name === "AbortError");
  await assert.rejects(api.getSearchModelDefaults(controller.signal), (error) => error.name === "AbortError");
  assert.equal(api.isVersionConflict(new api.ApiError(422, "错误", "版本冲突")), false);
  assert.equal(api.isVersionConflict(new api.ApiError(409, "错误", { code: "version_conflict" })), true);
  assert.equal(api.isVersionConflict(new Error("版本冲突")), false);
  assert.deepEqual(failures, []);
  assert.deepEqual(queue, []);
});
