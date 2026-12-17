"use client";

// 标准模型列表（task-96 / #175）：搜索、能力与就绪筛选、用户售价、真实就绪状态，
// 以及公开模型导入入口。
//
// 这一页只表达管理员维护的标准模型与对外售价：供应商、渠道与内部成本在各自入口
// 维护，不在这里出现。就绪状态一律来自后端按实际线路、能力配置、凭据与售价计算的
// `readiness`，界面不自行推断「已开放」。

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Plus, Search } from "lucide-react";
import { ModelImportPanel } from "../pricing/model-import-panel";
import { AdminHeading, AdminLoad, Pagination, useAdminResource } from "../../admin/admin-ui";
import { useAdminChanges } from "../admin-changes";
import { type CatalogModel, type ModelList } from "../../../lib/unified-models";
import {
  MODEL_CAPABILITIES,
  capabilityLabels,
  compactDecimal,
  publicPriceRows,
  type ModelCapability,
} from "../../../features/models/unified-types";
import {
  READINESS_FILTERS,
  readinessSummaryText,
  type ReadinessFilter,
} from "../../../features/admin-models/model-readiness";
import "./unified-models.css";

const pageSize = 20;

export function UnifiedModelCatalog() {
  const router = useRouter();
  const params = useSearchParams();
  const search = params.get("q") ?? "";
  const capability = (params.get("capability") ?? "") as ModelCapability | "";
  const readiness = (params.get("readiness") ?? "") as ReadinessFilter | "";
  const page = Math.max(1, Number(params.get("page") ?? 1) || 1);
  const [query, setQuery] = useState(search);
  useEffect(() => setQuery(search), [search]);

  // 搜索、筛选与分页都写进查询串，刷新、前进后退与概览待办的深链接都能还原。
  const path = `/site/admin/unified-models?limit=${pageSize}&offset=${(page - 1) * pageSize}`
    + (search ? `&q=${encodeURIComponent(search)}` : "")
    + (capability ? `&capability=${capability}` : "")
    + (readiness ? `&readiness=${readiness}` : "");
  const resource = useAdminResource<ModelList>(path);
  useAdminChanges(false, resource.loading);

  const reload = useCallback(() => resource.reload(), [resource]);

  const navigate = useCallback((next: { q?: string; capability?: string; readiness?: string; page?: number }) => {
    const values = new URLSearchParams();
    const q = next.q ?? search;
    const cap = next.capability ?? capability;
    const ready = next.readiness ?? readiness;
    const current = next.page ?? page;
    if (q) values.set("q", q);
    if (cap) values.set("capability", cap);
    if (ready) values.set("readiness", ready);
    if (current > 1) values.set("page", String(current));
    router.replace(`/admin/unified-models${values.size ? `?${values}` : ""}`, { scroll: false });
  }, [router, search, capability, readiness, page]);

  const items = resource.data?.items ?? [];
  const filtersActive = Boolean(search || capability || readiness);

  return <>
    <AdminHeading title="标准模型">
      <Link className="primary" href="/admin/unified-models/new"><Plus size={16} />新增标准模型</Link>
    </AdminHeading>
    <p className="unified-description">
      标准模型是用户能看到和选择的唯一对象，能力与规格由这里统一维护。用户售价＝基准价 × 销售倍率，默认 1 倍。
      就绪状态按实际关联线路、能力配置与售价判定，缺价或无可用线路时不显示为已开放。
    </p>

    <form className="admin-filters" onSubmit={(event) => { event.preventDefault(); navigate({ q: query.trim(), page: 1 }); }}>
      <label>搜索模型
        <input placeholder="名称" value={query} aria-label="搜索模型名称"
          onChange={(event) => setQuery(event.target.value)} />
      </label>
      <label>能力
        <select value={capability} aria-label="按能力筛选"
          onChange={(event) => navigate({ capability: event.target.value, page: 1 })}>
          <option value="">全部</option>
          {MODEL_CAPABILITIES.map((item) => <option key={item} value={item}>{capabilityLabels[item]}</option>)}
        </select>
      </label>
      <label>就绪状态
        <select value={readiness} aria-label="按就绪状态筛选"
          onChange={(event) => navigate({ readiness: event.target.value, page: 1 })}>
          <option value="">全部</option>
          {READINESS_FILTERS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
      </label>
      <button className="secondary" type="submit"><Search size={16} />查询</button>
    </form>

    <AdminLoad loading={resource.loading} error={resource.error} retry={reload}>
      {items.length === 0
        ? <p className="admin-empty">{filtersActive ? "没有符合条件的标准模型" : "尚未创建标准模型"}</p>
        : <div className="unified-catalog" role="table" aria-label="标准模型列表">
            <div className="unified-catalog-head" role="row">
              <span role="columnheader">模型</span>
              <span role="columnheader">能力</span>
              <span role="columnheader">用户售价</span>
              <span role="columnheader">销售倍率</span>
              <span role="columnheader">就绪状态</span>
              <span role="columnheader" className="sr-only">操作</span>
            </div>
            {items.map((model) => <ModelRow key={model.id} model={model} />)}
          </div>}
      {resource.data && resource.data.total > pageSize && <Pagination total={resource.data.total}
        page={page} pageSize={pageSize} change={(next) => navigate({ page: next })} />}
    </AdminLoad>

    <section className="unified-section unified-import" aria-labelledby="unified-import-title">
      <div className="unified-section-heading">
        <h2 id="unified-import-title">公开模型导入</h2>
        <p>从公开模型目录导入已有定价；导入只写入标准售价，不创建或启用线路，也不重算历史账单。</p>
      </div>
      <ModelImportPanel onApplied={() => void reload()} />
    </section>
  </>;
}

/** 单行：模型身份、能力、对外售价与来自后端的真实就绪状态。 */
function ModelRow({ model }: { model: CatalogModel }) {
  const rows = publicPriceRows(model);
  const ready = model.readiness?.status === "ready";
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
        {/* 缺价如实显示「待配置」，不展示任何价格。 */}
        <strong>{row.sale ?? "待配置"}</strong>
        <small>{row.unit}</small>
      </span>)}
    </div>
    <div role="cell" className="unified-multiplier">
      <span className="unified-cell-label">销售倍率</span>
      <strong>{compactDecimal(model.sales_multiplier)}×</strong>
    </div>
    <div role="cell" className="unified-status">
      <span className="unified-cell-label">就绪状态</span>
      <span className="unified-readiness" data-ready={ready ? "true" : "false"}>
        {readinessSummaryText(model.readiness)}
      </span>
    </div>
    <div role="cell" className="unified-actions">
      <Link className="secondary" href={`/admin/unified-models/${model.id}`}>管理</Link>
      <Link className="secondary" href={`/admin/unified-models/${model.id}/pricing`}>定价</Link>
    </div>
  </div>;
}
