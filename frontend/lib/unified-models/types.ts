/** 统一模型目录的公共能力与 API 数据结构。金额、倍率均以十进制字符串传输。 */
export const AUDIO_CAPABILITIES = ["speech_synthesis", "speech_recognition", "voice_cloning", "voice_design",
  "music_generation", "sound_generation", "audio_edit", "audio_separation"] as const;
export const MODEL_CAPABILITIES = [
  "chat",
  "image_generation",
  "image_edit",
  "video_generation",
  "video_edit",
  "embedding",
  "rerank",
  ...AUDIO_CAPABILITIES,
] as const;

export type ModelCapability = (typeof MODEL_CAPABILITIES)[number];
export type DecimalString = string;
export type PriceUnit = "tokens" | "requests" | "free" | "images" | "seconds" | "spec" | "ms" | "characters" | "voices" | "songs";

/** 单次总输入严格超过此门槛后，采用本档单价和该报价的单位量。 */
export type ContextPriceTier = { above_tokens: number; credits_per_unit: DecimalString };

export type ModelPrice = {
  unit: PriceUnit;
  unit_size: number;
  credits_per_unit: DecimalString | null;
  enabled: boolean;
  /** 图片按规格收费，音频按输入、输出等计量项收费。 */
  specs?: ImagePriceSpec[];
  /** 仅对话 Token 单价可分档；缺省保留原配置，显式空数组清除。 */
  context_tiers?: ContextPriceTier[];
};

export type ChatPriceDimension = "input_tokens" | "cached_input_tokens" | "output_tokens"
  | "cache_creation_input_tokens" | "cache_creation_5m_input_tokens" | "cache_creation_1h_input_tokens";
export type ChatPrices = Partial<Record<ChatPriceDimension, ModelPrice | null>>;
export type ModelPrices = Partial<Record<Exclude<ModelCapability, "chat">, ModelPrice>> & { chat?: ChatPrices };

export type ImagePriceSpec = {
  key: string;
  label: string;
  unit_size: number;
  credits_per_unit: DecimalString | null;
};

export type ModelTechnicalParameters = {
  video_protocol?: "openai_videos" | "dragonapi_minimax_h3" | "pixel_seedance_25";
  audio?: { protocol: string; max_seconds?: number; max_references?: number; streaming?: boolean };
  context_window?: number | null;
  max_input_tokens?: number | null;
  max_output_tokens?: number | null;
  input_modalities?: string[] | null;
  output_modalities?: string[] | null;
  supports_tools?: boolean | null;
  supports_reasoning?: boolean | null;
  supports_structured_output?: boolean | null;
  supports_temperature?: boolean | null;
  supports_attachments?: boolean | null;
};

export type ModelSource = {
  source: string;
  source_key: string;
  source_metadata: Record<string, unknown>;
};

export type CatalogModel = {
  id: string;
  model_key: string;
  canonical_model_id: string | null;
  name: string;
  technical_parameters: ModelTechnicalParameters & {
    thinking?: import("../../features/models/model-types").ThinkingConfig | null;
    video_config?: { seconds: number[]; sizes: string[]; first_frame: boolean } | null;
    image_config?: import("../../features/models/model-types").ImageConfig | null;
  };
  capabilities: ModelCapability[];
  prices: ModelPrices;
  cost_prices: ModelPrices;
  sales_multiplier: DecimalString;
  version: number;
  source_key?: string | null;
  source_metadata?: Record<string, unknown>;
  sources?: ModelSource[];
  /** 站点就绪摘要；列表接口返回，详情更完整。 */
  readiness?: ModelReadiness | null;
  /** 关联线路；仅详情返回。 */
  lines?: ModelLine[];
  /** 售价与各线路成本的同单位试算；仅详情返回。 */
  pricing_comparison?: PricingComparisonRow[];
};

/** 站点级就绪状态。 */
export type ReadinessStatus = "ready" | "partial" | "blocked";

/** 站点级就绪：按能力逐项给出状态与原因。 */
export type ModelReadiness = {
  status: ReadinessStatus;
  line_count: number;
  ready_line_count: number;
  capabilities: {
    capability: ModelCapability;
    status: "ready" | "blocked";
    reason: string | null;
    ready_line_count: number;
  }[];
};

/** 关联线路（上游模型映射）摘要，含每项能力就绪状态。 */
export type ModelLine = {
  mapping_id: string;
  connection_id: string;
  connection_name: string;
  name: string;
  upstream_model: string;
  priority: number;
  enabled: boolean;
  published: boolean;
  connection_enabled: boolean;
  capabilities: { capability: ModelCapability; status: "ready" | "blocked"; reason: string | null }[];
};

/** 后端返回的单个报价对象：金额以十进制字符串表达，缺价为 null。 */
export type PriceQuote = {
  unit: PriceUnit;
  unit_size: number;
  credits_per_unit: DecimalString | null;
  /** 规格价条目存在时，标识本次报价对应的规格键。 */
  spec_key?: string | null;
  /** 对话缓存价格若由其他计价项继承，标明实际使用的维度。 */
  inherited_from?: ChatPriceDimension;
  context_tiers?: ContextPriceTier[];
};

/** 一条线路在某一维度上的成本与毛利试算。 */
export type PricingComparisonLine = {
  mapping_id: string;
  connection_id: string;
  connection_name: string;
  name: string;
  status: "ready" | "blocked";
  reason: string | null;
  /** 该线路当前生效的旧售价（已冻结，不再乘销售倍率）。 */
  current_sale: PriceQuote | null;
  current_sale_source: "legacy_mapping_sale" | "catalog_model" | null;
  /** 该线路内部成本（保留来源单位量）。 */
  cost: PriceQuote | null;
  /** 成本来源：旧映射成本 / 标准独立成本 / 售价基准回退 / 无。 */
  cost_source: "legacy_mapping_cost" | "catalog_cost" | "catalog_sale_base" | null;
  cost_multiplier: DecimalString | null;
  cost_multiplier_source: "legacy_mapping_cost" | "mapping_override" | "connection_default" | null;
  /** comparable=可比较；其余为缺价/缺成本/单位不符/规格不支持。 */
  comparison_status: "comparable" | "sale_missing" | "cost_missing" | "unit_mismatch" | "spec_unsupported";
  /** 换算到售价单位后的成本；不可比较时为 null。 */
  cost_for_sale_unit: DecimalString | null;
  /** 用同一单位量的拟售减换算成本得到的预计毛利；不可比较时为 null。 */
  gross_margin_credits: DecimalString | null;
  /** 草稿是否改变成本回退基准；为 true 时才解释 after_cost/after_gross_margin_credits。 */
  cost_changes_on_apply: boolean;
  /** 应用草稿后的试算成本（仅当 cost_changes_on_apply）；null 表示应为缺价。 */
  after_cost: PriceQuote | null;
  /** 应用草稿后的试算毛利（仅当 cost_changes_on_apply）。 */
  after_gross_margin_credits: DecimalString | null;
  /** 售价和成本任一门槛以上的有效报价及试算。 */
  context_tiers?: PricingComparisonTier[];
};

export type PricingComparisonTier = Pick<PricingComparisonLine, "current_sale" | "cost" | "after_cost"
  | "comparison_status" | "cost_for_sale_unit" | "gross_margin_credits" | "after_gross_margin_credits"> & {
  above_tokens: number;
  sale: PriceQuote | null;
};

/** 一个能力/维度的售价与各线路成本对照行。 */
export type PricingComparisonRow = {
  capability: ModelCapability;
  /** 对话 Token 计价维度，其他能力为 null。 */
  dimension: string | null;
  spec_key: string | null;
  spec_label: string | null;
  /** 标准售价（基准 × 销售倍率，未乘账户倍率）；缺价为 null。 */
  sale: PriceQuote | null;
  lines: PricingComparisonLine[];
};

export type ModelList = Page<CatalogModel> & { attention_total?: number };
export type ModelListQuery = {
  q?: string;
  capability?: ModelCapability;
  readiness?: ReadinessFilter;
  limit?: number;
  offset?: number;
};

/** 列表的就绪筛选项；`attention` 匹配 partial 与 blocked（见 docs/admin-model-api.md）。 */
export type ReadinessFilter = ReadinessStatus | "attention";

/** 站点检索默认项；null 表示未配置对应标准模型。 */
export type SearchModelDefaults = {
  embedding_model_id: string | null;
  rerank_model_id: string | null;
  version: number;
};

/** 站点图片默认标准模型；两个 null 分别表示不开放图片生成与图片编辑。 */
export type ImageModelDefaults = {
  version: number;
  generate_model_id: string | null;
  edit_model_id: string | null;
};

export type ModelWrite = {
  model_key: string;
  name: string;
  capabilities: ModelCapability[];
  technical_parameters?: ModelTechnicalParameters | null;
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
  /** 与详情同结构的售价成本试算；线路成本始终来自当前已保存配置。 */
  pricing_comparison: PricingComparisonRow[];
};

export type ModelUsage = {
  id: string;
  request_id: string | null;
  /** 对话按 Token 计价维度记录，其余按能力逐次记录。 */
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
  model_key: string;
  model_name: string;
  technical_parameters?: ModelTechnicalParameters | null;
  effective_technical_parameters?: ModelTechnicalParameters | null;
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
  embedding_protocol?: string | null;
  rerank_protocol?: string | null;
  effective_embedding_protocol?: string | null;
  effective_rerank_protocol?: string | null;
  available: boolean;
  unavailable_reason: string | null;
  version: number;
  /** 是否为站点问答默认线路（站点级默认，非账户级）。 */
  is_default?: boolean;
};

export type MappingWrite = {
  connection_id: string;
  connection_version: number;
  model_id: string;
  technical_parameters?: ModelTechnicalParameters | null;
  name: string;
  model: string;
  enabled: boolean;
  published?: boolean;
  priority: number;
  multiplier_override: DecimalString | null;
  capabilities?: ModelCapability[] | null;
  embedding_revision?: string | null;
  embedding_dimension?: number | null;
  embedding_protocol?: string | null;
  rerank_protocol?: string | null;
  chat_protocol?: import("../../features/models/model-types").ChatProtocol | null;
  image_config?: import("../../features/models/model-types").ImageConfig;
  thinking?: import("../../features/models/model-types").ThinkingConfig;
  supports_images?: boolean;
  supports_chat?: boolean;
  context_capacity?: number | null;
  max_output_tokens?: number | null;
  version?: number;
};

export type MappingMatch = {
  upstream_model: string;
  action: "map" | "ignore";
  model_id?: string;
  capabilities?: ModelCapability[] | null;
  enabled?: boolean;
  priority?: number;
  multiplier_override?: DecimalString | null;
};

export type SupplierCandidate = {
  upstream_model: string;
  action: "match" | "existing" | "ambiguous" | "unmatched";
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

export type ChatInputModality = "text" | "image" | "pdf" | "audio";
export type ChatInputProfile = { input_modalities: ChatInputModality[]; supports_attachments?: boolean | null; supports_tools?: boolean };
export type ChatThinkingCapability = import("../../features/models/model-types").ThinkingCapability & {
  source?: "manual" | "inherited" | "provider_default" | "unconfigured" | "restricted";
};

export type PublicModel = {
  audio?: Partial<Record<typeof AUDIO_CAPABILITIES[number], {
    max_seconds?: number | null; max_references?: number | null; streaming?: boolean;
  }>>;
  id: string;
  name: string;
  version: number;
  capabilities: ModelCapability[];
  available: boolean;
  prices: PublicModelPrices;
  unavailable_reason?: string | null;
  supports_images?: boolean;
  input_modalities?: ChatInputModality[];
  input_modality_options?: ChatInputProfile[];
  input_modality_options_by_thinking_option?: Record<string, ChatInputProfile[]>;
  output_modalities?: "text"[];
  supports_attachments?: boolean;
  supports_tools?: boolean;
  thinking?: ChatThinkingCapability;
  context_capacity?: number | null;
  max_output_tokens?: number | null;
};

export type PublicModelPrice = Omit<ModelPrice, "enabled"> & Pick<PriceQuote, "inherited_from">;
export type PublicModelPrices = Partial<Record<Exclude<ModelCapability, "chat">, PublicModelPrice>> & {
  chat?: Partial<Record<keyof ChatPrices, PublicModelPrice>>;
};

export type PublicModelList = {
  default_model_id: string | null;
  models: PublicModel[];
};

export type Page<T> = { items: T[]; total: number; limit: number; offset: number };
