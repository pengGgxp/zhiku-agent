/** 全站消费记录（`/admin/consumption`）内容组件。
 *
 * 只列实际消费借记（用量结算、存储套餐购买），不含充值、赠送、人工调账或待扣。
 * 金额保留账本负数符号；模型筛选按冻结归属，整笔流水只出现一次，
 * 不把筛选后的整笔金额当作该模型独占收入（docs/admin-operations-api.md）。
 */

"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { AdminHeading, AdminLoad, Pagination } from "../../admin/admin-ui";
import { useUrlFilters } from "./operations-filter-hook";
import { fetchConsumption } from "./operations-api";
import type { ConsumptionList, RangeQuery } from "./operations-types";
import "./operations.css";

const pageSize = 20;

/** 消费记录内容区；页面装配由 app/admin/consumption/page.tsx 负责。 */
export function ConsumptionBoard() {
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
    accountId: filters.values.account_id || undefined,
    limit: pageSize,
    offset: (page - 1) * pageSize,
  }), [filters.values.from_date, filters.values.to_date, filters.values.model_id, filters.values.account_id, page]);

  const { data, error, loading, reload } = useConsumption(query);

  return (
    <>
      <AdminHeading title="消费记录">
        <button className="secondary" onClick={reload}>刷新</button>
      </AdminHeading>
      <ConsumptionFilters filters={filters} />
      <AdminLoad error={error} loading={loading} retry={reload}>
        {data && (
          <>
            <ConsumptionSummary total={data.total} consumed={data.consumed_credits} />
            <ConsumptionTable items={data.items} />
            <Pagination total={data.total} page={page} pageSize={data.limit} change={changePage} />
          </>
        )}
      </AdminLoad>
    </>
  );
}

/** 挂载消费流水查询，筛选或分页变化时重新读取。 */
function useConsumption(query: RangeQuery) {
  const [state, setState] = useState<{ data: ConsumptionList | null; error: string; loading: boolean }>({
    data: null, error: "", loading: true,
  });
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let alive = true;
    setState((prev) => ({ ...prev, loading: true, error: "" }));
    fetchConsumption(query)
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
function ConsumptionFilters({ filters }: { filters: ReturnType<typeof useUrlFilters> }) {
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

/** 消费汇总：金额是全部匹配范围的消费正数。 */
function ConsumptionSummary({ total, consumed }: { total: number; consumed: string }) {
  return (
    <section className="admin-operations-section">
      <h2>消费汇总</h2>
      <dl className="admin-metrics">
        <div>
          <dt>消费笔数</dt>
          <dd>{total}</dd>
        </div>
        <div>
          <dt>消费积分</dt>
          <dd>{consumed}</dd>
          <small className="admin-metric-hint">全部匹配范围的实际消费借记，不含充值、赠送与待扣。</small>
        </div>
      </dl>
    </section>
  );
}

/** 消费流水表：只读列出实际借记，模型下钻到对应模型用量页。 */
function ConsumptionTable({ items }: { items: ConsumptionList["items"] }) {
  if (items.length === 0) {
    return <section className="admin-operations-section">
      <p className="admin-empty">当前筛选范围内没有实际消费记录。</p>
    </section>;
  }
  return (
    <section className="admin-operations-section">
      <h2>消费明细</h2>
      <p className="admin-operations-section-note">
        金额保留账本负数符号。模型筛选下整笔流水只出现一次，不代表该模型独占收入。
      </p>
      <div className="admin-table-wrap">
        <table className="admin-table" aria-label="消费流水">
          <thead>
            <tr>
              <th scope="col">时间</th>
              <th scope="col">账户</th>
              <th scope="col">类型</th>
              <th scope="col">金额</th>
              <th scope="col">余额</th>
              <th scope="col">关联</th>
            </tr>
          </thead>
          <tbody>
            {items.map((row) => (
              <tr key={row.id}>
                <td><time dateTime={row.created_at}>{new Date(row.created_at).toLocaleString("zh-CN", { hour12: false })}</time></td>
                <td><Link href={`/admin/users/${encodeURIComponent(row.account_id)}`}>{row.account_id.slice(0, 8)}…</Link></td>
                <td><details><summary>{consumptionKindLabel(row.kind)}</summary>
                  <dl className="ledger-receipt">
                    <dt>流水号</dt><dd>{row.id}</dd>
                    {row.request_id && <><dt>请求号</dt><dd>{row.request_id}</dd></>}
                    <dt>账户</dt><dd>{row.account_id}</dd>
                    <dt>本次扣款</dt><dd>{row.amount} 积分</dd>
                    <dt>扣款后余额</dt><dd>{row.balance_after} 积分</dd>
                  </dl>
                </details></td>
                <td className="admin-operations-amount">{row.amount}</td>
                <td>{row.balance_after}</td>
                <td>
                  {row.model_ids.length > 0
                    ? row.model_ids.map((modelId) => (
                      <Link key={modelId} className="unified-line-link" href={`/admin/unified-models/${encodeURIComponent(modelId)}/usage`}>
                        模型 {modelId.slice(0, 8)}…
                      </Link>
                    ))
                    : <span className="admin-operations-runtime">{row.capability ?? "—"}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** 消费类型文案。 */
function consumptionKindLabel(kind: ConsumptionList["items"][number]["kind"]) {
  return kind === "usage_settlement" ? "用量结算" : "存储套餐";
}
