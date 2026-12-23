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
const {
  buildSystemFilterQuery,
  hasAnySystemFilter,
  readSystemFilters,
  SYSTEM_FILTER_KEYS,
} = await import("../features/admin/system/system-filters.ts");

test.after(() => hooks.deregister());

const feature = (name) => {
  const folder = /^(payment|recharge)/.test(name) ? 'payments' : name.startsWith('site-auth') ? 'auth' : 'admin/system';
  return readFileSync(new URL(`../features/${folder}/${name}`, import.meta.url), "utf8");
};

test("审计筛选只携带界面实际给出的值，空值不写入", () => {
  assert.deepEqual(readSystemFilters(new URLSearchParams()), {
    actor_id: "",
    action: "",
    target_type: "",
    result: "",
    from_date: "",
    to_date: "",
  });
  const values = readSystemFilters(new URLSearchParams("actor_id=u-1&result=failed"));
  assert.equal(values.actor_id, "u-1");
  assert.equal(values.result, "failed");
  assert.equal(values.action, "");
});

test("筛选键覆盖六个查询维度，声明顺序稳定", () => {
  assert.deepEqual([...SYSTEM_FILTER_KEYS], ["actor_id", "action", "target_type", "result", "from_date", "to_date"]);
});

test("是否已有筛选：空值集合为 false，任一非空为 true", () => {
  assert.equal(hasAnySystemFilter(readSystemFilters(new URLSearchParams())), false);
  assert.equal(hasAnySystemFilter({ actor_id: "", action: "", target_type: "", result: "", from_date: "", to_date: "" }), false);
  assert.equal(hasAnySystemFilter({ actor_id: "x", action: "", target_type: "", result: "", from_date: "", to_date: "" }), true);
});

test("写回筛选时清空空值并回到第一页", () => {
  const query = buildSystemFilterQuery(
    new URLSearchParams("actor_id=old&page=3"),
    { actor_id: "new", action: "", target_type: "", result: "", from_date: "", to_date: "" },
  );
  assert.ok(query.includes("actor_id=new"));
  // 空值被删除，且筛选变化后重置页码，避免停留在失效页。
  assert.equal(query.includes("actor_id=old"), false);
  assert.equal(query.includes("page="), false);

  // 全部清空后不再带查询串。
  assert.equal(
    buildSystemFilterQuery(new URLSearchParams("actor_id=x&result=y"),
      { actor_id: "", action: "", target_type: "", result: "", from_date: "", to_date: "" }),
    "",
  );
});

test("筛选写回保留与筛选无关的参数", () => {
  const query = buildSystemFilterQuery(
    new URLSearchParams("preset=recent&actor_id=old"),
    { actor_id: "new", action: "", target_type: "", result: "", from_date: "", to_date: "" },
  );
  assert.ok(query.includes("preset=recent"));
  assert.ok(query.includes("actor_id=new"));
});

test("审计页只装配业务组件，app 层不内联业务实现", () => {
  const auditPage = readFileSync(new URL("../app/admin/audit/page.tsx", import.meta.url), "utf8");
  assert.ok(auditPage.includes("AuditBoard"));
  assert.equal(auditPage.includes("/site/admin/audit"), false);
  assert.equal(auditPage.includes("admin-filters"), false);

  const board = feature("audit-board.tsx");
  assert.ok(board.includes("/site/admin/audit"));
  assert.ok(board.includes("useUrlSystemFilters"));
});

test("审计页沿用后台统一控件并处理空态与分页", () => {
  const board = feature("audit-board.tsx");
  assert.ok(board.includes("AdminHeading"));
  assert.ok(board.includes("AdminLoad"));
  assert.ok(board.includes("Pagination"));
  assert.ok(board.includes("admin-empty"));
  // 结果标签除颜色外带文字，不只依赖 data-danger。
  assert.ok(board.includes("成功"));
  assert.ok(board.includes("失败"));
  assert.ok(board.includes("已阻止"));
});

test("审计动作与对象标签覆盖现有写操作，不遗漏已接入域", () => {
  const board = feature("audit-board.tsx");
  // 支付、充值、认证、存储、模型等既有审计动作都应可读。
  for (const label of ["更新支付渠道设置", "更新充值设置", "更新认证配置", "更新文件存储配置", "更新站点设置", "调整账号积分"]) {
    assert.ok(board.includes(label), `缺少动作标签：${label}`);
  }
  // 对象类型覆盖支付、认证、用户等既有 target_type。
  for (const label of ["支付渠道", "充值设置", "认证配置", "用户", "标准模型"]) {
    assert.ok(board.includes(label), `缺少对象标签：${label}`);
  }
});

test("支付页只装配内容组件，渠道与充值实现都在 features", () => {
  const paymentsPage = readFileSync(new URL("../app/admin/payments/page.tsx", import.meta.url), "utf8");
  assert.ok(paymentsPage.includes("PaymentBoard"));
  assert.equal(paymentsPage.includes("provider-form"), false);
  assert.equal(paymentsPage.includes("/site/admin/payments"), false);

  const board = feature("payment-board.tsx");
  assert.ok(board.includes("RechargeSettings"));
  assert.ok(board.includes("/site/admin/payments"));
  assert.ok(board.includes("useAdminChanges"));
});

test("支付页危险操作都经确认框，不直接执行", () => {
  const board = feature("payment-board.tsx");
  assert.ok(board.includes("ConfirmActions"));
  // 清除密钥先确认再提交 clear_secret。
  assert.ok(board.includes("清除支付密钥"));
  assert.ok(board.includes("clear_secret"));
  // 切换渠道前先确认放弃未保存修改。
  assert.ok(board.includes("放弃未保存的修改"));
});

test("充值页签保留档位与付款方式的原有操作", () => {
  const recharge = feature("recharge-settings.tsx");
  assert.ok(recharge.includes("添加档位"));
  assert.ok(recharge.includes("添加方式"));
  assert.ok(recharge.includes("允许用户自定义充值金额"));
  assert.ok(recharge.includes("custom_credits_per_yuan"));
  assert.ok(recharge.includes("放弃修改并重新加载"));
});

test("认证页只装配内容组件，敏感字段保护不减", () => {
  const authPage = readFileSync(new URL("../app/admin/auth/page.tsx", import.meta.url), "utf8");
  assert.ok(authPage.includes("SiteAuthConsole"));
  assert.equal(authPage.includes("site-auth-form"), false);

  const console = feature("site-auth-console.tsx");
  assert.ok(console.includes("useAdminChanges"));
  // 敏感字段只回显「已配置」，不展示明文。
  assert.ok(console.includes("已配置，留空保留"));
  assert.ok(console.includes("清除已保存的 SMTP 密码"));
  assert.ok(console.includes("清除已保存的 AppKey"));
  // 清除必须显式确认。
  assert.ok(console.includes("确认清除"));
  assert.ok(console.includes("ConfirmActions"));
});

test("认证清除凭据走确认按钮，不再是可静默勾选的裸复选框", () => {
  const console = feature("site-auth-console.tsx");
  // 清除动作以按钮触发确认框，而不是直接改变 clear 状态的 checkbox。
  assert.ok(console.includes("onClick={() => setConfirmClearPassword(true)}"));
  assert.ok(console.includes("onClick={() => setConfirmClearAppKey(true)}"));
  assert.equal(/type="checkbox"[^>]*checked=\{clearPassword\}/.test(console), false);
  assert.equal(/type="checkbox"[^>]*checked=\{clearAppKey\}/.test(console), false);
});

test("认证页签切换不静默吞掉点击，离开页面仍由壳体拦截", () => {
  const console = feature("site-auth-console.tsx");
  // 三段配置共用同一份草稿，切换不丢内容，因此不得用 dirty 直接 return 造成点击无响应。
  assert.equal(console.includes("if (dirty) return;"), false);
  assert.ok(console.includes("离开本页的未保存拦截由 useAdminChanges 与壳体守卫负责"));
});

test("支付页签切换会丢弃草稿，因此必须先确认", () => {
  const board = feature("payment-board.tsx");
  // 渠道表单随页签卸载，切换前必须显式放弃。
  assert.ok(board.includes("if (!dirty) selectProvider(key);"));
  assert.ok(board.includes("else setPendingProvider(key);"));
});

test("认证配置保存只提交已知字段，不泄露凭据元数据", () => {
  const console = feature("site-auth-console.tsx");
  // 只保留 smtp/wechat/policy 三段的明确字段，排除 has_password / callback_url 等回退元数据。
  assert.ok(console.includes("has_password: _hasPassword"));
  assert.ok(console.includes("has_app_key: _hasAppKey"));
  assert.ok(console.includes("callback_url: _callback"));
});

test("系统管理共用组件提供统一确认与反馈控件", () => {
  const feedback = feature("system-feedback.tsx");
  assert.ok(feedback.includes("ConfirmActions"));
  assert.ok(feedback.includes("danger"));
  // 危险按钮带明确确认语义，不是直接执行。
  assert.ok(feedback.includes("confirmLabel"));
  assert.ok(feedback.includes("admin-system-feedback"));
});

test("系统管理共用样式提供确认按钮组与反馈条", () => {
  const css = feature("system.css");
  assert.ok(css.includes("admin-system-actions"));
  assert.ok(css.includes("admin-system-feedback"));
  // 触控目标在窄屏补齐，不小于 44px。
  assert.ok(css.includes("--form-touch-height"));
});
