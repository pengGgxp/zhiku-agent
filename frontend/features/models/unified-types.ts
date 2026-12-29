// 统一标准模型（#175）的展示用纯函数。
//
// 类型与数据访问统一来自 client-sol 的 `frontend/lib/unified-models`，
// 本文件只放界面需要的纯计算与中文文案，不重复定义 DTO。
//
// 产品边界（Issue #175）：
// - 用户只选标准模型，只看能力与销售价格；看不到渠道、别名、成本或倍率。
// - 用户售价 = 基准价 × 销售倍率（默认 1）；内部成本 = 基准价 × 成本倍率，两者独立。
// - 倍率与价格一律十进制字符串，精确乘法不经浮点。
// - 对话按输入、输出、缓存读取与各期限的缓存创建计价；图片按成功张数或规格；
//   Embedding 按 Token（默认）或次；Rerank 按次（默认）或 Token；均可免费。

import {
  MODEL_CAPABILITIES,
  type CatalogModel,
  type ChatPriceDimension,
  type ChatPrices,
  type DecimalString,
  type ImagePriceSpec,
  type ModelCapability,
  type ModelPrice,
  type ModelPrices,
  type ModelTechnicalParameters,
  type PriceUnit,
  type PublicModel,
} from "../../lib/unified-models/types";

export { MODEL_CAPABILITIES };
export type {
  CatalogModel, ChatPrices, DecimalString, ImagePriceSpec,
  ModelCapability, ModelPrice, ModelPrices, ModelTechnicalParameters, PriceUnit,
  PublicModel,
};

/** 能力的中文名。 */
type AudioKey = typeof import("../../lib/unified-models/types").AUDIO_CAPABILITIES[number];
export const audioLabels: Record<AudioKey, string> & Record<string, string> = {
  speech_synthesis: "语音合成", speech_recognition: "语音识别", voice_cloning: "声音复刻", voice_design: "声音设计",
  music_generation: "音乐生成", sound_generation: "音效生成", audio_edit: "音频编辑", audio_separation: "音轨分离",
};
export const audioMeters: Record<string, string> = {
  "input:bytes": "输入字节", "input:characters": "输入字符", "input:tokens": "输入 Token", "input:audio_tokens": "参考音频 Token",
  "output:tokens": "输出 Token", "input:ms": "输入时长", "output:ms": "输出时长",
  "tracks:ms": "分轨累计时长", "plain:songs": "无参考歌曲", "reference:songs": "带参考歌曲",
  "created:voices": "创建音色", "call:requests": "调用次数",
};
export function audioUnit(key: string): PriceUnit {
  return key === "input:audio_tokens" ? "tokens" : key.split(":")[1] as PriceUnit;
}
export const capabilityLabels: Record<ModelCapability, string> = {
  ...audioLabels,
  chat: "对话",
  image_generation: "图片生成",
  image_edit: "图片编辑",
  video_generation: "视频生成",
  video_edit: "视频编辑",
  embedding: "向量化",
  rerank: "重排",
};

/** 能力的计价说明，帮助管理员判断该填哪种单位。 */
export const capabilityHints: Record<ModelCapability, string> = {
  ...Object.fromEntries(Object.keys(audioLabels).map(key => [key, "按实际用量合计，免费请输入 0。"])) as Record<AudioKey, string>,
  chat: "缓存读取和创建默认价留空时继承输入价；5 分钟和 1 小时留空时继承创建默认价。填 0 不继承。",
  image_generation: "按成功生成的张数计价，也可为不同规格单独定价。",
  video_generation: "OpenAI Videos，按成功生成的视频秒数计价。",
  video_edit: "OpenAI Videos Edits，按成功编辑次数计价。上游根据原片决定输出规格和模型。",
  image_edit: "按成功编辑的张数计价，也可为不同规格单独定价。",
  embedding: "按 Token 或调用次计价，可设为免费。",
  rerank: "按调用次或 Token 计价，可设为免费。",
};

/** 各能力可选的计价单位。 */
export const capabilityUnits: Record<ModelCapability, readonly PriceUnit[]> = {
  ...Object.fromEntries(Object.keys(audioLabels).map(key => [key, ["spec"]])) as Record<AudioKey, PriceUnit[]>,
  chat: ["tokens"],
  image_generation: ["images", "spec"],
  video_generation: ["seconds"],
  video_edit: ["requests"],
  image_edit: ["images", "spec"],
  embedding: ["tokens", "requests"],
  rerank: ["requests", "tokens"],
};

/** 对话价格的显示顺序；缓存项可选择单独定价。 */
export const chatSegments = [
  { key: "input_tokens", label: "输入 Token" },
  { key: "output_tokens", label: "输出 Token" },
  { key: "cached_input_tokens", label: "缓存读取 Token" },
  { key: "cache_creation_input_tokens", label: "缓存创建 Token（默认）" },
  { key: "cache_creation_5m_input_tokens", label: "缓存创建 Token（5 分钟）" },
  { key: "cache_creation_1h_input_tokens", label: "缓存创建 Token（1 小时）" },
] as const satisfies readonly { key: ChatPriceDimension; label: string }[];

export type ChatSegmentKey = ChatPriceDimension;

export function chatSegmentLabel(key: ChatSegmentKey) {
  return chatSegments.find((segment) => segment.key === key)?.label ?? key;
}

export function usageCapabilityLabel(capability: string) {
  if (Object.hasOwn(capabilityLabels, capability)) return capabilityLabels[capability as ModelCapability];
  const segment = chatSegments.find(({ key }) => capability === `llm_${key}`);
  return segment ? `对话 · ${segment.label}` : capability;
}

export function chatPriceParent(key: ChatSegmentKey): ChatSegmentKey | undefined {
  if (key === "cache_creation_5m_input_tokens" || key === "cache_creation_1h_input_tokens") {
    return "cache_creation_input_tokens";
  }
  if (key === "cached_input_tokens" || key === "cache_creation_input_tokens") return "input_tokens";
}

/** 返回实际采用的售价和来源，区分显式零与缺省继承。 */
export function chatPriceWithInheritance(prices: ChatPrices | null | undefined, key: ChatSegmentKey): {
  price: ModelPrice | undefined;
  inheritedFrom?: ChatSegmentKey;
} {
  const parent = chatPriceParent(key);
  const candidate = prices?.[key];
  if (!parent || (candidate && candidate.credits_per_unit !== null && candidate.credits_per_unit !== "")) {
    return { price: candidate ?? undefined };
  }
  const resolved = chatPriceWithInheritance(prices, parent);
  return { price: resolved.price, inheritedFrom: resolved.inheritedFrom ?? parent };
}

/** 图片能力可用的规格计价方式。 */
export const imageCapabilities = ["image_generation", "image_edit"] as const;
export type ImageCapability = (typeof imageCapabilities)[number];
export function isImageCapability(capability: ModelCapability): capability is ImageCapability {
  return capability === "image_generation" || capability === "image_edit";
}

/**
 * 校验倍率文本：0–1000，最多四位小数。
 *
 * Args:
 *   value: 用户输入的倍率。
 *
 * Returns:
 *   true 表示可提交。
 */
export function validMultiplier(value: string) {
  const text = value.trim();
  if (!/^(?:0|[1-9]\d{0,3})(?:\.\d{1,4})?$/.test(text)) return false;
  // 补足四位小数后按等长字符串比较，避开浮点边界误差。
  const [whole, fraction = ""] = text.split(".");
  const fixed = `${whole}${fraction.padEnd(4, "0")}`.replace(/^0+(?=\d)/, "");
  const limit = "10000000";
  return fixed.length < limit.length || (fixed.length === limit.length && fixed <= limit);
}

/**
 * 去掉十进制字符串多余的尾零。
 *
 * Args:
 *   value: 形如 "1.2000" 的文本。
 *
 * Returns:
 *   紧凑写法；整数部分的零保留（"1000" 不会变成 "1"）。
 */
export function compactDecimal(value: string) {
  const text = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return value;
  if (!text.includes(".")) return text;
  return text.replace(/0+$/, "").replace(/\.$/, "");
}

/**
 * 倍率展示文本。
 *
 * Args:
 *   value: 倍率字符串；null 表示继承。
 */
export function multiplierText(value: DecimalString | null | undefined) {
  if (value === null || value === undefined) return "继承默认";
  return `${compactDecimal(value)}×`;
}

/**
 * 把十进制字符串拆成整数与小数部分。
 *
 * Args:
 *   text: 普通十进制文本。
 */
function decimalParts(text: string): [string, string] | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match) return null;
  return [match[1], match[2] ?? ""];
}

/**
 * 逐位相乘两个数字串，避免浮点误差。
 *
 * Args:
 *   left: 只含数字的字符串。
 *   right: 只含数字的字符串。
 */
function multiplyDigits(left: string, right: string) {
  if (!left || !right) return "0";
  const result = new Array<number>(left.length + right.length).fill(0);
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      const slot = i + j + 1;
      const total = Number(left[i]) * Number(right[j]) + result[slot];
      result[slot] = total % 10;
      result[slot - 1] += Math.floor(total / 10);
    }
  }
  return result.join("").replace(/^0+(?=\d)/, "") || "0";
}

/**
 * 精确计算 基准价 × 倍率。
 *
 * Args:
 *   base: 基准积分文本。
 *   multiplier: 倍率文本。
 *
 * Returns:
 *   去掉尾零的乘积；任一侧为空或非法时返回 null。
 *
 * Examples:
 *   >>> multiplyDecimal("100", "1.2")
 *   "120"
 */
export function multiplyDecimal(base: DecimalString | null, multiplier: DecimalString | null) {
  if (base === null || multiplier === null) return null;
  const left = decimalParts(base);
  const right = decimalParts(multiplier);
  if (!left || !right) return null;
  const scale = left[1].length + right[1].length;
  const digits = multiplyDigits(`${left[0]}${left[1]}`, `${right[0]}${right[1]}`);
  const padded = digits.padStart(scale + 1, "0");
  const integer = padded.slice(0, padded.length - scale);
  const fraction = padded.slice(padded.length - scale).replace(/0+$/, "");
  return fraction ? `${integer}.${fraction}` : integer;
}

/**
 * 用户售价：基准价 × 销售倍率。
 *
 * Args:
 *   price: 单个价格项。
 *   salesMultiplier: 标准模型的销售倍率。
 */
export function salePrice(price: ModelPrice | undefined | null, salesMultiplier: DecimalString) {
  if (!price) return null;
  return multiplyDecimal(price.credits_per_unit, salesMultiplier);
}

/**
 * 内部成本：基准价 × 实际成本倍率。
 *
 * Args:
 *   price: 单个价格项。
 *   effectiveMultiplier: 映射的实际成本倍率。
 */
export function costPrice(
  price: ModelPrice | undefined | null,
  effectiveMultiplier: DecimalString | null | undefined,
) {
  if (!price || effectiveMultiplier === null || effectiveMultiplier === undefined) return null;
  return multiplyDecimal(price.credits_per_unit, effectiveMultiplier);
}

/**
 * 毛利：售价减成本，并给出毛利率。
 *
 * 售价为 0 时毛利率无意义，返回 null 而不是 Infinity。
 *
 * Args:
 *   sale: 售价文本。
 *   cost: 成本文本。
 */
export function margin(sale: DecimalString | null, cost: DecimalString | null) {
  if (sale === null || cost === null) return null;
  const saleParts = decimalParts(sale);
  const costParts = decimalParts(cost);
  if (!saleParts || !costParts) return null;
  const scale = Math.max(saleParts[1].length, costParts[1].length);
  const toInteger = (parts: [string, string]) => Number(`${parts[0]}${parts[1].padEnd(scale, "0")}`);
  const saleValue = toInteger(saleParts);
  const costValue = toInteger(costParts);
  const diff = saleValue - costValue;
  return {
    amount: insertDecimal(diff, scale),
    ratio: saleValue === 0 ? null : diff / saleValue,
    unhealthy: diff <= 0,
  };
}

/**
 * 把放大后的整数还原成十进制文本。
 *
 * Args:
 *   value: 整数（可为负）。
 *   scale: 小数位数。
 */
function insertDecimal(value: number, scale: number) {
  const negative = value < 0;
  const digits = Math.abs(value).toString().padStart(scale + 1, "0");
  const integer = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
  const body = fraction ? `${integer}.${fraction}` : integer;
  return negative ? `-${body}` : body;
}

/**
 * 毛利率的百分比文案。
 *
 * Args:
 *   ratio: 0–1 的毛利率；null 表示无法计算。
 */
export function marginPercent(ratio: number | null) {
  if (ratio === null) return "—";
  return `${(ratio * 100).toFixed(1)}%`;
}

/**
 * 计价单位的可读文本。
 *
 * Args:
 *   unit: 单位标识。
 *   unitSize: 单位数量。
 */
export function unitLabel(unit: string, unitSize: number) {
  if (unit === "ms") {
    if (unitSize === 3600000) return "每小时";
    if (unitSize === 60000) return "每分钟";
    if (unitSize === 1000) return "每秒";
  }
  unit = ({ ms: "毫秒", characters: "字符", voices: "个音色", songs: "首" } as Record<string, string>)[unit] ?? unit;
  if (unit === "spec") return "按规格";
  const base = unit === "seconds" ? "秒" : unit === "tokens" ? "Token" : unit === "images" ? "张" : unit === "requests" ? "次" : unit;
  return unitSize > 1 ? `每 ${unitSize.toLocaleString()} ${base}` : `每${base}`;
}

/** 分档仅在单次调用的总输入严格超过门槛时生效。 */
export function contextTierLabel(aboveTokens: number) {
  return `总输入 > ${aboveTokens.toLocaleString()} Token`;
}

/**
 * 判断单个价格项是否已配置。
 *
 * 图片按规格计价时每个规格都必须有价。
 *
 * Args:
 *   price: 价格项；缺省视为未配置。
 */
export function priceConfigured(price: ModelPrice | undefined | null) {
  if (!price?.enabled) return false;
  if (price.unit === "spec") {
    return Boolean(price.specs?.length)
      && price.specs!.every((spec) => spec.credits_per_unit !== null && spec.credits_per_unit !== "");
  }
  return price.credits_per_unit !== null && price.credits_per_unit !== "";
}

/**
 * 某能力的有效售价项，用于逐项判断与展示。
 *
 * Args:
 *   prices: 整个模型的价格集合。
 *   capability: 目标能力。
 */
export function pricesOfCapability(
  prices: ModelPrices | null | undefined,
  capability: ModelCapability,
): { key: string; label: string; price: ModelPrice | undefined; inheritedFrom?: ChatSegmentKey }[] {
  if (!prices) return [];
  if (capability === "chat") {
    return chatSegments.map((segment) => ({
      key: segment.key, label: segment.label, ...chatPriceWithInheritance(prices.chat, segment.key),
    }));
  }
  const price = prices[capability];
  if (price?.unit === "spec" && price.specs?.length) {
    return price.specs.map((spec, index) => ({
      key: `${index}-${spec.key}`, label: spec.label || spec.key || `规格 ${index + 1}`,
      price: { ...price, unit: audioLabels[capability] ? audioUnit(spec.key) : "images",
        unit_size: spec.unit_size, credits_per_unit: spec.credits_per_unit },
    }));
  }
  return [{ key: capability, label: "", price }];
}

/**
 * 模型是否可对用户开放：每项能力的所有价格项都已配置。
 *
 * Args:
 *   model: 标准模型。
 */
export function modelReady(model: Pick<CatalogModel, "capabilities" | "prices">) {
  if (!model.capabilities.length) return false;
  return model.capabilities.every((capability) =>
    pricesOfCapability(model.prices, capability).every((item) => priceConfigured(item.price)));
}

/**
 * 未配置的能力数量，用于列表页提示。
 *
 * Args:
 *   model: 标准模型。
 */
export function unconfiguredCount(model: Pick<CatalogModel, "capabilities" | "prices">) {
  return model.capabilities.filter((capability) =>
    pricesOfCapability(model.prices, capability).some((item) => !priceConfigured(item.price))).length;
}

/**
 * 该能力默认的计价单位与单位大小，用于新建价格行。
 *
 * Args:
 *   capability: 目标能力。
 */
export function defaultPriceUnit(capability: ModelCapability): Pick<ModelPrice, "unit" | "unit_size" | "enabled"> {
  const unit = capabilityUnits[capability][0];
  return { unit, unit_size: defaultUnitSize(unit), enabled: true };
}

/** 新录价格统一按百万 Token；非 Token 继续按一个计价单位。 */
export function defaultUnitSize(unit: PriceUnit) {
  return unit === "tokens" ? 1_000_000 : 1;
}

/**
 * 用户可见的售价摘要：只列能力名与换算后的销售价，不含任何成本信息。
 *
 * Args:
 *   model: 标准模型。
 */
export function publicPriceRows(model: Pick<CatalogModel, "capabilities" | "prices" | "sales_multiplier">) {
  return model.capabilities.flatMap((capability) =>
    pricesOfCapability(model.prices, capability).map((item) => ({
      key: `${capability}-${item.key}`,
      capability,
      label: capabilityLabels[capability],
      segmentLabel: item.label,
      sale: salePrice(item.price, model.sales_multiplier),
      unit: item.price ? unitLabel(item.price.unit, item.price.unit_size) : "",
    })));
}
