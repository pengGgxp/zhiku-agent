import { MODEL_CAPABILITIES, type CatalogModel, type ChatPrices, type ContextPriceTier, type ModelPrice, type ModelPrices, type PriceUnit } from "../../../lib/unified-models/types";
import {
  capabilityLabels, chatPriceParent, chatPriceWithInheritance, chatSegments, defaultPriceUnit, defaultUnitSize,
  audioLabels, audioMeters, audioUnit, contextTierLabel, unitLabel, type ImageCapability, type ModelCapability,
} from "../../models/unified-types";

export type ImagePriceMode = "images" | "spec";
export type ImagePriceDrafts = Partial<Record<ImageCapability, Partial<Record<ImagePriceMode, ModelPrice | null>>>>;
export type PricingSide = "sale" | "cost";

/** 只要已关联公开来源就可以补价，与能力启用和当前报价无关。 */
export function canUpdatePublicPrices(model: Pick<CatalogModel, "sources">) {
  return model.sources?.some((source) => source.source === "models.dev") ?? false;
}

/** 公开价可以先保存，未启用能力的存量价格只读回显，不进入用户售价。 */
export function inactiveBasePrices(model: Pick<CatalogModel, "capabilities" | "prices">) {
  return MODEL_CAPABILITIES.flatMap((capability) => {
    const price = model.prices[capability];
    return price && !model.capabilities.includes(capability)
      ? [{ capability, label: capabilityLabels[capability], price: describePrice(price) }] : [];
  });
}

/** 展示和首次填写复用同一个价格草稿初值。 */
export function editablePrice(capability: ModelCapability, saved?: ModelPrice | null): ModelPrice {
  return saved ?? { ...defaultPriceUnit(capability), credits_per_unit: null };
}

function hasAmount(price: ModelPrice) {
  return Boolean(price.credits_per_unit?.trim());
}

/** 空白行切换计价单位时采用该单位的默认数量，不改动任何已填写的金额或数量。 */
export function priceUnitPatch(price: ModelPrice, unit: PriceUnit): Partial<ModelPrice> {
  return hasAmount(price) ? { unit } : { unit, unit_size: defaultUnitSize(unit) };
}

/** 切换时仅保留当前计价方式可提交的字段；未选方式的草稿单独暂存。 */
export function switchImageMode(
  prices: ModelPrices, drafts: ImagePriceDrafts, capability: ImageCapability, mode: ImagePriceMode,
): { prices: ModelPrices; drafts: ImagePriceDrafts } {
  const current = editablePrice(capability, prices[capability]);
  if (current.unit === mode) return { prices, drafts };
  const modes = drafts[capability] ?? {};
  const previous = current.unit === "spec" ? "spec" : "images";
  const remembered = modes[mode];
  const next = { ...prices };
  if (remembered === null) delete next[capability];
  else next[capability] = cleanImagePrice(remembered ?? { unit: mode, unit_size: 1, credits_per_unit: null, enabled: current.enabled });
  return {
    prices: next,
    drafts: { ...drafts, [capability]: { ...modes, [previous]: prices[capability] ? cleanImagePrice(current) : null } },
  };
}

function cleanImagePrice(price: ModelPrice): ModelPrice {
  const { specs, ...scalar } = price;
  return price.unit === "spec"
    ? { ...scalar, unit_size: 1, credits_per_unit: null, specs: specs ?? [] }
    : scalar;
}

function normalizeBlankTokenRate<T extends ModelPrice | null | undefined>(price: T): T {
  return price?.unit === "tokens" && !hasAmount(price) && !price.context_tiers?.length
    ? { ...price, unit_size: defaultUnitSize("tokens") } : price;
}

/** 回读时仅将没有单价的 Token 行改用新默认；已保存的单价包含零，须保留原基数。 */
export function normalizePriceDraft(source: ModelPrices): ModelPrices {
  const prices = { ...source };
  if (source.chat) {
    prices.chat = { ...source.chat };
    for (const { key } of chatSegments) {
      if (Object.hasOwn(source.chat, key)) prices.chat[key] = normalizeBlankTokenRate(source.chat[key]);
    }
  }
  if (source.embedding) prices.embedding = normalizeBlankTokenRate(source.embedding);
  if (source.video_generation) prices.video_generation = source.video_generation;
  if (source.video_edit) prices.video_edit = source.video_edit;
  if (source.rerank) prices.rerank = normalizeBlankTokenRate(source.rerank);
  // 回读的空规格数组与切换草稿对齐，避免切回原方式被误判为改价。
  if (source.image_generation) prices.image_generation = cleanImagePrice(source.image_generation);
  if (source.image_edit) prices.image_edit = cleanImagePrice(source.image_edit);
  return prices;
}

export function validUnitSize(value: number) {
  return Number.isInteger(value) && value >= 1 && value <= 2_147_483_647;
}

export function validCredits(value: string) {
  return /^\d+(?:\.\d{1,4})?$/.test(value.trim()) && Number(value) <= 2_147_483_647;
}

type PricePayload = { prices: ModelPrices; error?: never } | { prices?: never; error: string };

export const maxContextTiers = 32;

export function validContextThreshold(value: number) {
  return Number.isInteger(value) && value >= 0 && value <= 2_147_483_647;
}

function validateTiers(tiers: ContextPriceTier[], label: string) {
  if (tiers.length > maxContextTiers) return `${label}最多可配置 ${maxContextTiers} 个上下文分档。`;
  const thresholds = new Set<number>();
  for (const tier of tiers) {
    if (!validContextThreshold(tier.above_tokens) || thresholds.has(tier.above_tokens)) {
      return `${label}的分档门槛须为 0–2,147,483,647 范围内不重复的整数。`;
    }
    if (!validCredits(tier.credits_per_unit)) {
      return `${label}的分档积分无效，免费请输入 0。`;
    }
    thresholds.add(tier.above_tokens);
  }
}

/** 规格标识：最后一个冒号之前是尺寸（可能是 9:16 这类宽高比），之后是质量或分辨率。 */
export const specKeyPattern = /^[^\s:]+(?::[^\s:]+)*:[^\s:]+$/;

export function validSpecKey(value: string) {
  return value.length <= 120 && specKeyPattern.test(value);
}

/** 只提交已配置的价格；成本可单项覆盖，售价的对话输入/输出必须成对。 */
export function pricingPayload(draft: ModelPrices, side: PricingSide): PricePayload {
  const { chat, ...others } = draft;
  const prices: ModelPrices = {};
  const tokens: ChatPrices = {};
  for (const { key, label } of chatSegments) {
    const price = chat?.[key];
    if (!price) continue;
    if (price.credits_per_unit === null || price.credits_per_unit.trim() === "") {
      if (price.context_tiers?.length) return { error: `请先填写${label}的默认积分，或移除该项所有上下文分档。` };
      if (side === "cost" || chatPriceParent(key)) continue;
      return { error: `请填写${label}的基准积分，免费请输入 0。` };
    }
    if (!validUnitSize(price.unit_size) || !validCredits(price.credits_per_unit)) {
      return { error: `请检查${label}的单位数量和积分（最多四位小数）。` };
    }
    if (price.context_tiers !== undefined) {
      const error = validateTiers(price.context_tiers, label);
      if (error) return { error };
    }
    tokens[key] = { unit: "tokens", unit_size: price.unit_size,
      credits_per_unit: price.credits_per_unit.trim(), enabled: price.enabled,
      ...(price.context_tiers === undefined ? {} : { context_tiers: price.context_tiers
        .map((tier) => ({ above_tokens: tier.above_tokens, credits_per_unit: tier.credits_per_unit.trim() }))
        .sort((left, right) => left.above_tokens - right.above_tokens) }),
    };
  }
  if (Object.keys(tokens).length) {
    if (side === "sale" && (!tokens.input_tokens || !tokens.output_tokens)) {
      return { error: "请同时填写对话输入和输出的基准积分，免费请输入 0。" };
    }
    prices.chat = tokens;
  }

  for (const key of MODEL_CAPABILITIES) {
    if (key === "chat") continue;
    const entry = others[key];
    if (!entry) continue;
    const label = capabilityLabels[key];
    const price = key === "image_generation" || key === "image_edit" ? cleanImagePrice(entry) : entry;
    if (price.unit === "spec") {
      const specs = price.specs ?? [];
      if (audioLabels[key] && !specs.length) continue;
      if (specs.length < 1 || specs.length > 100) return { error: `${label}须填写 1–100 个规格价格。` };
      const keys = new Set<string>();
      const sanitized = [];
      for (const [index, spec] of specs.entries()) {
        const key = spec.key.trim();
        if (!validSpecKey(key) || keys.has(key)) {
          return { error: `${label}第 ${index + 1} 项须填写唯一的规格标识（尺寸:质量，如 9:16:2K）。` };
        }
        if (!validUnitSize(spec.unit_size) || spec.credits_per_unit === null || !validCredits(spec.credits_per_unit)) {
          return { error: `${label}规格 ${key} 的积分无效，免费请输入 0。` };
        }
        keys.add(key);
        sanitized.push({ ...spec, key, credits_per_unit: spec.credits_per_unit.trim() });
      }
      prices[key] = { ...price, specs: sanitized };
      continue;
    }
    const credits = price.credits_per_unit?.trim() || null;
    if (credits === null && side === "cost" && price.unit !== "free" && !key.startsWith("image_") && price.enabled) continue;
    if (credits === null && price.enabled && price.unit !== "free") {
      return { error: `请填写${label}的${side === "sale" ? "基准" : "成本"}积分，免费请输入 0。` };
    }
    if (!validUnitSize(price.unit_size) || (credits !== null && !validCredits(credits))) {
      return { error: `请检查${label}的单位数量和积分（最多四位小数）。` };
    }
    prices[key] = { ...price, credits_per_unit: credits };
  }
  return { prices };
}

/** 保存前预览与旧价冲突复用同一口径，显示实际继承来源、金额及单位。 */
export function describePrice(prices: unknown): string {
  if (!prices || typeof prices !== "object") return "—";
  if (!("unit" in prices)) {
    return chatSegments.map(({ key, label }) => {
      const { price, inheritedFrom } = chatPriceWithInheritance(prices as ChatPrices, key);
      const rate = price ? describeTokenPrice(price) : "待配置";
      const source = inheritedFrom && chatSegments.find((segment) => segment.key === inheritedFrom)?.label;
      return `${label} ${rate}${source ? `（继承${source}）` : ""}`;
    }).join("；");
  }
  const price = prices as ModelPrice;
  if (price.unit === "spec" && price.specs?.length) {
    return price.specs.map((spec) => `${audioMeters[spec.key] ?? spec.key} ${spec.credits_per_unit ?? "待配置"} / ${
      unitLabel(audioMeters[spec.key] ? audioUnit(spec.key) : "images", spec.unit_size)}`).join("；");
  }
  return `${price.credits_per_unit ?? "待配置"} / ${unitLabel(price.unit, price.unit_size)}`;
}

function describeTokenPrice(price: ModelPrice) {
  const unit = unitLabel(price.unit, price.unit_size);
  const base = `${price.credits_per_unit ?? "待配置"} / ${unit}`;
  const tiers = price.context_tiers?.map((tier) => `${contextTierLabel(tier.above_tokens)}：${tier.credits_per_unit} / ${unit}`);
  return tiers?.length ? `默认 ${base}，${tiers.join("，")}` : base;
}
