/** 后台概览、模型用量与消费记录的真实接口调用。全部为只读 GET。 */

import { request } from "../../../lib/http/api";
import type {
  ConsumptionList, ConsumptionRow, OverviewData, OverviewTodo, RangeQuery,
  UsageEventPage, UsageEventRow, ModelUsageList, ModelUsageRow,
} from "./operations-types";

const base = "/site/admin";

/** 把界面筛选转换为后端查询参数；时间边界使用带时区的 ISO 字符串。 */
export function toRangeQuery(query: RangeQuery): Record<string, string> {
  const params: Record<string, string> = {};
  if (query.fromDate) params.from_date = query.fromDate;
  if (query.toDate) params.to_date = query.toDate;
  if (query.modelId) params.model_id = query.modelId;
  if (query.accountId) params.account_id = query.accountId;
  if (query.limit !== undefined) params.limit = String(query.limit);
  if (query.offset !== undefined) params.offset = String(query.offset);
  return params;
}

function get<T>(path: string, params: Record<string, string> = {}, signal?: AbortSignal): Promise<T> {
  const search = new URLSearchParams(params);
  const suffix = search.size ? `?${search}` : "";
  return request<T>(`${base}${path}${suffix}`, { signal });
}

export const fetchOperationsOverview = (signal?: AbortSignal) =>
  get<OverviewData>("/operations/overview", {}, signal);

export const fetchModelUsage = (query: RangeQuery = {}, signal?: AbortSignal) =>
  get<ModelUsageList>("/model-usage", toRangeQuery(query), signal);

export const fetchUsageEvents = (query: RangeQuery = {}, signal?: AbortSignal) =>
  get<UsageEventPage>("/model-usage/events", toRangeQuery(query), signal);

export const fetchConsumption = (query: RangeQuery = {}, signal?: AbortSignal) =>
  get<ConsumptionList>("/consumption", toRangeQuery(query), signal);

export type { ConsumptionList, ConsumptionRow, OverviewData, OverviewTodo, RangeQuery, UsageEventPage,
  UsageEventRow, ModelUsageList, ModelUsageRow } from "./operations-types";
