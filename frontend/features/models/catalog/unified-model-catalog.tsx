"use client";

// 标准模型列表；供应商、渠道与内部成本在各自入口维护。就绪状态以后端为准。

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowDown, ArrowUp, ChevronRight, CircleAlert, CircleCheck, CircleMinus, Database, Image, ScanLine, Sparkles } from "lucide-react";
import { SearchInput } from "../../../components/ui/search-input";
import { FilterMenu } from "../../../components/ui/filter-menu";
import { AdminLoad, Pagination, useAdminResource } from "../../admin/admin-ui";
import { useAdminChanges } from "../../admin/admin-changes";
import { type CatalogModel, type ModelList } from "../../../lib/unified-models";
import {
  MODEL_CAPABILITIES,
  capabilityLabels,
  type ModelCapability,
} from "../unified-types";
import {
  READINESS_FILTERS,
  readinessLabel,
  type ReadinessFilter,
} from "./model-readiness";
import { AddModelMenu, modelAddTrigger } from "./add-model-menu";
import { PublicModelDialog } from "./public-model-dialog";
import { hasConvertedBasePrices, supplierReturnPath } from "./public-model-catalog";

import "./model-directory.css";

const pageSize = 8;
const abilities = [{ value: "", label: "全部能力" },
  ...MODEL_CAPABILITIES.map(value => ({ value, label: capabilityLabels[value] }))];
const statuses = [{ value: "", label: "全部状态" }, ...READINESS_FILTERS];

export function UnifiedModelCatalog() {
  const router = useRouter();
  const params = useSearchParams();
  const search = params.get("q") ?? "";
  const capability = (params.get("capability") ?? "") as ModelCapability | "";
  const readiness = (params.get("readiness") ?? "") as ReadinessFilter | "";
  const pageNumber = Number(params.get("page"));
  const page = Number.isSafeInteger(pageNumber) && pageNumber > 0 ? pageNumber : 1;
  const descending = params.get("order") === "desc";
  const addMode = params.get("catalog");
  const initialQuery = params.get("catalog_query")?.slice(0, 200) ?? "";
  const returnTo = supplierReturnPath(params.get("return_to"));
  const [query, setQuery] = useState(search);
  const [receipt, setReceipt] = useState<{ model: CatalogModel; message: string } | null>(null);
  useEffect(() => setQuery(search), [search]);

  // 搜索、筛选与分页都写进查询串，刷新、前进后退与概览待办的深链接都能还原。
  const path = `/site/admin/unified-models?limit=${pageSize}&offset=${(page - 1) * pageSize}&include_attention=true`
    + (descending ? "&order=desc" : "")
    + (search ? `&q=${encodeURIComponent(search)}` : "")
    + (capability ? `&capability=${encodeURIComponent(capability)}` : "")
    + (readiness ? `&readiness=${encodeURIComponent(readiness)}` : "");
  const resource = useAdminResource<ModelList>(path);
  useAdminChanges(false, resource.loading);

  const { reload } = resource;

  function setPublicOpen(open: boolean) {
    const values = new URLSearchParams(params.toString());
    if (open) values.set("catalog", "1");
    else values.delete("catalog");
    router.replace(`/admin/unified-models${values.size ? `?${values}` : ""}`, { scroll: false });
  }

  function closePublic() {
    if (returnTo) router.replace(returnTo);
    else setPublicOpen(false);
  }

  const openManual = useCallback(() => {
    const values = new URLSearchParams();
    if (returnTo) values.set("return_to", returnTo);
    if (initialQuery) values.set("catalog_query", initialQuery);
    router.push(`/admin/unified-models/new${values.size ? `?${values}` : ""}`);
  }, [router, returnTo, initialQuery]);
  useEffect(() => { if (addMode === "manual") openManual(); }, [addMode, openManual]);

  function finishAdding(model: CatalogModel, message: string) {
    const back = supplierReturnPath(returnTo, model.id);
    if (back) { router.replace(back); return; }
    setPublicOpen(false);
    setReceipt({ model, message });
    void reload();
  }

  const navigate = useCallback((next: { q?: string; capability?: string; readiness?: string; page?: number; desc?: boolean }) => {
    const values = new URLSearchParams();
    const q = next.q ?? search;
    const cap = next.capability ?? capability;
    const ready = next.readiness ?? readiness;
    const current = next.page ?? page;
    if (q) values.set("q", q);
    if (cap) values.set("capability", cap);
    if (ready) values.set("readiness", ready);
    if (next.desc ?? descending) values.set("order", "desc");
    if (current > 1) values.set("page", String(current));
    if (returnTo) values.set("return_to", returnTo);
    if (initialQuery) values.set("catalog_query", initialQuery);
    router.replace(`/admin/unified-models${values.size ? `?${values}` : ""}`, { scroll: false });
  }, [router, search, capability, readiness, page, returnTo, initialQuery, descending]);

  useEffect(() => {
    if (addMode || query.trim() === search) return;
    const timer = window.setTimeout(() => navigate({ q: query.trim(), page: 1 }), 350);
    return () => window.clearTimeout(timer);
  }, [query, search, navigate, addMode]);

  useEffect(() => {
    if (!resource.data || !location.hash.startsWith("#model-")) return;
    const target = document.getElementById(location.hash.slice(1));
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  }, [resource.data]);

  const items = resource.data?.items ?? [];
  const filtersActive = Boolean(search || capability || readiness);

  const SortIcon = descending ? ArrowDown : ArrowUp;
  return <section className="model-directory">
    <header className="directory-heading">
      <h1>标准模型</h1>
      <span aria-live="polite">{resource.data && `${resource.data.total} 个模型`}</span>
      <AddModelMenu onPublic={() => { setReceipt(null); setPublicOpen(true); }} onManual={openManual} />
    </header>
    {returnTo && <Link className="admin-back" href={returnTo}>返回供应商线路</Link>}
    {receipt && <p role="status">{receipt.message}：<Link href={`/admin/unified-models/${receipt.model.id}`}>{receipt.model.name}</Link>
      {!hasConvertedBasePrices(receipt.model.prices) && <> · <Link href={`/admin/unified-models/${receipt.model.id}/pricing`}>去定价</Link></>}
    </p>}
    <form className="directory-tools" onSubmit={(event) => { event.preventDefault(); navigate({ q: query.trim(), page: 1 }); }}>
      <SearchInput className="directory-search" label="搜索标准模型" maxLength={120} placeholder="搜索模型名称或 ID"
        value={query} onChange={event => setQuery(event.target.value)} onClear={() => { setQuery(""); navigate({ q: "", page: 1 }); }} />
      <FilterMenu label="按能力筛选" options={abilities} value={capability} width={188}
        onChange={value => navigate({ capability: value, page: 1 })} />
      <FilterMenu label="按就绪状态筛选" options={statuses} value={readiness} width={188}
        onChange={value => navigate({ readiness: value, page: 1 })} />
      <button type="button" className="directory-attention" aria-pressed={readiness === "attention"}
        onClick={() => navigate({ readiness: readiness === "attention" ? "" : "attention", page: 1 })}>
        <CircleAlert size={16} />需关注 <span>{resource.data?.attention_total ?? "–"}</span>
      </button>
    </form>

    <AdminLoad loading={resource.loading} error={resource.error} retry={reload}>
      {resource.data && (items.length === 0
        ? <div className="admin-empty">{page > 1 ? "本页暂无模型" : filtersActive ? "没有符合条件的标准模型" : "尚未创建标准模型"}
            {page > 1 ? <button type="button" onClick={() => navigate({ page: 1 })}>返回首页</button>
              : filtersActive && <button type="button" onClick={() => { setQuery(""); navigate({ q: "", capability: "", readiness: "", page: 1 }); }}>清除筛选</button>}
          </div>
        : <div className="directory-table" role="table" aria-label="标准模型列表">
            <div className="directory-head" role="row">
              <span role="columnheader" aria-sort={descending ? "descending" : "ascending"}>
                <button type="button" onClick={() => navigate({ desc: !descending, page: 1 })}>模型名称 <SortIcon size={14} /></button>
              </span>
              <span role="columnheader">能力</span>
              <span role="columnheader">可用线路</span>
              <span role="columnheader">站点状态</span>
              <span role="columnheader" className="sr-only">操作</span>
            </div>
            {items.map(model => <ModelRow key={model.id} model={model} list={params.toString()} />)}
          </div>)}
      {resource.data && resource.data.total > pageSize && <Pagination total={resource.data.total}
        page={page} pageSize={pageSize} change={(next) => navigate({ page: next })} />}
    </AdminLoad>

    {addMode === "1" && <PublicModelDialog mode="add" initialQuery={initialQuery} onManual={openManual}
      restoreFocusSelector={modelAddTrigger} onSuccess={finishAdding} onClose={closePublic} />}
  </section>;
}

function ModelRow({ model, list }: { model: CatalogModel; list: string }) {
  const state = model.readiness;
  const icons: Partial<Record<ModelCapability, typeof Sparkles>> = {
    chat: Sparkles, image_generation: Image, image_edit: Image, embedding: Database, rerank: ScanLine };
  const Icon = icons[model.capabilities[0]] ?? Sparkles;
  const Status = state?.status === "ready" ? CircleCheck : state?.status === "partial" ? CircleAlert : CircleMinus;
  const base = `/admin/unified-models/${model.id}`;
  const suffix = `?list=${encodeURIComponent(list)}`;
  return <div className="directory-row" role="row">
    <div className="directory-name" role="cell">
      <Icon size={17} />
      <div><Link id={`model-${model.id}`} href={base + suffix}>{model.name}</Link><small>{model.model_key}</small></div>
    </div>
    <div role="cell">{model.capabilities.map(name => capabilityLabels[name]).join(" · ") || "未选择能力"}</div>
    <div className="directory-lines" role="cell"><span>可用线路 </span>
      {state ? <><strong>{state.ready_line_count}</strong> / {state.line_count}</> : "待判定"}</div>
    <div role="cell" className="directory-state" data-state={state?.status}>
      <Status size={15} />{state ? readinessLabel(state.status) : "待判定"}
    </div>
    <div role="cell" className="directory-links">
      <Link href={`${base}/pricing${suffix}`} aria-label={`${model.name} 定价`}>定价</Link>
      <ChevronRight size={15} />
    </div>
  </div>;
}
