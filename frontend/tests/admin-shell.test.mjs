import assert from "node:assert/strict";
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

const {
  ADMIN_NAV_GROUPS,
  LEGACY_NAV_ORIGIN,
  flattenNavItems,
  isNavActive,
  legacyNavTarget,
  navHrefs,
  normalizePathname,
  resolveActiveGroup,
  resolveActiveHref,
} = await import("../features/admin-shell/navigation.ts");

test.after(() => hooks.deregister());

test("导航分组覆盖任务书的全部入口且顺序一致", () => {
  assert.deepEqual(
    ADMIN_NAV_GROUPS.map((group) => group.key),
    ["overview", "models", "people", "billing", "resources", "system"],
  );
  assert.deepEqual(navHrefs(), [
    "/admin",
    "/admin/unified-models",
    "/admin/model-connections",
    "/admin/default-models",
    "/admin/model-usage",
    "/admin/users",
    "/admin/feedback",
    "/admin/announcements",
    "/admin/pricing/template",
    "/admin/payments",
    "/admin/consumption",
    "/admin/search",
    "/admin/skills",
    "/admin/storage",
    "/admin/cloud-computer",
    "/admin/settings",
    "/admin/auth",
    "/admin/audit",
  ]);
});

test("旧入口不作为独立导航项出现，避免第二套可编辑页面", () => {
  const hrefs = navHrefs();
  for (const legacy of Object.keys(LEGACY_NAV_ORIGIN)) {
    assert.ok(!hrefs.includes(legacy), `${legacy} 不应出现在主导航`);
  }
  // 定价只保留平台计费模板一个入口，不另设「单独定价」导航项。
  assert.equal(hrefs.filter((href) => href.startsWith("/admin/pricing")).length, 1);
});

test("每个写操作只有一个日常入口：路由不重复", () => {
  const hrefs = navHrefs();
  assert.equal(new Set(hrefs).size, hrefs.length);
});

test("分组标题存在且非空", () => {
  for (const group of ADMIN_NAV_GROUPS) {
    assert.ok(group.title.length > 0);
    assert.ok(group.items.length > 0);
    for (const item of group.items) {
      assert.ok(item.label.length > 0);
      assert.ok(item.icon.length > 0);
    }
  }
  assert.equal(flattenNavItems().length, navHrefs().length);
});

test("归一化路径去掉结尾斜杠并保留根路径", () => {
  assert.equal(normalizePathname("/admin/unified-models/"), "/admin/unified-models");
  assert.equal(normalizePathname("/"), "/");
  assert.equal(normalizePathname("/admin//"), "/admin");
});

test("概览只匹配自身，不会整站高亮", () => {
  assert.equal(isNavActive("/admin", "/admin"), true);
  assert.equal(isNavActive("/admin/", "/admin"), true);
  assert.equal(isNavActive("/admin/users", "/admin"), false);
  assert.equal(isNavActive("/admin/unified-models", "/admin"), false);
});

test("选中态按最具体匹配归属", () => {
  // 模型详情子路由归「标准模型」，同时命中 /admin/unified-models 与 /admin 时取最长。
  assert.equal(resolveActiveHref("/admin/unified-models/m-1/pricing"), "/admin/unified-models");
  assert.equal(resolveActiveHref("/admin/unified-models/m-1/lines"), "/admin/unified-models");
  assert.equal(resolveActiveHref("/admin/unified-models/new"), "/admin/unified-models");
  assert.equal(resolveActiveHref("/admin/model-connections/c-1/models"), "/admin/model-connections");
  assert.equal(resolveActiveHref("/admin/users/u-1"), "/admin/users");
  assert.equal(resolveActiveHref("/admin"), "/admin");
});

test("旧入口按归属映射落到目标项", () => {
  assert.equal(resolveActiveHref("/admin/models"), "/admin/model-connections");
  assert.equal(resolveActiveHref("/admin/models/new"), "/admin/model-connections");
  assert.equal(resolveActiveHref("/admin/models/connections/c-1"), "/admin/model-connections");
  assert.equal(resolveActiveHref("/admin/pricing"), "/admin/pricing/template");
  assert.equal(resolveActiveHref("/admin/pricing/anything"), "/admin/pricing/template");
  assert.equal(
    resolveActiveHref("/admin/unified-models/search-defaults"),
    "/admin/default-models",
  );
  assert.equal(legacyNavTarget("/admin/models"), "/admin/model-connections");
  assert.equal(legacyNavTarget("/admin/model-usage"), null);
});

test("检索默认深链不会被误判成模型列表", () => {
  // search-defaults 是旧定向入口，归属默认模型；真实模型 ID 仍归标准模型。
  assert.equal(resolveActiveHref("/admin/unified-models/m-1"), "/admin/unified-models");
  assert.equal(resolveActiveHref("/admin/unified-models/search-defaults/"), "/admin/default-models");
});

test("未登记路径不显示任何选中态", () => {
  assert.equal(resolveActiveHref("/admin/not-registered"), null);
  assert.equal(resolveActiveHref("/"), null);
  assert.equal(resolveActiveHref("/chat"), null);
  assert.equal(resolveActiveGroup("/admin/not-registered"), null);
});

test("分组标题跟随当前路径解析", () => {
  assert.equal(resolveActiveGroup("/admin")?.key, "overview");
  assert.equal(resolveActiveGroup("/admin/unified-models/m-1/usage")?.key, "models");
  assert.equal(resolveActiveGroup("/admin/consumption")?.key, "billing");
  assert.equal(resolveActiveGroup("/admin/audit")?.key, "system");
  assert.equal(resolveActiveGroup("/admin/models")?.key, "models");
});

test("整屏只有一个选中项", () => {
  const paths = [
    "/admin",
    "/admin/unified-models",
    "/admin/unified-models/m-1/settings",
    "/admin/model-connections/c-1",
    "/admin/default-models",
    "/admin/model-usage",
    "/admin/users",
    "/admin/announcements",
    "/admin/pricing/template",
    "/admin/consumption",
    "/admin/cloud-computer",
    "/admin/audit",
    "/admin/models",
    "/admin/pricing",
  ];
  for (const path of paths) {
    const active = resolveActiveHref(path);
    const matches = navHrefs().filter((href) => isNavActive(path, href));
    if (active && matches.length) {
      assert.equal(matches.length, 1, `${path} 命中多个导航项：${matches.join(", ")}`);
      assert.equal(matches[0], active);
    }
  }
});
