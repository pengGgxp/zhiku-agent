"use client";

// 标准模型列表（#175）：搜索、能力筛选、用户售价与就绪状态。
//
// 这一页只表达管理员维护的标准模型与对外售价；
// 供应商、渠道与内部成本在各自入口维护，不在这里出现。

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Coins, Plus, Search } from "lucide-react";
import { AdminHeading, AdminLoad, Pagination, useAdminResource } from "../../admin/admin-ui";
import { useAdminChanges } from "../../admin/admin-changes";
import {
  MODEL_CAPABILITIES,
  capabilityLabels,
  compactDecimal,
  modelReady,
  publicPriceRows,
  unconfiguredCount,
  type CatalogModel,
  type ModelCapability,
} from "../../../features/models/unified-types";
import "./unified-models.css";

const pageSize = 20;
type Envelope = { items: CatalogModel[]; total: number; limit: number; offset: number };

export function UnifiedModelCatalog() {
  const router = useRouter();
  const params = useSearchParams();
  const search = params.get("q") ?? "";
  const capability = (params.get("capability") ?? "") as ModelCapability | "";
  const page = Math.max(1, Number(params.get("page") ?? 1) || 1);
  const [query, setQuery] = useState(search);
  useEffect(() => setQuery(search), [search]);

  const path = "/site/admin/unified-models"
    + `?limit=${pageSize}&offset=${(page - 1) * pageSize}`
    + (search ? `&q=${encodeURIComponent(search)}` : "")
    + (capability ? `&capability=${capability}` : "");
  const resource = useAdminResource<Envelope>(path);
  useAdminChanges(false, resource.loading);

  const navigate = useCallback((next: { q?: string; capability?: string; page?: number }) => {
    const values = new URLSearchParams();
    const q = next.q ?? search;
    const cap = next.capability ?? capability;
    const current = next.page ?? page;
    if (q) values.set("q", q);
    if (cap) values.set("capability", cap);
    if (current > 1) values.set("page", String(current));
    router.replace(`/admin/unified-models${values.size ? `?${values}` : ""}`, { scroll: false });
  }, [router, search, capability, page]);

  const items = resource.data?.items ?? [];

  return <>
    <AdminHeading title="标准模型">
      <Link className="primary" href="/admin/unified-models/new"><Plus size={16} />新增标准模型</Link>
    </AdminHeading>
    <p className="unified-description">
      标准模型是用户能看到和选择的唯一对象，能力与规格由这里统一维护。用户售价＝基准价 × 销售倍率，默认 1 倍。
    </p>

    <form className="admin-filters" onSubmit={(event) => { event.preventDefault(); navigate({ q: query.trim(), page: 1 }); }}>
      <label>搜索模型<input placeholder="名称" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <label>能力<select value={capability} onChange={(event) => navigate({ capability: event.target.value, page: 1 })}>
        <option value="">全部</option>
        {MODEL_CAPABILITIES.map((item) => <option key={item} value={item}>{capabilityLabels[item]}</option>)}
      </select></label>
      <button className="secondary"><Search size={16} />查询</button>
    </form>

    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      {items.length === 0
        ? <p className="admin-empty">{search || capability ? "没有符合条件的标准模型" : "尚未创建标准模型"}</p>
        : <div className="unified-catalog" role="table" aria-label="标准模型列表">
            <div className="unified-catalog-head" role="row">
              <span role="columnheader">模型</span>
              <span role="columnheader">能力</span>
              <span role="columnheader">用户售价</span>
              <span role="columnheader">销售倍率</span>
              <span role="columnheader">状态</span>
              <span role="columnheader" className="sr-only">操作</span>
            </div>
            {items.map((model) => <ModelRow key={model.id} model={model} />)}
          </div>}
      {resource.data && resource.data.total > pageSize && <Pagination total={resource.data.total}
        page={page} pageSize={pageSize} change={(next) => navigate({ page: next })} />}
    </AdminLoad>
  </>;
}

/** 单行：模型身份、能力、对外售价与就绪状态。 */
function ModelRow({ model }: { model: CatalogModel }) {
  const ready = modelReady(model);
  const missing = unconfiguredCount(model);
  const rows = publicPriceRows(model);
  return <div className="unified-catalog-row" role="row">
    <div className="unified-identity" role="cell">
      <Link href={`/admin/unified-models/${model.id}`}>{model.name}</Link>
    </div>
    <div className="unified-chips" role="cell">
      <span className="unified-cell-label">能力</span>
      {model.capabilities.length
        ? model.capabilities.map((name) => <span className="unified-chip" key={name}>{capabilityLabels[name]}</span>)
        : <small>未选择能力</small>}
    </div>
    <div className="unified-sale" role="cell">
      <span className="unified-cell-label">用户售价</span>
      {rows.length === 0 && <small>—</small>}
      {rows.map((row) => <span key={`${row.capability}-${row.segmentLabel}`} className="unified-sale-row">
        <span>{row.label}{row.capability === "chat" ? ` · ${row.segmentLabel}` : ""}</span>
        <strong>{row.sale ?? "待配置"}</strong>
        <small>{row.unit}</small>
      </span>)}
    </div>
    <div role="cell" className="unified-multiplier">
      <span className="unified-cell-label">销售倍率</span>
      <strong>{compactDecimal(model.sales_multiplier)}×</strong>
    </div>
    <div role="cell" className="unified-status">
      <span className="unified-cell-label">状态</span>
      <span className="unified-readiness" data-ready={ready ? "true" : "false"}>
        {missing > 0 ? `${missing} 项价格待配置` : "已开放"}
      </span>
    </div>
    <div role="cell" className="unified-actions">
      <Link className="secondary" href={`/admin/unified-models/${model.id}`}>管理</Link>
      <Link className="secondary" href={`/admin/unified-models/${model.id}/pricing`}><Coins size={15} />定价</Link>
    </div>
  </div>;
}
