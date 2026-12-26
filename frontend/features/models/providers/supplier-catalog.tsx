"use client";

// 供应商列表（#175）：只呈现连接本身与上游模型规模。
//
// 这里刻意不展示用户售价：售价属于标准模型与定价入口，
// 供应商页只维护接入来源、凭据、成本倍率与模型映射。

import { useEffect, useState } from "react";
import Link from "next/link";
import { FilterMenu } from "../../../components/ui/filter-menu";
import type { ModelMapping } from "../../../lib/unified-models";
import { mappingAvailabilityLabel } from "./supplier-types";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowRight, Plus, Search } from "lucide-react";
import { AdminHeading, AdminLoad, useAdminResource } from "../../admin/admin-ui";
import { useAdminChanges } from "../../admin/admin-changes";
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
  useAdminChanges(false, resource.loading);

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

    <form className="admin-filters" onSubmit={(event) => { event.preventDefault(); filter(query.trim(), status); }}>
      <label>搜索供应商
        <input placeholder="名称、平台或调用类型" value={query}
          onChange={(event) => setQuery(event.target.value)} />
      </label>
      <FilterMenu label="供应商状态" value={status} options={[{value:"all",label:"全部状态"},{value:"enabled",label:"已启用"},{value:"disabled",label:"已停用"}]}
        onChange={value => filter(query.trim(),value as Status)} />
      <button className="secondary"><Search size={16} />查询</button>
    </form>

    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      {!items?.length
        ? <p className="admin-empty">
            {resource.data?.length ? "没有符合条件的供应商" : "尚未添加供应商。添加后即可发现上游模型并绑定到标准模型。"}
          </p>
        : <div className="people-desk supplier-desk" data-open={items.some(item => item.id === params.get("connection"))}>
          <div className="people-roster">
          <div className="supplier-catalog" role="table" aria-label="供应商列表">
            <div className="supplier-catalog-head" role="row">
              <span role="columnheader">供应商 / 接入方式</span>
              <span role="columnheader">上游模型</span>
            </div>
            {items.map(connection => <Link key={connection.id} className="supplier-pick" role="row"
              aria-current={connection.id === (params.get("connection") || items[0].id)}
              href={`?${new URLSearchParams({...Object.fromEntries(params), connection:connection.id})}`} scroll={false}>
              <span role="cell"><strong>{connection.name}</strong><small>{platformLabel(connection.platform)} · {connection.enabled ? "已启用" : "已停用"}</small></span>
              <span role="cell">{connection.available_model_count ?? 0} / {connection.model_count ?? 0} 可用</span>
            </Link>)}
          </div></div>
          <ConnectionInspector connection={items.find(item => item.id === params.get("connection")) ?? items[0]} />
        </div>}
    </AdminLoad>

  </>;
}

function ConnectionInspector({connection}: {connection:SupplierConnection}) {
  const params = new URLSearchParams(useSearchParams());
  params.delete("connection");
  const mappings = useAdminResource<ModelMapping[]>("/site/admin/model-mappings");
  const lines = mappings.data?.filter(line => line.connection_id === connection.id);
  return <article className="people-inspector">
    <Link className="admin-back" href={`/admin/model-connections?${params}`}>返回供应商</Link>
    <Row connection={connection} />
    <h2>关联线路</h2>
    <AdminLoad loading={mappings.loading} error={mappings.error} retry={mappings.reload}>
      {lines?.length ? <div className="admin-table-wrap"><table className="admin-table">
        <thead><tr><th>上游模型</th><th>标准模型</th><th>状态</th></tr></thead>
        <tbody>{lines.map(line => <tr key={line.id}><td>{line.name}<small>{line.model}</small></td>
          <td>{line.model_name}</td><td>{mappingAvailabilityLabel(line.unavailable_reason)}</td></tr>)}</tbody>
      </table></div> : <p className="admin-empty">暂无关联线路</p>}
    </AdminLoad>
    <p><Link className="admin-back" href="/admin/default-models?section=image">图片默认模型与付费测试</Link></p>
  </article>;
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
