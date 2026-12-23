// 反馈筛选规范化（task-115）。
//
// 后端 `/site/admin/suggestions` 的 `category` 与 `status` 是严格 Literal
// （feature/problem/other、pending/processing/resolved），传入 "all" 或任何
// 非法值都会返回 422。本模块统一把筛选规范化：剔除 "all"、空值与非法值，
// 只保留后端接受的有效筛选，供请求 URL 与导航 URL 共用，
// 避免默认项、旧链接和分页把无效参数带到接口。

import { FEEDBACK_CATEGORIES, FEEDBACK_STATUSES } from "../auth/users/api";

/** 反馈筛选；字段为空表示不筛选。 */
export type FeedbackFilter = {
  q?: string;
  category?: string;
  status?: string;
  page?: number;
};

const isValidCategory = (value: string) =>
  FEEDBACK_CATEGORIES.some((item) => item.value === value);
const isValidStatus = (value: string) =>
  FEEDBACK_STATUSES.some((item) => item.value === value);

/**
 * 把任意输入（URL 参数或表单值）规范化为有效筛选。
 *
 * Args:
 *   input: 原始筛选值；`category`/`status` 为 "all"、空串或非法值时被剔除。
 *
 * Returns:
 *   只含后端接受字段的筛选对象；`page` 缺失或非法时归为 1。
 */
export function normalizeFeedbackFilter(input: {
  q?: string | null;
  category?: string | null;
  status?: string | null;
  page?: string | number | null;
}): FeedbackFilter {
  const filter: FeedbackFilter = {};
  const q = input.q?.trim();
  if (q) filter.q = q;
  if (input.category && isValidCategory(input.category)) filter.category = input.category;
  if (input.status && isValidStatus(input.status)) filter.status = input.status;
  const page = Number(input.page);
  if (Number.isFinite(page) && page >= 1) filter.page = Math.floor(page);
  return filter;
}

/**
 * 从 URL 搜索参数读取并规范化筛选，兼容旧链接中的 "all" 与非法值。
 */
export function readFeedbackFilter(params: URLSearchParams | string): FeedbackFilter {
  const search = params instanceof URLSearchParams ? params : new URLSearchParams(params);
  return normalizeFeedbackFilter({
    q: search.get("q"),
    category: search.get("category"),
    status: search.get("status"),
    page: search.get("page"),
  });
}

/**
 * 构建查询串：只携带有效筛选，"all" 与非法值不写入。
 *
 * Args:
 *   filter: 规范化后的筛选。
 *
 * Returns:
 *   带查询参数的字符串（无有效参数时为空串）。
 */
export function buildFeedbackQuery(filter: FeedbackFilter): string {
  const params = new URLSearchParams();
  if (filter.q) params.set("q", filter.q);
  if (filter.category) params.set("category", filter.category);
  if (filter.status) params.set("status", filter.status);
  if (filter.page && filter.page > 1) params.set("page", String(filter.page));
  return params.toString();
}
