// 后台导航信息架构（阶段二壳体，task-95）。
//
// 这里是后台导航的唯一事实来源：分组、目标路由、图标标识与「最具体匹配」高亮规则。
// 壳体组件只负责渲染与交互，路由归属判定全部集中在本文件，便于单测与跨任务复用。
// 依据：docs/tasks/admin-center.md 的导航与路由映射、docs/admin-experience.md 第 2 节。
//
// 约束：
// - 一个写操作只有一个日常入口，因此每个目标路由只出现一次；
// - 旧入口（/admin/models、/admin/pricing、/admin/unified-models/search-defaults）不再
//   作为独立导航项，只保留「归属映射」，让旧 URL 期间仍能高亮到正确的目标项；
// - 本文件不依赖 React 与 lucide，可在 Node 直接单测。

/** 导航图标标识；具体组件在壳体里映射，避免数据层绑定 UI 依赖。 */
export type AdminNavIcon =
  | "overview"
  | "models"
  | "suppliers"
  | "defaults"
  | "usage"
  | "users"
  | "feedback"
  | "announcements"
  | "pricing"
  | "payments"
  | "consumption"
  | "search"
  | "skills"
  | "storage"
  | "cloud"
  | "settings"
  | "auth"
  | "audit";

/** 单个导航项。`href` 是目标路由，也是选中判定的唯一依据。 */
export type AdminNavItem = {
  href: string;
  label: string;
  icon: AdminNavIcon;
};

/** 导航分组；分组只组织导航，不对应额外空页。 */
export type AdminNavGroup = {
  key: string;
  title: string;
  items: AdminNavItem[];
};

/** 后台主导航，顺序即侧栏顺序，与任务书的分组一致。 */
export const ADMIN_NAV_GROUPS: AdminNavGroup[] = [
  {
    key: "overview",
    title: "概览",
    items: [{ href: "/admin", label: "概览", icon: "overview" }],
  },
  {
    key: "models",
    title: "模型服务",
    items: [
      { href: "/admin/unified-models", label: "标准模型", icon: "models" },
      { href: "/admin/model-connections", label: "供应商", icon: "suppliers" },
      { href: "/admin/default-models", label: "默认模型", icon: "defaults" },
      { href: "/admin/model-usage", label: "用量成本", icon: "usage" },
    ],
  },
  {
    key: "people",
    title: "用户与运营",
    items: [
      { href: "/admin/users", label: "用户", icon: "users" },
      { href: "/admin/feedback", label: "意见反馈", icon: "feedback" },
      { href: "/admin/announcements", label: "公告", icon: "announcements" },
    ],
  },
  {
    key: "billing",
    title: "计费支付",
    items: [
      { href: "/admin/pricing/template", label: "平台计费", icon: "pricing" },
      { href: "/admin/payments", label: "充值支付", icon: "payments" },
      { href: "/admin/consumption", label: "消费记录", icon: "consumption" },
    ],
  },
  {
    key: "resources",
    title: "能力资源",
    items: [
      { href: "/admin/search", label: "联网搜索", icon: "search" },
      { href: "/admin/skills", label: "技能", icon: "skills" },
      { href: "/admin/storage", label: "存储", icon: "storage" },
      { href: "/admin/cloud-computer", label: "云电脑", icon: "cloud" },
    ],
  },
  {
    key: "system",
    title: "系统管理",
    items: [
      { href: "/admin/settings", label: "站点设置", icon: "settings" },
      { href: "/admin/auth", label: "认证与登录", icon: "auth" },
      { href: "/admin/audit", label: "站点审计", icon: "audit" },
    ],
  },
];

/** 全部导航项，按分组顺序展开。 */
export function flattenNavItems(groups: AdminNavGroup[] = ADMIN_NAV_GROUPS): AdminNavItem[] {
  return groups.flatMap((group) => group.items);
}

/** 全部导航路由。 */
export function navHrefs(groups: AdminNavGroup[] = ADMIN_NAV_GROUPS): string[] {
  return flattenNavItems(groups).map((item) => item.href);
}

/**
 * 旧入口到目标导航项的归属映射。
 *
 * 迁移桥由对应任务在路由层实现（旧 URL 直接跳转），壳体只保证在旧 URL 上
 * 仍高亮到正确的目标项，不出现「有页面、无归属」或同时高亮两项。
 */
export const LEGACY_NAV_ORIGIN: Record<string, string> = {
  "/admin/models": "/admin/model-connections",
  "/admin/pricing": "/admin/pricing/template",
  "/admin/unified-models/search-defaults": "/admin/default-models",
};

/** 归一化路径：去掉结尾斜杠（根路径除外），保证比较一致。 */
export function normalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/** 导航项是否覆盖该路径。`/admin` 只匹配自身，避免整站高亮。 */
export function isNavActive(pathname: string, href: string): boolean {
  const path = normalizePathname(pathname);
  const target = normalizePathname(href);
  if (target === "/admin") return path === "/admin";
  return path === target || path.startsWith(`${target}/`);
}

/** 旧入口归属：先精确匹配，再按前缀匹配，避免 `/admin/models` 误吞其他路径。 */
export function legacyNavTarget(pathname: string): string | null {
  const path = normalizePathname(pathname);
  if (LEGACY_NAV_ORIGIN[path]) return LEGACY_NAV_ORIGIN[path];
  let best: string | null = null;
  for (const [origin, target] of Object.entries(LEGACY_NAV_ORIGIN)) {
    if (path.startsWith(`${origin}/`) && (!best || origin.length > best.length)) best = origin;
  }
  return best ? LEGACY_NAV_ORIGIN[best] : null;
}

/**
 * 解析当前路径唯一对应的导航项路由。
 *
 * 规则（docs/admin-experience.md 第 2 节）：
 * 1. 候选集合同时包含导航路由与旧入口前缀，命中多项时取最具体匹配（路由最长者），
 *    例如 `/admin/unified-models/{id}/pricing` 归「标准模型」而不是更短的 `/admin`；
 * 2. 旧入口比所属导航项更具体时按归属映射落到目标项，例如
 *    `/admin/unified-models/search-defaults` 归「默认模型」而不是「标准模型」；
 * 3. 都不匹配时返回 `null`，壳体不显示任何选中态。
 *
 * Args:
 *   pathname: 当前路由路径。
 *   groups: 参与判定的分组，默认使用主导航。
 *
 * Returns:
 *   唯一选中的导航项 `href`，或 `null`。
 */
export function resolveActiveHref(pathname: string, groups: AdminNavGroup[] = ADMIN_NAV_GROUPS): string | null {
  const path = normalizePathname(pathname);
  // 旧入口前缀参与「最长匹配」，否则它所属的更短导航前缀会抢走选中态。
  const candidates = [...navHrefs(groups), ...Object.keys(LEGACY_NAV_ORIGIN)];
  const best = candidates
    .filter((href) => isNavActive(path, href))
    .sort((a, b) => b.length - a.length)[0];
  if (!best) return null;
  return LEGACY_NAV_ORIGIN[best] ?? best;
}

/** 当前路径的分组标题，供窄屏顶栏与文档标题使用。 */
export function resolveActiveGroup(pathname: string, groups: AdminNavGroup[] = ADMIN_NAV_GROUPS): AdminNavGroup | null {
  const active = resolveActiveHref(pathname, groups);
  if (!active) return null;
  return groups.find((group) => group.items.some((item) => item.href === active)) ?? null;
}
