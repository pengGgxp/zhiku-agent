"use client";

// 售价与成本对照视图：标准售价 + 每条关联线路的成本、换算成本、预计毛利、
// 比较状态与成本来源。
//
// 可比较性完全由后端 `comparison_status` 决定：不可比较时换算成本与毛利显示
// 「—」，不报零、不虚构。桌面按行对照，窄屏纵向堆叠，不靠横向滚动对照售价与成本。

import {
  comparisonDimLabel,
  comparisonStatusText,
  costMultiplierText,
  costSourceText,
  inheritanceText,
  lineReasonText,
  quoteText,
} from "./pricing-comparison-labels";
import { contextTierLabel, unitLabel } from "../../models/unified-types";
import type { PriceQuote, PricingComparisonLine, PricingComparisonRow } from "../../../lib/unified-models/types";

/**
 * 售价与成本对照视图。
 *
 * Args:
 *   rows: 后端返回的对照行（详情或预览）。
 */
export function ComparisonView({ rows }: { rows: PricingComparisonRow[] }) {
  if (rows.length === 0) {
    return <p className="admin-empty">暂无关联线路的成本数据；成本来自供应商线路，绑定线路后按同单位对照。</p>;
  }
  return <div className="unified-comparison" role="table" aria-label="售价与成本对照">
    <div className="unified-comparison-head" role="row">
      <span role="columnheader">线路</span>
      <span role="columnheader">线路成本</span>
      <span role="columnheader">换算到售价单位</span>
      <span role="columnheader">预计毛利</span>
      <span role="columnheader">应用后（试算）</span>
    </div>
    {rows.map((row) => {
      const saleText = row.sale?.credits_per_unit ?? "待配置";
      const unitText = row.sale ? unitLabel(row.sale.unit, row.sale.unit_size) : "";
      return <div className="unified-comparison-group" role="rowgroup"
        key={`${row.capability}-${row.dimension}-${row.spec_key}`}>
        <div className="unified-comparison-group-head" role="row">
          <div className="unified-comparison-dim" role="rowheader">
            <strong>{comparisonDimLabel(row)}</strong>
            {row.spec_label && <small>规格 {row.spec_label}</small>}
          </div>
          <div className="unified-comparison-sale" role="cell">
            <span className="unified-sale-caption">标准售价</span>
            <strong className="unified-margin-value">{saleText}</strong>
            {unitText && <small>{unitText}</small>}
            {row.sale?.inherited_from && <small>{inheritanceText(row.sale)}</small>}
            <QuoteTiers quote={row.sale} />
          </div>
        </div>
        {row.lines.length === 0 && <p className="admin-empty unified-comparison-empty">该维度暂无关联线路。</p>}
        {row.lines.map((line) => <ComparisonLineView key={line.mapping_id} line={line} />)}
      </div>;
    })}
  </div>;
}

/** 单条线路的成本、换算成本、预计毛利、比较状态与来源。 */
function ComparisonLineView({ line }: { line: PricingComparisonLine }) {
  const comparable = line.comparison_status === "comparable";
  return <><div className="unified-comparison-line" role="row">
    <div className="unified-comparison-line-name" role="rowheader">
      <strong>{line.name}</strong>
      <small>{line.connection_name}</small>
      <span className={`unified-chip ${line.status === "ready" ? "success" : "warning"}`}>
        {line.status === "ready" ? "线路就绪" : "未就绪"}
      </span>
      {line.reason && <small>{lineReasonText(line.reason)}</small>}
    </div>
    <div className="unified-comparison-cell" role="cell">
      <span className="unified-cell-label">线路成本</span>
      <strong>{quoteText(line.cost)}</strong>
      <QuoteTiers quote={line.cost} />
      <small>{costSourceText(line.cost_source)}</small>
      {line.cost?.inherited_from && <small>{inheritanceText(line.cost)}</small>}
    </div>
    <div className="unified-comparison-cell" role="cell">
      <span className="unified-cell-label">换算到售价单位</span>
      <strong className={comparable ? "unified-margin-value" : "unified-muted"}>
        {line.cost_for_sale_unit ?? "—"}
      </strong>
      <small>{costMultiplierText(line)}</small>
    </div>
    <div className="unified-comparison-cell" role="cell">
      <span className="unified-cell-label">预计毛利</span>
      <strong className={comparable && line.gross_margin_credits !== null && Number(line.gross_margin_credits) < 0
        ? "unified-unhealthy" : "unified-margin-value"}>
        {line.gross_margin_credits ?? "—"}
      </strong>
      <small>{comparisonStatusText(line.comparison_status)}</small>
    </div>
    <div className="unified-comparison-cell unified-comparison-after" role="cell">
      <span className="unified-cell-label">应用后（试算）</span>
      {line.cost_changes_on_apply
        ? <>
          <strong>{quoteText(line.after_cost)}</strong>
          <QuoteTiers quote={line.after_cost} />
          {line.after_cost?.inherited_from && <small>{inheritanceText(line.after_cost)}</small>}
          <small>毛利 {line.after_gross_margin_credits ?? "—"}</small>
        </>
        : <span className="unified-muted">不变</span>}
    </div>
  </div>
  {line.context_tiers?.map((tier) => <div className="unified-comparison-line" role="row" key={tier.above_tokens}>
    <div className="unified-comparison-line-name" role="rowheader">
      <strong>{line.name} · {contextTierLabel(tier.above_tokens)}</strong>
      <small>标准售价 {quoteText(tier.sale)} {inheritanceText(tier.sale)}</small>
      {tier.current_sale && <small>线路当前售价 {quoteText(tier.current_sale)} {inheritanceText(tier.current_sale)}</small>}
    </div>
    <div className="unified-comparison-cell" role="cell">
      <span className="unified-cell-label">线路成本</span>
      <strong>{quoteText(tier.cost)}</strong>
      {tier.cost?.inherited_from && <small>{inheritanceText(tier.cost)}</small>}
    </div>
    <div className="unified-comparison-cell" role="cell">
      <span className="unified-cell-label">换算到售价单位</span>
      <strong>{tier.cost_for_sale_unit ?? "—"}</strong>
      <small>{costMultiplierText(line)}</small>
    </div>
    <div className="unified-comparison-cell" role="cell">
      <span className="unified-cell-label">预计毛利</span>
      <strong className={tier.gross_margin_credits !== null && Number(tier.gross_margin_credits) < 0 ? "unified-unhealthy" : "unified-margin-value"}>
        {tier.gross_margin_credits ?? "—"}
      </strong>
      <small>{comparisonStatusText(tier.comparison_status)}</small>
    </div>
    <div className="unified-comparison-cell unified-comparison-after" role="cell">
      <span className="unified-cell-label">应用后（试算）</span>
      {line.cost_changes_on_apply ? <>
        <strong>{quoteText(tier.after_cost)}</strong>
        {tier.after_cost?.inherited_from && <small>{inheritanceText(tier.after_cost)}</small>}
        <small>毛利 {tier.after_gross_margin_credits ?? "—"}</small>
      </> : <span className="unified-muted">不变</span>}
    </div>
  </div>)}
  </>;
}

function QuoteTiers({ quote }: { quote: PriceQuote | null }) {
  return quote?.context_tiers?.map((tier) => <small key={tier.above_tokens}>
    {contextTierLabel(tier.above_tokens)}：{tier.credits_per_unit} / {unitLabel(quote.unit, quote.unit_size)}
  </small>);
}
