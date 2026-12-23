import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

// lib/http/api.ts 在构建期要求 NEXT_PUBLIC_API_URL；测试只验证参数转换，不发真实请求。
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

// 解析钩子必须在模块链接前生效，因此这里用动态导入。
const { toRangeQuery } = await import("../features/admin-operations/operations-api.ts");
const { buildFilterQuery, hasAnyFilter, readFilters } = await import("../features/admin-operations/operations-filters.ts");

test.after(() => hooks.deregister());

const feature = (name) => readFileSync(new URL(`../features/admin-operations/${name}`, import.meta.url), "utf8");

test("查询参数只携带界面实际给出的筛选，空值不写入", () => {
  assert.deepEqual(toRangeQuery({}), {});
  assert.deepEqual(toRangeQuery({ fromDate: "2026-12-16T00:00:00+00:00" }),
    { from_date: "2026-12-16T00:00:00+00:00" });
  assert.deepEqual(toRangeQuery({ modelId: "m-1", limit: 20, offset: 40 }),
    { model_id: "m-1", limit: "20", offset: "40" });
  // 未给出的边界不设限制，空串不冒充参数。
  assert.equal("from_date" in toRangeQuery({ fromDate: "" }), false);
  assert.equal("toDate" in toRangeQuery({ toDate: undefined }), false);
});

test("筛选读取覆盖四个键，缺失时为空串", () => {
  const values = readFilters(new URLSearchParams("from_date=2026-12-16T00:00&model_id=abc"));
  assert.deepEqual(values, { from_date: "2026-12-16T00:00", to_date: "", model_id: "abc", account_id: "" });
  assert.equal(hasAnyFilter(readFilters(new URLSearchParams())), false);
  assert.equal(hasAnyFilter({ from_date: "x", to_date: "", model_id: "", account_id: "" }), true);
});

test("写回筛选时清空空值并回到第一页", () => {
  const query = buildFilterQuery(
    new URLSearchParams("model_id=old&page=3"),
    { from_date: "", to_date: "", model_id: "new", account_id: "" },
  );
  assert.ok(query.includes("model_id=new"));
  // 空值被删除，且筛选变化后重置页码，避免停留在失效页。
  assert.equal(query.includes("model_id=old"), false);
  assert.equal(query.includes("page="), false);

  // 全部清空后不再带查询串。
  assert.equal(buildFilterQuery(new URLSearchParams("model_id=x&from_date=y"),
    { from_date: "", to_date: "", model_id: "", account_id: "" }), "");
});

test("四个查询界面接入真实接口，app 层只做装配", () => {
  const overview = feature("operations-overview.tsx");
  const modelUsage = feature("model-usage-board.tsx");
  const consumption = feature("consumption-board.tsx");
  const detailBoard = feature("model-usage-detail-board.tsx");
  const api = feature("operations-api.ts");

  // 业务组件读取各自真实接口。
  assert.ok(overview.includes("/site/admin/operations/overview"));
  assert.ok(api.includes("/model-usage"));
  assert.ok(api.includes("/model-usage/events"));
  assert.ok(api.includes("/consumption"));
  assert.ok(api.includes('base = "/site/admin"'));
  assert.ok(modelUsage.includes("fetchModelUsage"));
  assert.ok(detailBoard.includes("fetchUsageEvents"));
  assert.ok(consumption.includes("fetchConsumption"));

  // app 层页面只装配业务组件，不内联业务实现。
  const overviewPage = readFileSync(new URL("../app/admin/page.tsx", import.meta.url), "utf8");
  assert.ok(overviewPage.includes("AdminOverviewContent"));
  assert.equal(overviewPage.includes("/site/admin/overview"), false);

  const modelUsagePage = readFileSync(new URL("../app/admin/model-usage/page.tsx", import.meta.url), "utf8");
  assert.ok(modelUsagePage.includes("ModelUsageBoard"));

  const consumptionPage = readFileSync(new URL("../app/admin/consumption/page.tsx", import.meta.url), "utf8");
  assert.ok(consumptionPage.includes("ConsumptionBoard"));

  const detailPage = readFileSync(new URL("../app/admin/unified-models/[id]/usage/page.tsx", import.meta.url), "utf8");
  assert.ok(detailPage.includes("ModelUsageDetailBoard"));
});

test("概览首屏用今日口径，近 30 天注册归入账号状态不混入今日指标", () => {
  const overview = feature("operations-overview.tsx");
  const today = overview.slice(overview.indexOf("function TodayMetrics"), overview.indexOf("function AccountStatus"));
  // 今日指标只呈现今日字段，不含近 30 天注册。
  assert.ok(today.includes("metered_active_accounts"));
  assert.ok(today.includes("consumed_credits"));
  assert.equal(today.includes("users_registered_30d"), false);
  assert.equal(today.includes("近 30 天注册"), false);
  // 近 30 天注册保留在账号状态区，符合规范第 3.2 节。
  const accounts = overview.slice(overview.indexOf("function AccountStatus"), overview.indexOf("function ModelReadiness"));
  assert.ok(accounts.includes("近 30 天注册"));
  assert.ok(accounts.includes("users_registered_30d"));
});

test("概览待办与下钻链接指向可执行目标且口径如实", () => {
  const overview = feature("operations-overview.tsx");

  // 未就绪模型必须下钻到就绪筛选，而不是仅指向列表根路径。
  assert.ok(overview.includes("/admin/unified-models?readiness=attention"));
  // 图片核对直达实际核对区，不指向供应商线路页。
  assert.ok(overview.includes("/admin/default-models?section=image-review"));
  // 待扣记录不伪造等价明细：href 由后端给出，界面明确只给同口径汇总。
  assert.match(overview, /目标页只给出待扣用量汇总/);
  assert.ok(overview.includes("TODO_HREFS[todo.key] ?? todo.href"));
});

test("服务运行状态 unknown 如实标注，不虚构健康", () => {
  const overview = feature("operations-overview.tsx");
  assert.ok(overview.includes("暂无运行监测数据"));
  // 配置状态与运行状态分开两列展示。
  assert.ok(overview.includes("配置状态"));
  assert.ok(overview.includes("运行状态"));
  // 配置状态文案不把 unknown 说成正常或健康。
  assert.ok(overview.includes("状态未知"));
  assert.equal(/运行状态.*正常|运行状态.*健康/.test(overview), false);
});

test("概览今日结算成本毛利取自 today.model_usage，缺数据不报零", () => {
  const overview = feature("operations-overview.tsx");
  // 四类指标均取自 today.model_usage 的 covered_* 字段。
  assert.ok(overview.includes("today.model_usage"));
  // 覆盖指标为 null 时显示占位符，不显示 0。
  assert.match(overview, /usage\.covered_settled_credits \?\? "—"/);
  assert.match(overview, /usage\.covered_cost_credits \?\? "—"/);
  assert.match(overview, /usage\.covered_gross_margin_credits \?\? "—"/);
  // 会计覆盖率按已结算且有成本的事件数 / 已结算事件数。
  assert.ok(overview.includes("usage.cost_covered_events} / {usage.settled_events"));
  // 缺冻结成本的已结算事件单独提示，不当作零成本。
  assert.ok(overview.includes("usage.settled_without_cost_events"));
  assert.match(overview, /缺数据不等于零成本/);
  // 覆盖指标为 null 时显示占位符，不显示 0。
  assert.equal(overview.includes("covered_cost_credits ?? 0"), false);
});

test("模型用量页缺成本与无覆盖不报零，待扣只给汇总", () => {
  const modelUsage = feature("model-usage-board.tsx");
  // 覆盖指标为空时显示占位符，不报零。
  assert.ok(modelUsage.includes('summary.covered_cost_credits ?? "—"'));
  assert.ok(modelUsage.includes('summary.covered_gross_margin_credits ?? "—"'));
  // 用量缺失与结果未确认如实提示，零不表示所有调用都有凭据。
  assert.ok(modelUsage.includes("用量缺失"));
  assert.ok(modelUsage.includes("调用结果未确认"));
  // 待扣只给汇总，明确不冒充逐笔明细。
  assert.ok(modelUsage.includes("待扣请求明细"));
});

test("用量明细按冻结线路下钻且结算状态三分类不伪装", () => {
  const detailBoard = feature("model-usage-detail-board.tsx");
  // mapping_id 下钻到供应商线路页，连接与映射 ID 不混用。
  assert.ok(detailBoard.includes("/admin/model-connections/"));
  assert.ok(detailBoard.includes("mapping_id="));
  // 结算状态三分类，待扣与未知不伪装成已结算。
  assert.ok(detailBoard.includes("已结算"));
  assert.ok(detailBoard.includes("待扣"));
  assert.ok(detailBoard.includes("状态未知"));
  // 缺冻结成本如实标注，不报零毛利。
  assert.ok(detailBoard.includes("无冻结成本"));
  assert.ok(detailBoard.includes('usage.gross_margin_credits : "—"'));
});

test("消费记录只列实际借记并说明模型筛选口径", () => {
  const consumption = feature("consumption-board.tsx");
  assert.ok(consumption.includes("用量结算"));
  assert.ok(consumption.includes("存储套餐"));
  // 模型筛选下整笔流水只出现一次，不代表该模型独占收入。
  assert.ok(consumption.includes("不代表该模型独占收入"));
  // 金额保留账本负数符号，不做正数美化。
  assert.ok(consumption.includes("row.amount"));
});
