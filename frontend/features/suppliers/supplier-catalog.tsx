"use client";

// 供应商列表（#175）：只呈现连接本身与上游模型规模。
//
// 这里刻意不展示用户售价：售价属于标准模型与定价入口，
// 供应商页只维护接入来源、凭据、成本倍率与模型映射。

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowRight, Plus, Search } from "lucide-react";
import { AdminHeading, AdminLoad, useAdminResource } from "../../app/admin/admin-ui";
import { useAdminChanges } from "../../app/admin/admin-changes";
import { ImageModelSettings } from "../../app/image-model-settings";
import {
  costMultiplierText,
  platformLabel,
  protocolLabel,
  trimDecimal,
  type SupplierConnection,
} from "./supplier-types";
import "./supplier-admin.css";

type Status = "all" | "enabled" | "disabled";

export function SupplierCatalog() {
  const router = useRouter();
  const params = useSearchParams();
  const search = params.get("q") ?? "";
  const status = (params.get("status") ?? "all") as Status;
  const [query, setQuery] = useState(search);
  useEffect(() => setQuery(search), [search]);

  const resource = useAdminResource<SupplierConnection[]>("/site/admin/model-connections");
  // 站点默认图片模型是同一批供应商线路的对外选择，附在这里保证有可达入口。
  const [imageState, setImageState] = useState({ dirty: false, busy: false });
  const imageStateChanged = useCallback((dirty: boolean, busy: boolean) => setImageState({ dirty, busy }), []);
  useAdminChanges(imageState.dirty, resource.loading || imageState.busy);

  function filter(nextQuery: string, nextStatus: Status) {
    const next = new URLSearchParams();
    if (nextQuery) next.set("q", nextQuery);
    if (nextStatus !== "all") next.set("status", nextStatus);
    router.replace(`/admin/model-connections${next.size ? `?${next}` : ""}`, { scroll: false });
  }

  const keyword = search.trim().toLowerCase();
  const items = resource.data?.filter((connection) => {
    const haystack = `${connection.name} ${platformLabel(connection.platform)} ${protocolLabel(connection.api_protocol)}`
      .toLowerCase();
    if (keyword && !haystack.includes(keyword)) return false;
    if (status === "enabled") return connection.enabled;
    if (status === "disabled") return !connection.enabled;
    return true;
  });

  return <>
    <AdminHeading title="供应商">
      <Link className="primary" href="/admin/model-connections/new"><Plus size={16} />添加供应商</Link>
    </AdminHeading>
    <p className="supplier-description">
      供应商是上游模型的实际接入来源。这里维护连接、密钥、成本倍率与上游模型映射；
      用户看到的模型名称和售价在「标准模型」与「模型定价」中统一维护。
    </p>

    <form className="admin-filters" onSubmit={(event) => { event.preventDefault(); filter(query.trim(), status); }}>
      <label>搜索供应商
        <input placeholder="名称、平台或调用类型" value={query}
          onChange={(event) => setQuery(event.target.value)} />
      </label>
      <label>状态
        <select value={status} onChange={(event) => filter(query.trim(), event.target.value as Status)}>
          <option value="all">全部</option>
          <option value="enabled">已启用</option>
          <option value="disabled">已停用</option>
        </select>
      </label>
      <button className="secondary"><Search size={16} />查询</button>
    </form>

    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      {!items?.length
        ? <p className="admin-empty">
            {resource.data?.length ? "没有符合条件的供应商" : "尚未添加供应商。添加后即可发现上游模型并绑定到标准模型。"}
          </p>
        : <div className="supplier-catalog" role="table" aria-label="供应商列表">
            <div className="supplier-catalog-head" role="row">
              <span role="columnheader">供应商 / 接入方式</span>
              <span role="columnheader">上游模型</span>
              <span role="columnheader">成本倍率</span>
              <span role="columnheader">状态</span>
              <span role="columnheader" className="sr-only">操作</span>
            </div>
            {items.map((connection) => <Row key={connection.id} connection={connection} />)}
          </div>}
    </AdminLoad>

    <section className="supplier-section" style={{ marginTop: "var(--form-section-gap)" }}>
      <div className="supplier-section-heading">
        <h2>站点默认图片模型</h2>
        <p>
          为全站的图片生成与编辑指定默认标准模型；用户不指定模型时按此执行。
          这里依赖已启用的供应商与图片能力配置，价格在「模型定价」维护。
        </p>
      </div>
      <ImageModelSettings state={imageStateChanged} />
    </section>
  </>;
}

/** 单个供应商行。 */
function Row({ connection }: { connection: SupplierConnection }) {
  const total = connection.model_count ?? 0;
  const available = connection.available_model_count ?? 0;
  // 有映射但全部不可用时提示原因，不假装“可用”。
  const warn = connection.enabled && total > 0 && available < total;
  return <div className="supplier-catalog-row" role="row">
    <div className="supplier-identity" role="cell">
      <Link href={`/admin/model-connections/${connection.id}`}>{connection.name}</Link>
      <small>{platformLabel(connection.platform)} · {protocolLabel(connection.api_protocol)}</small>
    </div>
    <div role="cell" className="supplier-cell">
      <span className="supplier-cell-label">上游模型</span>
      {total === 0
        ? <span className="supplier-state" data-warning={connection.enabled ? "true" : undefined}>
            {connection.enabled ? "尚未绑定模型" : "尚无模型"}
          </span>
        : <>
            <span className="supplier-mono">{available} / {total} 可用</span>
            {warn && <span className="supplier-state" data-warning="true">部分模型不可用</span>}
          </>}
    </div>
    <div role="cell" className="supplier-cell">
      <span className="supplier-cell-label">成本倍率</span>
      <span className="supplier-mono">{trimDecimal(connection.default_multiplier)}×</span>
      <span className="supplier-state">{costMultiplierText(null, connection.default_multiplier)}</span>
    </div>
    <div role="cell" className="supplier-cell">
      <span className="supplier-cell-label">状态</span>
      <span className="supplier-state" data-ready={connection.enabled ? "true" : undefined}>
        {connection.enabled ? "已启用" : "已停用"}
      </span>
      {!connection.has_api_key && <span className="supplier-state" data-warning="true">未保存密钥</span>}
    </div>
    <div role="cell" className="supplier-actions">
      <Link className="secondary" href={`/admin/model-connections/${connection.id}`}>管理<ArrowRight size={15} /></Link>
    </div>
  </div>;
}
