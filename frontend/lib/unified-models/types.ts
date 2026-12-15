/** 统一模型目录的公共能力与 API 数据结构。金额、倍率均以十进制字符串传输。 */
export const MODEL_CAPABILITIES = [
  "chat",
  "image_generation",
  "image_edit",
  "embedding",
  "rerank",
] as const;

export type ModelCapability = (typeof MODEL_CAPABILITIES)[number];
export type DecimalString = string;
export type PriceUnit = "tokens" | "requests" | "free" | "images" | "spec";

export type ModelPrice = {
  unit: PriceUnit;
  unit_size: number;
  credits_per_unit: DecimalString | null;
  enabled: boolean;
  /** 图片按规格收费时存在；生成/编辑按能力独立配置，规格键为 size:quality。 */
  specs?: ImagePriceSpec[];
};

export type ChatPrices = Partial<Record<"input_tokens" | "cached_input_tokens" | "output_tokens", ModelPrice>>;
export type ModelPrices = Partial<Record<Exclude<ModelCapability, "chat">, ModelPrice>> & { chat?: ChatPrices };

export type ImagePriceSpec = {
  key: string;
  label: string;
  unit_size: number;
  credits_per_unit: DecimalString | null;
};

export type CatalogModel = {
  id: string;
  name: string;
  capabilities: ModelCapability[];
  prices: ModelPrices;
  cost_prices: ModelPrices;
  sales_multiplier: DecimalString;
  version: number;
  source_key?: string | null;
  source_metadata?: Record<string, unknown>;
};

export type ModelList = Page<CatalogModel>;
export type ModelListQuery = { q?: string; capability?: ModelCapability; limit?: number; offset?: number };

/** 站点检索默认项；使用标准模型 ID，两个 null 分别表示环境向量模型与不重排。 */
export type SearchModelDefaults = {
  embedding_model_id: string | null;
  rerank_model_id: string | null;
  version: number;
};

export type ModelWrite = {
  name: string;
  capabilities: ModelCapability[];
  prices?: ModelPrices;
  cost_prices?: ModelPrices;
  sales_multiplier?: DecimalString;
};

export type ModelPriceDraft = {
  version: number;
  prices: ModelPrices;
  sales_multiplier: DecimalString;
};
export type ModelPriceApply = ModelPriceDraft & { confirm_price_conflicts: boolean; preview_token?: string };

export type PricePreview = {
  preview_token: string;
  items: { capability: ModelCapability; old_price: ModelPrice | ChatPrices | null;
    new_price: ModelPrice | ChatPrices | null; affected_mappings: string[] }[];
  legacy_conflicts: { mapping_id: string; legacy_price: unknown; proposed_price: unknown; kind: string }[];
  requires_confirmation: boolean;
};

export type ModelUsage = {
  id: string;
  request_id: string | null;
  /** Chat 使用底层三段 Token 事件，其余按能力逐次记录。 */
  capability: string;
  units: number;
  unit: string | null;
  credits: DecimalString;
  cost_credits: DecimalString | null;
  gross_margin_credits: DecimalString | null;
  mapping_id: string | null;
  settlement_status: "pending" | "settled";
  created_at: string;
};

export type ModelConnection = {
  id: string;
  name: string;
  website_url?: string;
  platform: string;
  api_protocol: string;
  base_url: string;
  timeout_seconds: number;
  enabled: boolean;
  has_api_key: boolean;
  default_multiplier: DecimalString;
  version: number;
  model_count?: number;
  available_model_count?: number;
};

export type ConnectionWrite = {
  name: string;
  website_url?: string;
  platform: string;
  api_protocol: string;
  base_url: string;
  timeout_seconds: number;
  enabled: boolean;
  default_multiplier: DecimalString;
  api_key?: string;
  version?: number;
};

export type ConnectionTestResult = {
  ok: boolean;
  protocol: string;
  capabilities: ModelCapability[];
  latency_ms: number;
  error_code: string | null;
  error_message: string | null;
  model_count?: number;
};

export type MappingTestInput = {
  version: number;
  connection_version: number;
  capability: ModelCapability;
  request_id: string;
  confirm_paid: true;
};

export type MappingTestResult = Pick<ConnectionTestResult, "ok" | "latency_ms" | "error_code" | "error_message"> &
  Pick<MappingTestInput, "request_id" | "capability">;

export type ModelMapping = {
  id: string;
  connection_id: string;
  connection_version: number;
  connection_name: string;
  model_id: string;
  model_name: string;
  name: string;
  model: string;
  enabled: boolean;
  published: boolean;
  priority: number;
  multiplier_override: DecimalString | null;
  effective_multiplier: DecimalString | null;
  capabilities: ModelCapability[] | null;
  effective_capabilities: ModelCapability[];
  embedding_revision: string | null;
  embedding_dimension: number | null;
  available: boolean;
  unavailable_reason: string | null;
  version: number;
};

export type MappingWrite = {
  connection_id: string;
  connection_version: number;
  model_id: string;
  name: string;
  model: string;
  enabled: boolean;
  published?: boolean;
  priority: number;
  multiplier_override: DecimalString | null;
  capabilities?: ModelCapability[] | null;
  embedding_revision?: string | null;
  embedding_dimension?: number | null;
  chat_protocol?: import("../../app/model-types").ChatProtocol | null;
  image_config?: import("../../app/model-types").ImageConfig;
  thinking?: import("../../app/model-types").ThinkingConfig;
  supports_images?: boolean;
  supports_chat?: boolean;
  context_capacity?: number | null;
  max_output_tokens?: number | null;
  version?: number;
};

export type MappingMatch = {
  upstream_model: string;
  action: "map" | "add" | "ignore";
  model_id?: string;
  name?: string;
  capabilities?: ModelCapability[] | null;
  enabled?: boolean;
  priority?: number;
  multiplier_override?: DecimalString | null;
};

export type SupplierCandidate = {
  upstream_model: string;
  action: "add" | "existing" | "ambiguous" | "unmatched";
  mapping_id?: string | null;
  model_id?: string | null;
  matches: { model_id: string; name: string;
    match: "confirmed_alias" | "cross_connection_alias" | "exact_name"; mapping_id?: string }[];
  confirmed_model_id?: string | null;
};

export type SupplierSyncPreview = {
  connection_version: number;
  preview_token: string;
  candidates: SupplierCandidate[];
  removals: { mapping_id: string; upstream_model: string; enabled: boolean }[];
};

export type SupplierSyncApply = { version: number; preview_token: string; selections: MappingMatch[] };

export type SupplierSyncApplyResult = {
  created: SupplierSyncMapping[];
  updated: SupplierSyncMapping[];
  ignored: string[];
  conflicts: { upstream_model: string; reason: string }[];
};

export type SupplierSyncMapping = { upstream_model: string; mapping_id: string; model_id: string };

export type PublicModel = {
  id: string;
  name: string;
  version: number;
  capabilities: ModelCapability[];
  available: boolean;
  prices: PublicModelPrices;
  unavailable_reason?: string | null;
  supports_images?: boolean;
  supports_tools?: boolean;
  thinking?: import("../../app/model-types").ThinkingCapability;
  context_capacity?: number | null;
  max_output_tokens?: number | null;
};

export type PublicModelPrice = Omit<ModelPrice, "enabled">;
export type PublicModelPrices = Partial<Record<Exclude<ModelCapability, "chat">, PublicModelPrice>> & {
  chat?: Partial<Record<keyof ChatPrices, PublicModelPrice>>;
};

export type PublicModelList = {
  default_model_id: string | null;
  models: PublicModel[];
};

export type Page<T> = { items: T[]; total: number; limit: number; offset: number };
