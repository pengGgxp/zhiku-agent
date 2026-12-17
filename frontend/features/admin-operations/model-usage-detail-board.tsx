"use client";

// 管理端单个标准模型的用量与毛利明细内容组件（task-99 接入真实接口）。
//
// 管理员专用：逐笔展示实际调用的计费项、用户收入（credits）、内部成本
// （cost_credits）与毛利（gross_margin_credits）。历史按下单时冻结的售价与成本，
// 不随当前价或线路变化重算。缺成本不报零，未知结算状态如实标注。
//
// 数据来自 `GET /site/admin/model-usage/events`；线路定位 ID 使用冻结快照，
// mapping_id 可下钻到供应商线路页核对。标题与五分区导航由模型详情 layout 统一提供，
// 本组件只负责用量明细内容区。

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useUrlFilters } from "./operations-filter-hook";
import { fetchUsageEvents } from "./operations-api";
import type { RangeQuery, UsageEventPage, UsageEventRow } from "./operations-types";
import { AdminLoad, Pagination } from "../../app/admin/admin-ui";
import { capabilityLabels, type ModelCapability } from "../models/unified-types";
import "./operations.css";

const pageSize = 20;

/** 用量明细内容区：读取该标准模型的事件流，带时间筛选与分页。 */
export function ModelUsageDetailBoard({ id }: { id: string }) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const filters = useUrlFilters(searchParams);
  const page = Math.max(1, Number(searchParams.get("page") ?? "1") || 1);

  const changePage = useCallback(
    (nextPage: number) => {
      const merged = new URLSearchParams(searchParams);
      if (nextPage <= 1) merged.delete("page");
      else merged.set("page", String(nextPage));
      const suffix = merged.size ? `?${merged}` : "";
      router.replace(suffix, { scroll: false });
    },
    [router, searchParams],
  );

  const query = useMemo<RangeQuery>(() => ({
    fromDate: filters.values.from_date || undefined,
    toDate: filters.values.to_date || undefined,
    limit: pageSize,
    offset: (page - 1) * pageSize,
  }), [filters.values.from_date, filters.values.to_date, page]);

  const { data, error, loading, reload } = useUsageEvents(id, query);

  return (
    <>
      <p className="unified-description">
        逐笔展示该标准模型的实际调用计费。用户收入只由销售价与账户规则决定；内部成本只影响毛利，
        不改变对用户收取的金额。历史按冻结售价与成本结算，不随定价修改重算。
      </p>
      <UsageEventFilters filters={filters} />
      <AdminLoad loading={loading} error={error} retry={reload}>
        {data && (
          <>
            {data.items.length === 0
              ? <p className="admin-empty">当前筛选范围内暂无用量记录。</p>
              : <div className="unified-catalog unified-usage-table" role="table" aria-label="用量与毛利明细">
                <div className="unified-catalog-head" role="row">
                  <span role="columnheader">时间</span>
                  <span role="columnheader">能力</span>
                  <span role="columnheader">用量</span>
                  <span role="columnheader">用户收入</span>
                  <span role="columnheader">内部成本</span>
                  <span role="columnheader">毛利</span>
                  <span role="columnheader">结算状态</span>
                  <span role="columnheader">线路</span>
                </div>
                {data.items.map((item) => <UsageRow key={item.id} usage={item} />)}
              </div>}
            <Pagination total={data.total} page={page} pageSize={data.limit} change={changePage} />
          </>
        )}
      </AdminLoad>
    </>
  );
}

/** 挂载该模型的事件明细查询，筛选或分页变化时重新读取。 */
function useUsageEvents(id: string, query: RangeQuery) {
  const [state, setState] = useState<{ data: UsageEventPage | null; error: string; loading: boolean }>({
    data: null, error: "", loading: true,
  });
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let alive = true;
    setState((prev) => ({ ...prev, loading: true, error: "" }));
    fetchUsageEvents({ ...query, modelId: id })
      .then((result) => { if (alive) setState({ data: result, error: "", loading: false }); })
      .catch((caught: unknown) => {
        if (!alive) return;
        setState({ data: null, error: caught instanceof Error ? caught.message : "加载失败", loading: false });
      });
    return () => { alive = false; };
  }, [id, query, reloadKey]);
  const reload = useCallback(() => setReloadKey((key) => key + 1), []);
  return { data: state.data, error: state.error, loading: state.loading, reload };
}

/** 时间筛选区，提交写回 URL。 */
function UsageEventFilters({ filters }: { filters: ReturnType<typeof useUrlFilters> }) {
  return (
    <form className="admin-filters" onSubmit={(event) => { event.preventDefault(); filters.submit(); }}>
      <label>
        起始时间（含）
        <input type="datetime-local" value={filters.values.from_date} onChange={(event) => filters.setFilter("from_date", event.target.value)} />
      </label>
      <label>
        结束时间（不含）
        <input type="datetime-local" value={filters.values.to_date} onChange={(event) => filters.setFilter("to_date", event.target.value)} />
      </label>
      <button type="submit">查询</button>
      <button type="button" className="secondary" onClick={filters.reset}>重置</button>
    </form>
  );
}

/** 单笔用量：收入、成本、毛利并排展示，缺成本或未知状态如实标注。 */
function UsageRow({ usage }: { usage: UsageEventRow }) {
  const capability = usage.capability as ModelCapability;
  const hasCost = usage.cost_credits !== null;
  const hasMargin = usage.gross_margin_credits !== null;
  return <div className="unified-catalog-row" role="row">
    <div className="unified-identity" role="cell">
      <span className="unified-usage-time">{new Date(usage.created_at).toLocaleString("zh-CN", { hour12: false })}</span>
      {usage.request_id && <small>请求 {usage.request_id.slice(0, 8)}…</small>}
    </div>
    <div className="unified-chips" role="cell">
      <span className="unified-chip">{capabilityLabels[capability] ?? usage.capability}</span>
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
      <strong>{hasCost ? usage.cost_credits : "无冻结成本"}</strong>
    </div>
    <div role="cell" className="unified-margin" data-unhealthy={
      hasMargin && Number(usage.gross_margin_credits) < 0 ? "true" : "false"}>
      <span className="unified-cell-label">毛利</span>
      <strong>{hasMargin ? usage.gross_margin_credits : "—"}</strong>
    </div>
    <div role="cell" className="unified-status">
      <span className="unified-cell-label">结算状态</span>
      <span className="unified-readiness" data-ready={usage.settlement_status === "settled" ? "true" : "false"}>
        {settlementLabel(usage.settlement_status)}
      </span>
    </div>
    <div role="cell" className="unified-status">
      <span className="unified-cell-label">线路</span>
      {usage.mapping_id && usage.connection_id
        ? <Link className="unified-line-link"
            href={`/admin/model-connections/${encodeURIComponent(usage.connection_id)}/models?mapping_id=${encodeURIComponent(usage.mapping_id)}`}>
            查看线路
          </Link>
        : <span className="unified-readiness" data-ready="false">{usage.line_status === "archived" ? "已归档" : "未知"}</span>}
    </div>
  </div>;
}

/** 结算状态文案；待扣与未知不伪装成已结算。 */
function settlementLabel(status: UsageEventRow["settlement_status"]) {
  if (status === "settled") return "已结算";
  if (status === "pending") return "待扣";
  return "状态未知";
}
