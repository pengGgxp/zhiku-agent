// 模型中心（task-96）的纯函数与装配约束测试。
//
// 这些测试不发真实请求，只验证就绪文案翻译、线路排序、参数转换与「app 仅装配、
// 业务归 features」的边界，以及价格与导入入口的唯一性。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

process.env.NEXT_PUBLIC_API_URL ||= "http://127.0.0.1:1";

// 源文件按 Next 约定省略扩展名；这里只为原生 Node 测试补齐解析。
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && !/\.(?:ts|tsx|mjs|js|json)$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

const {
  linePublicationLabel,
  orderLines,
  reasonText,
  readinessLabel,
  readinessSummaryText,
  READINESS_FILTERS,
} = await import("../features/models/catalog/model-readiness.ts");
const { detailSectionHref, MODEL_DETAIL_SECTIONS } = await import("../features/models/catalog/detail-sections.ts");

test.after(() => hooks.deregister());

test("仅站点检索线路不提示未发布，混合线路保留发布状态", () => {
  const line = { published: false, capabilities: [{ capability: "embedding" }, { capability: "rerank" }] };
  assert.equal(linePublicationLabel(line), "站点检索");
  assert.equal(linePublicationLabel({ ...line, published: true }), "已发布");
  assert.equal(linePublicationLabel({ ...line, capabilities: [] }), "未发布");
  line.capabilities.push({ capability: "chat" });
  assert.equal(linePublicationLabel(line), "未发布");
});

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");

test("就绪状态与原因码翻译成可执行中文，就绪时不编造原因", () => {
  assert.equal(readinessLabel("ready"), "已开放");
  assert.equal(readinessLabel("partial"), "部分就绪");
  assert.equal(readinessLabel("blocked"), "未就绪");

  // 就绪时原因是 null，文案必须是「—」，不能显示成某个阻断项。
  assert.equal(reasonText(null), "—");
  assert.equal(reasonText(undefined), "—");

  // 原因码必须落到管理员能执行的动作，而不是原始英文码。
  assert.match(reasonText("no_line"), /绑定供应商线路/);
  assert.match(reasonText("capability_unconfigured"), /模型设置/);
  assert.match(reasonText("line_disabled"), /重新启用线路/);
  assert.match(reasonText("connection_disabled"), /启用供应商/);
  assert.match(reasonText("service_not_ready"), /供应商侧/);
  assert.match(reasonText("not_published"), /发布线路/);
  assert.match(reasonText("pricing_unconfigured"), /价格与成本/);
  // 不暴露内部配置细节。
  assert.doesNotMatch(reasonText("service_not_ready"), /key|凭据值|secret/i);
});

test("列表就绪文案区分三种状态并给出待处理项数", () => {
  const ready = { status: "ready", line_count: 2, ready_line_count: 2, capabilities: [
    { capability: "chat", status: "ready", reason: null, ready_line_count: 1 },
  ] };
  const partial = { status: "partial", line_count: 2, ready_line_count: 1, capabilities: [
    { capability: "chat", status: "ready", reason: null, ready_line_count: 1 },
    { capability: "embedding", status: "blocked", reason: "pricing_unconfigured", ready_line_count: 0 },
  ] };
  const blocked = { status: "blocked", line_count: 0, ready_line_count: 0, capabilities: [
    { capability: "chat", status: "blocked", reason: "no_line", ready_line_count: 0 },
  ] };

  assert.equal(readinessSummaryText(ready), "已开放");
  assert.equal(readinessSummaryText(partial), "部分就绪（1 项待处理）");
  assert.equal(readinessSummaryText(blocked), "未就绪");
  // 拿不到就绪数据时如实说待判定，不假定已开放。
  assert.equal(readinessSummaryText(null), "待判定");
  assert.equal(readinessSummaryText(undefined), "待判定");
});

test("线路按优先级降序、ID 升序排列，界面顺序与契约一致", () => {
  const lines = [
    { mapping_id: "m-low", connection_id: "c1", connection_name: "甲", name: "低", upstream_model: "u1",
      priority: 10, enabled: true, connection_enabled: true, published: true, capabilities: [] },
    { mapping_id: "m-high", connection_id: "c2", connection_name: "乙", name: "高", upstream_model: "u2",
      priority: 100, enabled: true, connection_enabled: true, published: true, capabilities: [] },
    { mapping_id: "m-mid", connection_id: "c3", connection_name: "丙", name: "中", upstream_model: "u3",
      priority: 50, enabled: true, connection_enabled: true, published: true, capabilities: [] },
  ];
  assert.deepEqual(orderLines(lines).map((line) => line.mapping_id), ["m-high", "m-mid", "m-low"]);

  // 优先级相同时按 ID 升序，不依赖后端返回顺序。
  const tied = [
    { mapping_id: "b", priority: 10, capabilities: [] },
    { mapping_id: "a", priority: 10, capabilities: [] },
  ].map((line) => ({ connection_id: "c", connection_name: "甲", name: line.mapping_id,
    upstream_model: "u", enabled: true, connection_enabled: true, published: true, ...line }));
  assert.deepEqual(orderLines(tied).map((line) => line.mapping_id), ["a", "b"]);

  // 不改动原数组。
  assert.deepEqual(lines.map((line) => line.mapping_id), ["m-low", "m-high", "m-mid"]);
});

test("模型详情固定五个分区，概览为根路径，其余按段直拼", () => {
  assert.deepEqual(MODEL_DETAIL_SECTIONS.map((section) => section.label),
    ["概览", "价格与成本", "供应线路", "用量", "设置"]);
  assert.deepEqual(MODEL_DETAIL_SECTIONS.map((section) => section.href),
    ["", "/pricing", "/lines", "/usage", "/settings"]);

  assert.equal(detailSectionHref("m-1", MODEL_DETAIL_SECTIONS[0]), "/admin/unified-models/m-1");
  assert.equal(detailSectionHref("m-1", MODEL_DETAIL_SECTIONS[1]), "/admin/unified-models/m-1/pricing");
  assert.equal(detailSectionHref("m-1", MODEL_DETAIL_SECTIONS[2]), "/admin/unified-models/m-1/lines");
  assert.equal(detailSectionHref("m-1", MODEL_DETAIL_SECTIONS[4]), "/admin/unified-models/m-1/settings");
});

test("就绪筛选项含需关注，且与列表页写回的查询参数一致", () => {
  assert.deepEqual(READINESS_FILTERS.map((item) => item.value),
    ["ready", "partial", "blocked", "attention"]);
  const catalog = read("features/models/catalog/unified-model-catalog.tsx");
  // 列表页必须把 readiness 写进查询串，概览待办的深链接才能直达。
  assert.ok(catalog.includes('values.set("readiness", ready)'));
  assert.ok(catalog.includes("&readiness="));
  // 状态筛选项来自唯一事实来源，不在页面里硬编码。
  assert.ok(catalog.includes("...READINESS_FILTERS"));
  assert.equal(catalog.includes("<select"), false);
  assert.equal(catalog.match(/<FilterMenu /g)?.length, 2);
  assert.equal(catalog.includes("标准模型是用户能看到和选择的唯一对象"), false);
});

test("模型详情五区装配在 app、业务归 features，且不重复标题与导航", () => {
  const layout = read("app/admin/unified-models/[id]/layout.tsx");
  const overview = read("app/admin/unified-models/[id]/page.tsx");
  const lines = read("app/admin/unified-models/[id]/lines/page.tsx");
  const settings = read("app/admin/unified-models/[id]/settings/page.tsx");

  // app 层只做装配，业务组件在 features 里。
  for (const [file, board] of [
    [layout, "detail-frame"],
    [overview, "model-overview-board"],
    [lines, "model-lines-board"],
    [settings, "model-settings-board"],
  ]) {
    assert.ok(file.includes(`features/models/catalog/${board}`), `${file.name} 应装配 ${board}`);
    assert.equal(/<AdminHeading/.test(file), false, "子页不应再渲染页面标题");
    assert.equal(/<nav className="admin-section-nav"/.test(file), false, "子页不应再渲染分区导航");
  }

  // 标题与五分区导航只由详情框架统一提供。
  const frame = read("features/models/catalog/detail-frame.tsx");
  assert.equal(frame.match(/<nav className="admin-section-nav"/g)?.length ?? 0, 1);
  assert.ok(frame.includes("MODEL_DETAIL_SECTIONS.map"));
});

test("供应线路区只读并按约定定位到供应商侧线路", () => {
  const linesBoard = read("features/models/catalog/model-lines-board.tsx");
  // 定位到供应商线路列表并带 mapping_id，供应商页负责高亮该行。
  assert.ok(linesBoard.includes("/admin/model-connections/"));
  assert.ok(linesBoard.includes("?mapping_id="));
  assert.ok(linesBoard.includes("encodeURIComponent(line.mapping_id)"));
  // 不提供启停、倍率或移除，避免第二套写入口。
  for (const forbidden of ["updateMapping", "deleteMapping", "multiplier_override", "enabled: !"]) {
    assert.equal(linesBoard.includes(forbidden), false, `供应线路区不应出现 ${forbidden}`);
  }
});

test("概览区只用 readiness，不用试算明细，价格单一入口指向定价页", () => {
  const overview = read("features/models/catalog/model-overview-board.tsx");
  assert.equal(overview.includes("pricing_comparison"), false, "概览区不应复算价格试算");
  assert.ok(overview.includes("readiness"));
  // 阻断项的补价直达唯一价格入口。
  assert.ok(overview.includes('detailPath(model.id, "/pricing")'));
});

test("设置区只维护属性并携带版本真实保存，不写价格", () => {
  const settings = read("features/models/catalog/model-settings-board.tsx");
  assert.ok(settings.includes("updateModel"));
  assert.ok(settings.includes("version: model!.version"));
  assert.ok(settings.includes("useAdminChanges(dirty, busy)"));
  // 属性与价格是两个独立写入，价格变更不在设置区出现。
  assert.equal(settings.includes("applyModelPrices"), false);
  assert.equal(settings.includes("price-apply"), false);
  assert.equal(settings.includes("prices:"), false);
});

test("列表页从添加菜单进入单项目录，添加后刷新列表", () => {
  const catalog = read("features/models/catalog/unified-model-catalog.tsx");
  assert.ok(catalog.includes("AddModelMenu"));
  assert.ok(catalog.includes('PublicModelDialog mode="add"'));
  assert.ok(catalog.includes("onSuccess={finishAdding}"));
  assert.ok(catalog.includes("void reload()"));
  // 列表页不自己实现导入逻辑。
  assert.equal(catalog.includes("import/apply"), false);
  assert.equal(catalog.includes("model-pricing/import"), false);
});

test("未保存拦截由壳体统一接管，页面不绕过守卫直接跳转", () => {
  const settings = read("features/models/catalog/model-settings-board.tsx");
  assert.ok(settings.includes("useAdminChanges(dirty, busy)"));
  // 创建后替换路由属于提交后的正常导航，不是绕过草稿守卫。
  assert.ok(settings.includes('router.replace(supplierReturnPath(returnTo, created.id) ?? detailPath(created.id, ""))'));
});
