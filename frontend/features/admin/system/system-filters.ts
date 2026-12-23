/** 系统管理分组（计费支付渠道、登录认证、站点审计）的筛选参数读写。
 *
 * 纯函数，不依赖 React 与 Next，便于直接单测；筛选值写回 URL 的时机由
 * 使用方在提交时控制（见 system-filter-hook.ts）。
 */

/** 可写回 URL 的筛选键。 */
export type SystemFilterKey =
  | "actor_id"
  | "action"
  | "target_type"
  | "result"
  | "from_date"
  | "to_date";

/** 一组筛选值，空串表示未设置。 */
export type SystemFilterValues = Record<SystemFilterKey, string>;

/** 全部筛选键，保持声明顺序。 */
export const SYSTEM_FILTER_KEYS: readonly SystemFilterKey[] = [
  "actor_id",
  "action",
  "target_type",
  "result",
  "from_date",
  "to_date",
] as const;

/**
 * 从 URL 读取筛选值，缺失时为空串。
 *
 * Args:
 *   searchParams: 当前 URL 的搜索参数。
 *
 * Returns:
 *   与键一一对应的筛选值；未出现的键为空串。
 */
export function readSystemFilters(searchParams: URLSearchParams): SystemFilterValues {
  const values = {} as SystemFilterValues;
  for (const key of SYSTEM_FILTER_KEYS) {
    values[key] = searchParams.get(key) ?? "";
  }
  return values;
}

/**
 * 是否已有任意非空筛选值。
 *
 * Args:
 *   values: 筛选值集合。
 *
 * Returns:
 *   任意一项非空（去除首尾空白后）返回 true。
 */
export function hasAnySystemFilter(values: SystemFilterValues): boolean {
  return Object.values(values).some((value) => value.trim() !== "");
}

/**
 * 生成写回 URL 后的查询串（不含前导 `?`）。
 *
 * 空值被删除；筛选变化后重置页码，避免停留在已失效的页码。保留与筛选无关的参数。
 *
 * Args:
 *   searchParams: 当前 URL 的搜索参数。
 *   values: 目标筛选值。
 *
 * Returns:
 *   可直接拼到路径后的查询串；全部清空时返回空串。
 */
export function buildSystemFilterQuery(
  searchParams: URLSearchParams,
  values: SystemFilterValues,
): string {
  const next = new URLSearchParams(searchParams);
  for (const [key, value] of Object.entries(values)) {
    if (value.trim() !== "") next.set(key, value.trim());
    else next.delete(key);
  }
  next.delete("page");
  return next.size ? `?${next}` : "";
}
