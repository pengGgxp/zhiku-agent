// 按成本计算（人民币 → 基准积分）回填统一模型售价草稿的纯映射。
//
// 原 Chat 基准价表单提供「按成本计算」，入口迁移到唯一售价编辑器后仍要保留。
// 后端 `/site/admin/pricing-calculator` 按旧能力标识计价，本文件只负责把标准模型的
// 对话各段映射到该契约，并把换算结果还原成售价草稿可用的十进制字符串。
// 这里不做任何写入：结果只回填草稿，仍需预览与确认才会保存。

import type { ModelPrice } from "../../../lib/unified-models/types";
import type { ChatSegmentKey } from "../../models/unified-types";
import { editablePrice } from "./pricing-draft";

/** 对话各段对应的定价能力标识（后端 pricing-calculator 契约）。 */
export const CHAT_CALCULATOR_CAPABILITY: Record<ChatSegmentKey, string> = {
  input_tokens: "llm_input_tokens",
  cached_input_tokens: "llm_cached_input_tokens",
  cache_creation_input_tokens: "llm_cache_creation_input_tokens",
  cache_creation_5m_input_tokens: "llm_cache_creation_5m_input_tokens",
  cache_creation_1h_input_tokens: "llm_cache_creation_1h_input_tokens",
  output_tokens: "llm_output_tokens",
};

/**
 * 该对话段是否可用按成本计算。
 *
 * 对话各段固定按 Token 计价，都有单一基准积分可换算；显式免费（0）同样允许换算，
 * 因为「把原本免费的计价项改为按成本定价」是正常编辑动作，不该被挡在工具外。
 *
 * Args:
 *   price: 该段当前草稿价；缺行时按默认 Token 单位提供入口，便于直接补价。
 */
export function calculableSegment(price: ModelPrice | undefined | null) {
  return !price || price.unit === "tokens";
}

/** 计算器从当前草稿读取用量；无草稿时沿用手工对话价的百万 Token 默认。 */
export function chatCalculatorPolicy(segment: ChatSegmentKey, price: ModelPrice | undefined, version: number) {
  const current = editablePrice("chat", price);
  return {
    capability: CHAT_CALCULATOR_CAPABILITY[segment], unit: "tokens", unit_size: current.unit_size,
    credits_per_unit: current.credits_per_unit === null ? null : Number(current.credits_per_unit),
    enabled: current.enabled, version,
  };
}

/** 计算器只算默认价，不允许更换已有分档所共享的计价单位量。 */
export function calculatedUnitError(price: ModelPrice | undefined, unitSize: number) {
  if (price?.context_tiers?.length && price.unit_size !== unitSize) {
    return `该项已有上下文分档，未回填计算结果。请使用原计价用量（${price.unit_size.toLocaleString()} Token）重新计算。`;
  }
  return null;
}

/**
 * 把换算结果还原成十进制字符串，避免浮点指数写法污染草稿。
 *
 * 后端按现有积分精度返回四位小数，因此固定四位再去除多余尾零即可，
 * 不会出现 `1e-7` 这类草稿无法回填的写法。
 *
 * Args:
 *   value: 换算得到的积分数；非有限值视为缺价。
 *
 * Returns:
 *   十进制文本；无效时为 null。
 *
 * Examples:
 *   >>> decimalText(0.1)
 *   "0.1"
 */
export function decimalText(value: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const text = value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  return text === "" ? "0" : text;
}

/**
 * 校验换算结果能否作为基准价写入草稿。
 *
 * Args:
 *   credits: 换算得到的积分文本。
 *   unitSize: 计价用量。
 */
export function validCalculatedPrice(credits: string | null, unitSize: number) {
  if (credits === null) return false;
  if (!Number.isInteger(unitSize) || unitSize < 1 || unitSize > 2_147_483_647) return false;
  return /^\d+(?:\.\d{1,4})?$/.test(credits) && Number(credits) <= 2_147_483_647;
}
