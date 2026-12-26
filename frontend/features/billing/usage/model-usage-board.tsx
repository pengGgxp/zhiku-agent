/** 全站模型用量与成本（`/admin/model-usage`）内容组件。
 *
 * 按模型与时间窗口查询站点管理员可读的实际结算、成本与毛利；汇总不受分页影响，
 * 模型行可下钻到该模型的用量明细页。不以当前价回算历史，缺成本不报零
 * （docs/admin-operations-api.md、tasks/admin-center.md）。
 */

"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowUpRight } from "lucide-react";
import { AdminHeading, AdminLoad, Pagination } from "../../admin/admin-ui";
import { useUrlFilters } from "./operations-filter-hook";
import { fetchModelUsage } from "./operations-api";
import type { ModelUsageList, ModelUsageSummary, RangeQuery } from "./operations-types";
import "./operations.css";

const pageSize = 20;

/** 模型用量内容区；页面装配由 app/admin/model-usage/page.tsx 负责。 */
export function ModelUsageBoard() {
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
    modelId: filters.values.model_id || undefined,
    limit: pageSize,
    offset: (page - 1) * pageSize,
  }), [filters.values.from_date, filters.values.to_date, filters.values.model_id, page]);

  const { data, error, loading, reload } = useModelUsage(query);

  return (
    <>
      <AdminHeading title="全站模型用量与成本">
        <button className="secondary" onClick={reload}>刷新</button>
      </AdminHeading>
      <UsageFilters filters={filters} />
      <AdminLoad error={error} loading={loading} retry={reload}>
        {data && (
          <>
            <UsageSummary summary={data.summary} gaps={data.measurement_gaps} />
            <ModelBreakdown
              items={data.items} total={data.total} limit={data.limit} offset={data.offset}
              changePage={changePage}
            />
          </>
        )}
      </AdminLoad>
    </>
  );
}

/** 挂载用量汇总查询，筛选或分页变化时重新读取。 */
function useModelUsage(query: RangeQuery) {
  const [state, setState] = useState<{ data: ModelUsageList | null; error: string; loading: boolean }>({
    data: null, error: "", loading: true,
  });
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let alive = true;
    setState((prev) => ({ ...prev, loading: true, error: "" }));
    fetchModelUsage(query)
      .then((result) => { if (alive) setState({ data: result, error: "", loading: false }); })
      .catch((caught: unknown) => {
        if (!alive) return;
        setState({ data: null, error: caught instanceof Error ? caught.message : "加载失败", loading: false });
      });
    return () => { alive = false; };
  }, [query, reloadKey]);
  const reload = useCallback(() => setReloadKey((key) => key + 1), []);
  return { data: state.data, error: state.error, loading: state.loading, reload };
}

/** 筛选区：时间窗口、模型、账户，提交写回 URL。 */
function UsageFilters({ filters }: { filters: ReturnType<typeof useUrlFilters> }) {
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
      <label>
        标准模型 ID
        <input placeholder="标准模型 UUID" value={filters.values.model_id} onChange={(event) => filters.setFilter("model_id", event.target.value)} />
      </label>
      <label>
        账户 ID
        <input placeholder="账户 UUID" value={filters.values.account_id} onChange={(event) => filters.setFilter("account_id", event.target.value)} />
      </label>
      <button type="submit">查询</button>
      <button type="button" className="secondary" onClick={filters.reset}>重置</button>
    </form>
  );
}

/** 汇总卡：结算三分类、覆盖成本与毛利；无覆盖时不报零。 */
function UsageSummary({ summary, gaps }: { summary: ModelUsageSummary; gaps: ModelUsageList["measurement_gaps"] }) {
  return (
    <section className="admin-operations-section">
      <h2>用量汇总</h2>
      <p className="admin-operations-section-note">
        汇总全部匹配范围，不受分页影响。同一批已结算且有冻结成本的事件才计入覆盖成本与毛利。
      </p>
      <dl className="admin-metrics">
        <div>
          <dt>模型调用</dt>
          <dd>{summary.model_calls}</dd>
          <small className="admin-metric-hint">按有正用量的模型计量记录统计，同一实际调用只计一次。</small>
        </div>
        <div>
          <dt>用量事件</dt>
          <dd>{summary.events}</dd>
          <small className="admin-metric-hint">已结算 {summary.settled_events}、待扣 {summary.pending_events}、状态未知 {summary.unknown_events}。</small>
        </div>
        <div>
          <dt>已结算积分</dt>
          <dd>{summary.settled_credits}</dd>
          <small className="admin-metric-hint">待扣 {summary.pending_credits}、状态未知 {summary.unknown_credits} 不是扣款。</small>
        </div>
        <div>
          <dt>覆盖成本</dt>
          <dd>{summary.covered_cost_credits ?? "—"}</dd>
          <small className="admin-metric-hint">仅覆盖同批已结算且有冻结成本的事件；无覆盖时不报零。</small>
        </div>
        <div>
          <dt>覆盖毛利</dt>
          <dd>{summary.covered_gross_margin_credits ?? "—"}</dd>
          <small className="admin-metric-hint">覆盖收入 {summary.covered_settled_credits ?? "—"}；缺成本或无覆盖不推算毛利。</small>
        </div>
        <div>
          <dt>待扣记录</dt>
          <dd>{summary.pending_events}</dd>
          <small className="admin-metric-hint">按待扣用量汇总，不逐笔展示待扣请求明细。</small>
        </div>
      </dl>
      <p className="admin-operations-section-note" style={{ marginTop: 16 }}>
        用量缺失 {gaps.usage_missing}、调用结果未确认 {gaps.outcome_unknown}；这些记录不冒充实际用量或成本，零也不表示所有调用都有可核实凭据。
      </p>
      {summary.pending_events > 0 && (
        <p className="admin-operations-pending">
          当前窗口存在 {summary.pending_events} 条待扣记录、合计 {summary.pending_credits} 积分。
          本页只给出同口径待扣用量汇总，待扣请求明细以逐笔用量记录为准。
        </p>
      )}
    </section>
  );
}

/** 模型拆分：每行下钻到该模型的用量明细页；无归属组置后。 */
function ModelBreakdown({ items, total, limit, offset, changePage }: {
  items: ModelUsageList["items"]; total: number; limit: number; offset: number;
  changePage: (page: number) => void;
}) {
  const page = Math.floor(offset / Math.max(1, limit)) + 1;
  const [sort, setSort] = useState<"model_calls" | "covered_cost_credits" | "settled_credits">("model_calls");
  const ordered = [...items].sort((a,b) => Number(b[sort] ?? -1) - Number(a[sort] ?? -1));
  const peak = Math.max(1,...items.map(item => Number(item[sort] ?? 0)));
  return (
    <section className="admin-operations-section">
      <h2>按模型拆分</h2>
      {!!items.length && <div className="desk-tabs" aria-label="本页模型比较">
        <span>本页对比</span>
        {(["model_calls","settled_credits","covered_cost_credits"] as const).map((key,index) =>
          <button key={key} aria-pressed={key === sort} onClick={() => setSort(key)}>{["调用","已结算积分","覆盖成本"][index]}</button>)}
      </div>}
      <p className="admin-operations-section-note">模型归属只按冻结 ID；无归属的历史用量保留为独立组。</p>
      {items.length === 0 ? (
        <p className="admin-empty">当前筛选范围内没有模型用量。</p>
      ) : (
        <div className="admin-table-wrap">
          <table className="admin-table" aria-label="按模型的用量与成本">
            <thead>
              <tr>
                <th scope="col">模型</th>
                <th scope="col">调用</th>
                <th scope="col">已结算积分</th>
                <th scope="col">覆盖成本</th>
                <th scope="col">覆盖毛利</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {ordered.map((row) => (
                <tr key={row.model_id ?? "unattributed"}>
                  <td>
                    {row.model_name ?? "未归属标准模型"}
                    {row[sort] != null && <meter className="usage-comparison" min={0} max={peak} value={Number(row[sort])} aria-label="本页相对用量" />}
                    {row.model_id && <small>{row.model_id}</small>}
                  </td>
                  <td>{row.model_calls}</td>
                  <td>{row.settled_credits}</td>
                  <td>{row.covered_cost_credits ?? "—"}</td>
                  <td>{row.covered_gross_margin_credits ?? "—"}</td>
                  <td>
                    {row.model_id
                      ? (
                        <Link className="secondary" href={`/admin/unified-models/${encodeURIComponent(row.model_id)}/usage`}>
                          用量明细 <ArrowUpRight size={14} />
                        </Link>
                      )
                      : <span className="admin-operations-runtime">不归属标准模型</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Pagination total={total} page={page} pageSize={limit} change={changePage} />
    </section>
  );
}
