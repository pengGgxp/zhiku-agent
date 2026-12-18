"use client";

// 对话基准价的「按成本计算」入口：复用既有 PricingCalculator，把换算结果只回填售价草稿。
//
// PricingCalculator 沿用旧定价契约（按 capability 标识与数值积分），本组件负责在两者之间
// 做一次适配：把标准模型的对话各段映射成可计算的 Policy，再把结果还原成十进制字符串草稿。
// 它不发起任何写入——回填后仍需「预览影响」并确认才会保存，与单一编辑器的流程一致。

import { PricingCalculator } from "../../app/pricing-calculator";
import type { ModelPrice } from "../../lib/unified-models/types";
import type { ChatSegmentKey } from "../models/unified-types";
import { CHAT_CALCULATOR_CAPABILITY, decimalText, validCalculatedPrice } from "./cost-calculator-mapping";

export type CalculatedPrice = { unit_size: number; credits_per_unit: string };

/**
 * 按成本计算弹窗。
 *
 * Args:
 *   segment: 目标对话计价段。
 *   price: 该段当前草稿价，提供计价单位与用量作为初始值。
 *   version: 标准模型版本，仅用于满足旧定价契约的字段形状。
 *   busy: 页面是否正在提交，提交中禁用弹窗操作。
 *   restoreFocusSelector: 关闭后回焦的触发按钮选择器。
 *   onApply: 回填草稿的回调（单位量与基准积分）。
 *   onClose: 关闭弹窗。
 */
export function ChatCostCalculator({ segment, price, version, busy, restoreFocusSelector, onApply, onClose }: {
  segment: ChatSegmentKey;
  price: ModelPrice | undefined;
  version: number;
  busy: boolean;
  restoreFocusSelector: string;
  onApply: (value: CalculatedPrice) => void;
  onClose: () => void;
}) {
  const policy = {
    capability: CHAT_CALCULATOR_CAPABILITY[segment],
    // 对话各段固定按 Token 计价，与草稿中的单位一致。
    unit: "tokens",
    unit_size: price?.unit_size ?? 1000,
    credits_per_unit: price?.credits_per_unit === null || price?.credits_per_unit === undefined
      ? null : Number(price.credits_per_unit),
    enabled: price?.enabled ?? true,
    version,
  };
  return <PricingCalculator key={segment} policy={policy} busy={busy} close={onClose}
    restoreFocusSelector={restoreFocusSelector}
    apply={(patch) => {
      const unitSize = patch.unit_size ?? policy.unit_size;
      const credits = decimalText(patch.credits_per_unit ?? null);
      // 只回填合法结果；非法值不改动草稿，避免把无法保存的价格写进编辑区。
      if (!validCalculatedPrice(credits, unitSize)) return;
      onApply({ unit_size: unitSize, credits_per_unit: credits! });
    }} />;
}
