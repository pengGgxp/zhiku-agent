/** 后台概览、模型用量与消费记录的只读数据契约。金额一律使用十进制字符串。 */

export type Credits = string;

/** `GET /site/admin/operations/overview` 的账号口径（复用原 /overview）。 */
export type OverviewAccounts = {
  users_total: number;
  users_registered_30d: number;
  users_unverified: number;
  users_suspended: number;
};

export type OverviewToday = {
  from_date: string;
  to_date: string;
  timezone: string;
  active_accounts: number;
  metered_active_accounts: number;
  model_calls: number;
  consumed_credits: Credits;
  model_usage: ModelUsageSummary;
  measurement_gaps: ModelMeasurementGaps;
};

export type OverviewReadiness = {
  total: number;
  ready: number;
  partial: number;
  blocked: number;
};

export type OverviewTodo = {
  key: "pending_feedback" | "image_review" | "pending_settlements" | "blocked_models";
  count: number;
  href: string;
};

export type ConfigurationStatus = "configured" | "disabled" | "incomplete" | "unknown";

export type OverviewService = {
  key: "model_serving" | "web_search" | "storage" | "payments" | "cloud_computer";
  configuration_status: ConfigurationStatus;
  runtime_status: "unknown";
  href: string;
};

export type OverviewRecentChange = {
  id: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  created_at: string;
};

export type OverviewData = {
  accounts: OverviewAccounts;
  today: OverviewToday;
  model_readiness: OverviewReadiness;
  todos: OverviewTodo[];
  services: OverviewService[];
  recent_changes: OverviewRecentChange[];
};

/** 用量聚合对象，结算状态三分类互斥。 */
export type ModelUsageSummary = {
  events: number;
  model_calls: number;
  usage_units: UsageUnitRow[];
  settled_events: number;
  pending_events: number;
  unknown_events: number;
  settled_credits: Credits;
  pending_credits: Credits;
  unknown_credits: Credits;
  cost_covered_events: number;
  settled_without_cost_events: number;
  covered_settled_credits: Credits | null;
  covered_cost_credits: Credits | null;
  covered_gross_margin_credits: Credits | null;
};

export type UsageUnitRow = {
  capability: string;
  unit: string;
  spec_key: string | null;
  units: number;
};

export type ModelMeasurementGaps = {
  usage_missing: number;
  outcome_unknown: number;
};

export type ModelUsageRow = {
  model_id: string | null;
  model_name: string | null;
  events: number;
  model_calls: number;
  usage_units: UsageUnitRow[];
  settled_events: number;
  pending_events: number;
  unknown_events: number;
  settled_credits: Credits;
  pending_credits: Credits;
  unknown_credits: Credits;
  cost_covered_events: number;
  settled_without_cost_events: number;
  covered_settled_credits: Credits | null;
  covered_cost_credits: Credits | null;
  covered_gross_margin_credits: Credits | null;
};

export type ModelUsageList = {
  summary: ModelUsageSummary;
  measurement_gaps: ModelMeasurementGaps;
  items: ModelUsageRow[];
  total: number;
  limit: number;
  offset: number;
};

export type SettlementStatus = "settled" | "pending" | "unknown";
export type LineStatus = "active" | "archived" | "unknown";

/** 用量事件明细：`GET /site/admin/model-usage/events`。 */
export type UsageEventRow = {
  id: string;
  account_id: string;
  request_id: string | null;
  model_id: string | null;
  capability: string;
  units: number;
  unit: string | null;
  spec_key: string | null;
  credits: Credits;
  cost_credits: Credits | null;
  gross_margin_credits: Credits | null;
  mapping_id: string | null;
  connection_id: string | null;
  line_status: LineStatus;
  line_archived_at: string | null;
  settlement_status: SettlementStatus;
  settlement_source: string | null;
  ledger_entry_id: string | null;
  created_at: string;
};

export type UsageEventPage = {
  items: UsageEventRow[];
  total: number;
  limit: number;
  offset: number;
};

/** 消费流水条目：`GET /site/admin/consumption`。amount 保留账本负数符号。 */
export type ConsumptionRow = {
  id: string;
  account_id: string;
  kind: "usage_settlement" | "storage_package_purchase";
  amount: Credits;
  balance_after: Credits;
  capability: string | null;
  request_id: string | null;
  model_ids: string[];
  created_at: string;
};

export type ConsumptionList = {
  items: ConsumptionRow[];
  total: number;
  limit: number;
  offset: number;
  consumed_credits: Credits;
};

export type RangeQuery = {
  fromDate?: string;
  toDate?: string;
  modelId?: string;
  accountId?: string;
  limit?: number;
  offset?: number;
};
