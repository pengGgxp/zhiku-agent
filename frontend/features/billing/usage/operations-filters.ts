/** 后台用量与消费页面的筛选参数读写。
 *
 * 纯函数，不依赖 React 与 Next，便于直接单测；筛选值写回 URL 的时机由
 * 使用方在提交时控制（见 operations-filter-hook.ts）。
 */

/** 可写回 URL 的查询键。 */
export type FilterKeys = "from_date" | "to_date" | "model_id" | "account_id";

export type FilterValues = {
  from_date: string;
  to_date: string;
  model_id: string;
  account_id: string;
};

/** 从 URL 读取筛选值，缺失时为空串。 */
export function readFilters(searchParams: URLSearchParams): FilterValues {
  return {
    from_date: searchParams.get("from_date") ?? "",
    to_date: searchParams.get("to_date") ?? "",
    model_id: searchParams.get("model_id") ?? "",
    account_id: searchParams.get("account_id") ?? "",
  };
}

/** 是否已有任意筛选值。 */
export function hasAnyFilter(values: FilterValues): boolean {
  return Object.values(values).some((value) => value.trim() !== "");
}

/**
 * 生成写回 URL 后的查询串（不含前导 `?`）。
 *
 * 空值被删除；筛选变化后重置页码，避免停留在已失效的页码。
 *
 * Args:
 *   searchParams: 当前 URL 的搜索参数。
 *   values: 目标筛选值。
 *
 * Returns:
 *   可直接拼到路径后的查询串；全部清空时返回空串。
 */
export function buildFilterQuery(searchParams: URLSearchParams, values: FilterValues): string {
  const next = new URLSearchParams(searchParams);
  for (const [key, value] of Object.entries(values)) {
    if (value.trim() !== "") next.set(key, value.trim());
    else next.delete(key);
  }
  next.delete("page");
  return next.size ? `?${next}` : "";
}
