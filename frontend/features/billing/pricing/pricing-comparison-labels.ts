// 管理后台「价格与成本」对照的纯文本与口径辅助。
//
// 只做展示层的中文文案与格式化，不参与计价，也不决定可比较性——可比较性由
// 后端返回的 `comparison_status` 决定，这里只负责如实翻译与呈现。
// 金额一律为十进制字符串，缺价/缺成本为 null，显示为「—」而非 0。

import {
  capabilityLabels,
  chatSegmentLabel,
  chatSegments,
  compactDecimal,
  unitLabel,
} from "../../models/unified-types";
import type {
  PriceQuote,
  PricingComparisonLine,
  PricingComparisonRow,
} from "../../../lib/unified-models/types";

/** 线路未就绪原因的中文可执行提示。 */
export function lineReasonText(reason: string) {
  const map: Record<string, string> = {
    no_line: "先绑定供应商线路",
    capability_unconfigured: "先在模型设置补全能力",
    line_disabled: "重新启用线路",
    connection_disabled: "先启用供应商",
    service_not_ready: "先在供应商侧修复连接",
    not_published: "先发布线路",
    pricing_unconfigured: "先到价格与成本补全",
  };
  return map[reason] ?? reason;
}

/** 成本来源的中文说明。 */
export function costSourceText(source: PricingComparisonLine["cost_source"]) {
  if (source === "legacy_mapping_cost") return "旧映射成本";
  if (source === "catalog_cost") return "标准独立成本";
  if (source === "catalog_sale_base") return "按售价基准回退";
  return "无独立成本";
}

/** 成本倍率来源说明：覆盖替代默认，旧成本倍率固定为 1。 */
export function costMultiplierText(line: PricingComparisonLine) {
  if (line.cost_source === "legacy_mapping_cost") return "旧成本倍率固定 1";
  if (line.cost_multiplier_source === "mapping_override") return `覆盖倍率 ${compactDecimal(line.cost_multiplier ?? "1")}×`;
  if (line.cost_multiplier_source === "connection_default") return `继承默认 ${compactDecimal(line.cost_multiplier ?? "1")}×`;
  return "无倍率";
}

/** 比较状态的中文说明；不可比较时不报零、不虚构毛利。 */
export function comparisonStatusText(status: PricingComparisonLine["comparison_status"]) {
  if (status === "comparable") return "可比较";
  if (status === "sale_missing") return "售价缺失";
  if (status === "cost_missing") return "成本缺失";
  if (status === "unit_mismatch") return "单位不符";
  return "规格不支持";
}

/**
 * 维度标题：对话带维度名，图片带规格标识。
 *
 * Args:
 *   row: 一条售价成本对照行。
 */
export function comparisonDimLabel(row: PricingComparisonRow) {
  const base = capabilityLabels[row.capability];
  if (row.capability === "chat" && row.dimension) {
    const segment = chatSegments.find((item) => item.key === row.dimension);
    return segment ? `对话 · ${segment.label}` : `对话 · ${row.dimension}`;
  }
  return base;
}

/**
 * 报价文本：金额加单位；缺价为「—」。
 *
 * Args:
 *   quote: 后端返回的报价对象，可为 null。
 */
export function quoteText(quote: PriceQuote | null) {
  if (!quote) return "—";
  return `${quote.credits_per_unit ?? "待配置"} / ${unitLabel(quote.unit, quote.unit_size)}`;
}

export function inheritanceText(quote: PriceQuote | null) {
  return quote?.inherited_from ? `继承${chatSegmentLabel(quote.inherited_from)}` : "";
}
