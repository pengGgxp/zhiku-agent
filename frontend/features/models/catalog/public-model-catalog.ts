import type { CatalogModel, ModelCapability, ModelPrice, ModelPrices, ModelTechnicalParameters } from "../../../lib/unified-models/types";

export const publicImportEndpoint = "/site/admin/model-pricing/import";
export const publicPageSize = 15;

type Source = {
  version: string;
  stale?: boolean;
  error?: string | null;
};

export type PublicSource = {
  source_key: string;
  source_model_id: string;
  provider_id: string;
  provider_name: string;
  name: string;
};

export type PublicItem = PublicSource & {
  canonical_model_id: string | null;
  model_key: string;
  catalog_model_id: string | null;
  technical_parameters: ModelTechnicalParameters;
  capabilities?: ModelCapability[];
  prices?: unknown;
  sources?: PublicSource[];
};

export type PublicPage = { source: Source; items: PublicItem[]; total: number; limit: number; offset: number };
export type PreviewRequest = { source_key?: string; catalog_model_id?: string; model_key?: string; refresh?: boolean };
type ImportGroup<T> = { before: T | null; after: T | null; manual_fields: string[]; available: boolean };
export type PublicPreview = {
  source: Source;
  item: PublicItem;
  resolution: "new" | "existing" | "ambiguous";
  candidates: { id: string; model_key: string; name: string }[];
  model: CatalogModel | null;
  parameters: ImportGroup<ModelTechnicalParameters> & { issues?: Record<string, string> };
  pricing: ImportGroup<ModelPrices> & {
    issues: Record<string, string>;
    source_context_tiers?: { above_tokens: number; prices: Record<string, unknown> }[];
  };
  reference: { credits_per_cny: string; usd_cny_rate: string } | null;
  preview_token: string;
};

export type PublicApplyResult = { action: "new" | "updated" | "linked" | "unchanged"; model: CatalogModel };
export type PublicMode = "add" | "parameters" | "prices";

export function directoryPath(query: string, page: number, provider = "", capability: ModelCapability | "" = "") {
  const params = new URLSearchParams({
    q: query.trim(), limit: String(publicPageSize), offset: String((page - 1) * publicPageSize),
  });
  if (provider.trim()) params.set("provider", provider.trim());
  if (capability) params.set("capability", capability);
  return `${publicImportEndpoint}/models.dev?${params}`;
}

/** 回跳只接受本应用的供应商线路页，不把公开站点或用户输入的路径作为导航目标。 */
export function supplierReturnPath(path: string | null, modelId?: string): string | null {
  if (!path || !/^\/admin\/model-connections\/[a-zA-Z0-9-]+\/models(?:\?|$)/.test(path)) return null;
  const url = new URL(path, "https://local.invalid");
  url.searchParams.delete("catalog_model_id");
  if (modelId) url.searchParams.set("catalog_model_id", modelId);
  return url.pathname + url.search;
}

const priceLabels = {
  input_tokens: "输入",
  cached_input_tokens: "缓存读取",
  cache_creation_input_tokens: "缓存创建",
  output_tokens: "输出",
} as const;

const rawPriceKeys = {
  input_tokens: "input",
  cached_input_tokens: "cache_read",
  cache_creation_input_tokens: "cache_write",
  output_tokens: "output",
} as const;

const issueLabels: Record<string, string> = {
  missing_cost: "公开目录未提供报价",
  tiered_cost: "不支持导入这种非上下文分档报价",
  invalid_price: "公开报价无效",
  precision_overflow: "折算后的积分无法精确保存",
  reference_unavailable: "请先配置可用的充值参考套餐",
  legacy_price_conflict: "有待确认的旧售价，请先在价格与成本中处理",
  unsupported_chat: "此来源没有可导入的对话价格",
  unsupported_cost_dimension: "此项独立报价不自动导入",
  unsupported_price_schema: "公开报价格式无法安全换算为基准售价",
  invalid_context_tiers: "公开上下文分档的阈值或报价不完整，无法安全导入",
  conflicting_context_tiers: "同一上下文分档的公开报价不一致，无法安全导入",
  unknown_context_threshold: "公开报价未提供确切的上下文分档阈值，无法安全导入",
};
const additionalPriceLabels: Record<string, string> = { reasoning: "推理", input_audio: "音频输入", output_audio: "音频输出" };

export function priceIssueText(issues: Record<string, string>) {
  return [...new Set(Object.entries(issues).map(([field, code]) => {
    const label = priceLabels[field as keyof typeof priceLabels] ?? additionalPriceLabels[field];
    const reason = issueLabels[code] ?? "无法导入这项公开报价";
    return label ? `${label}：${reason}` : reason;
  }))];
}

function priceText(price: ModelPrice | null | undefined, credits = price?.credits_per_unit) {
  if (!price || credits == null) return "未设置";
  if (!price.enabled) return "未启用";
  if (price.unit === "free") return "免费";
  const unit = price.unit === "tokens" ? " Token" : " 次";
  return `${credits} 积分 / ${price.unit_size.toLocaleString("zh-CN")}${unit}`;
}

function sourcePriceText(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return `$${value} / 百万 Token`;
  if (typeof value === "string" && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)
    && (!value.startsWith("-") || /^-0(?:\.0+)?(?:e[+-]?\d+)?$/i.test(value))) {
    // 不能用 Number 转换目录保留的十进制文本，否则会丢失超出浮点精度的公开原价。
    return `$${value} / 百万 Token`;
  }
  return value == null ? "未提供" : "无单一报价";
}

export function priceRows(pricing: PublicPreview["pricing"], sourcePrices?: unknown) {
  return (Object.keys(priceLabels) as (keyof typeof priceLabels)[]).map((key) => {
    const previous = pricing.before?.chat?.[key];
    const proposal = pricing.after?.chat?.[key];
    const before = priceText(previous);
    const after = priceText(proposal);
    const rawKey = rawPriceKeys[key];
    const raw = sourcePrices && typeof sourcePrices === "object" && !Array.isArray(sourcePrices)
      ? (sourcePrices as Record<string, unknown>)[rawKey] : sourcePrices;
    const previousTiers = new Map(previous?.context_tiers?.map((tier) => [tier.above_tokens, tier.credits_per_unit]));
    const proposalTiers = new Map(proposal?.context_tiers?.map((tier) => [tier.above_tokens, tier.credits_per_unit]));
    // 展示服务端规范化的原档，不在客户端猜测旧兼容价格对应的阈值。
    const sourceTiers = new Map(pricing.source_context_tiers?.filter(({ prices }) => Object.hasOwn(prices, rawKey))
      .map(({ above_tokens, prices }) => [above_tokens, prices[rawKey]]));
    const thresholds = [...new Set([...previousTiers.keys(), ...proposalTiers.keys(), ...sourceTiers.keys()])].sort((a, b) => a - b);
    const tiers = thresholds.map((threshold) => {
      const hasPrevious = previousTiers.has(threshold);
      const hasProposal = proposalTiers.has(threshold);
      const before = hasPrevious ? priceText(previous, previousTiers.get(threshold)) : "无此档";
      const after = hasProposal ? priceText(proposal, proposalTiers.get(threshold)) : "无此档";
      return { threshold, before, after, sourcePrice: sourcePriceText(sourceTiers.get(threshold)),
        change: !hasPrevious && hasProposal ? "added" as const : hasPrevious && !hasProposal ? "removed" as const
          : before !== after ? "updated" as const : null };
    });
    return { key, label: priceLabels[key], before, after, sourcePrice: sourcePriceText(raw),
      tiers, baseChanged: before !== after, changed: before !== after || tiers.some((tier) => tier.change !== null),
      manual: pricing.manual_fields.includes(key) };
  });
}

export function priceUpdateState(pricing: PublicPreview["pricing"], rows: ReturnType<typeof priceRows>, allowManualPrices: boolean) {
  if (!pricing.available) return "unavailable";
  if (!rows.some((row) => row.changed)) return "unchanged";
  return rows.some((row) => row.changed && (!row.manual || allowManualPrices)) ? "ready" : "protected";
}

export type ImportSelection = { parameters: boolean; prices: boolean; allowParameters: boolean; allowPrices: boolean };
export const emptyImportSelection: ImportSelection = { parameters: false, prices: false, allowParameters: false, allowPrices: false };

export function hasConvertedBasePrices(prices: ModelPrices | null | undefined) {
  return (["input_tokens", "output_tokens"] as const).every((key) => {
    const price = prices?.chat?.[key];
    return !!price?.enabled && price.credits_per_unit != null;
  });
}

export function newModelImportSelection(preview: PublicPreview, mode: PublicMode): ImportSelection {
  if (mode !== "add" || preview.resolution !== "new") return { ...emptyImportSelection };
  return {
    ...emptyImportSelection,
    parameters: preview.parameters.available && (Object.values(preview.parameters.after ?? {}).some((value) => value != null)
      || !!preview.item.capabilities?.length),
    prices: preview.pricing.available && hasConvertedBasePrices(preview.pricing.after),
  };
}

export function priceImportNextStep(issues: Record<string, string>, canSwitchSource: boolean) {
  if (issues.reference === "reference_unavailable") {
    return "配置充值档位后重新预览，即可换算为积分。也可以在模型的「价格与成本」中手动定价。";
  }
  if (issues.chat === "legacy_price_conflict") return "先在「价格与成本」中处理旧售价，再重新预览。";
  return `${canSwitchSource ? "可换一个公开来源重新预览，或" : "可"}在模型的「价格与成本」中手动定价。`;
}

export function applyRequest(preview: PublicPreview, target: PreviewRequest, mode: PublicMode, selected: ImportSelection) {
  const canUpdate = preview.resolution !== "ambiguous" && (mode !== "add" || preview.resolution === "new");
  const parameters = canUpdate && mode !== "prices" && preview.parameters.available && selected.parameters;
  const prices = canUpdate && mode !== "parameters" && preview.pricing.available && selected.prices;
  return {
    source_key: preview.item.source_key,
    preview_token: preview.preview_token,
    ...(target.catalog_model_id ? { catalog_model_id: target.catalog_model_id } : {}),
    ...(target.model_key ? { model_key: target.model_key } : {}),
    apply_parameters: parameters,
    apply_prices: prices,
    allow_manual_parameters: parameters && selected.allowParameters,
    allow_manual_prices: prices && selected.allowPrices,
  };
}

export const publicReceipt: Record<PublicApplyResult["action"], string> = {
  new: "已添加标准模型",
  updated: "已更新标准模型",
  linked: "已关联该目录来源，沿用已有标准模型",
  unchanged: "已沿用已有标准模型",
};
