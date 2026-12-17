"use client";

// 管理端模型用量与毛利账单（#175 / #182）。
//
// 管理员专用：逐笔展示实际调用的计费项、用户收入（credits）、内部成本
// （cost_credits）与毛利（gross_margin_credits），以及产生该笔成本的映射。
// 内部成本与映射是管理员维护对象，用户接口不返回这些字段；
// 用户侧收费明细只能来自面向用户的接口，绝不能复用本页数据。

import { useEffect, useState } from "react";
import Link from "next/link";
import { RefreshCw, Scale } from "lucide-react";
import { listModelUsage, type ModelUsage, type Page } from "../../../../lib/unified-models";
import { AdminHeading, AdminLoad, Pagination } from "../../admin-ui";
import { capabilityLabels, type ModelCapability } from "../../../../features/models/unified-types";
import "../unified-models.css";

const pageSize = 20;
const empty: Page<ModelUsage> = { items: [], total: 0, limit: pageSize, offset: 0 };

export function ModelUsageBoard({ id }: { id: string }) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Page<ModelUsage> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true); setError("");
    void listModelUsage(id, { limit: pageSize, offset: (page - 1) * pageSize }).then((result) => {
      if (!alive) return;
      setData(result);
      setLoading(false);
    }).catch((caught: unknown) => {
      if (!alive) return;
      setError(caught instanceof Error ? caught.message : "加载失败");
      setLoading(false);
    });
    return () => { alive = false; };
  }, [id, page, reloadKey]);

  const items = data?.items ?? [];
  const total = data?.total ?? 0;

  return <>
    <Link href="/admin/unified-models" className="admin-back">标准模型</Link>
    <AdminHeading title="用量与毛利账单">
      <button className="secondary" onClick={() => setReloadKey((current) => current + 1)}>
        <RefreshCw size={15} />刷新</button>
    </AdminHeading>
    <p className="unified-description">
      逐笔展示该标准模型的实际调用计费。用户收入只由销售价与账户规则决定；
      供应商成本倍率只影响内部成本，进而影响毛利，绝不改变对用户收取的金额。
      历史账单按下单时冻结的售价结算，不随定价修改重算。此页仅管理员可见。
    </p>
    <AdminLoad loading={loading} error={error} retry={() => setReloadKey((current) => current + 1)}>
      {items.length === 0
        ? <p className="admin-empty">暂无用量记录。</p>
        : <div className="unified-catalog unified-usage-table" role="table" aria-label="用量与毛利明细">
          <div className="unified-catalog-head" role="row">
            <span role="columnheader">时间</span>
            <span role="columnheader">能力</span>
            <span role="columnheader">用量</span>
            <span role="columnheader">用户收入</span>
            <span role="columnheader">内部成本</span>
            <span role="columnheader">毛利</span>
            <span role="columnheader">结算状态</span>
          </div>
          {items.map((item) => <UsageRow key={item.id} usage={item} />)}
        </div>}
      {total > pageSize && <Pagination total={total} page={page} pageSize={pageSize} change={setPage} />}
    </AdminLoad>
  </>;
}

/** 单笔用量：收入、成本、毛利并排展示，缺成本的笔目如实标注。 */
function UsageRow({ usage }: { usage: ModelUsage }) {
  const capability = usage.capability as ModelCapability;
  const hasCost = usage.cost_credits !== null;
  const hasMargin = usage.gross_margin_credits !== null;
  return <div className="unified-catalog-row" role="row">
    <div className="unified-identity" role="cell">
      <span className="unified-usage-time">{new Date(usage.created_at).toLocaleString("zh-CN", { hour12: false })}</span>
      {usage.request_id && <small>请求 {usage.request_id.slice(0, 8)}…</small>}
    </div>
    <div className="unified-chips" role="cell">
      <span className="unified-chip">{capabilityLabels[capability] ?? capability}</span>
    </div>
    <div role="cell" className="unified-multiplier">
      <span className="unified-cell-label">用量</span>
      <strong>{usage.units.toLocaleString()}{usage.unit ? ` ${usage.unit}` : ""}</strong>
    </div>
    <div role="cell" className="unified-multiplier">
      <span className="unified-cell-label">用户收入</span>
      <strong>{usage.credits}</strong>
    </div>
    <div role="cell" className="unified-multiplier">
      <span className="unified-cell-label">内部成本</span>
      <strong>{hasCost ? usage.cost_credits : "无映射成本"}</strong>
    </div>
    <div role="cell" className="unified-margin" data-unhealthy={
      hasMargin && Number(usage.gross_margin_credits) < 0 ? "true" : "false"}>
      <span className="unified-cell-label">毛利</span>
      <strong>{hasMargin ? usage.gross_margin_credits : "—"}</strong>
    </div>
    <div role="cell" className="unified-status">
      <span className="unified-cell-label">结算状态</span>
      <span className="unified-readiness" data-ready={usage.settlement_status === "settled" ? "true" : "false"}>
        {usage.settlement_status === "settled" ? "已结算" : "待结算"}
      </span>
    </div>
  </div>;
}
