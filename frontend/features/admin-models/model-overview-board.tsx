"use client";

// 模型详情 · 概览区（task-96 / #175）。
//
// 呈现模型身份与来自后端的**真实站点就绪状态**，按能力逐项展示状态与阻断原因，
// 并给出关联线路摘要。只做只读呈现与直达入口：
// - 补价直达「价格与成本」；
// - 线路修复直达「供应线路」，再按线路跳到供应商侧。
//
// 不在本区判定「用户能否调用」：站点就绪不等于特定账户授权，也不等于上游实时健康。

import Link from "next/link";
import { useEffect, useState } from "react";
import { AlertTriangle, CircleCheck, Network } from "lucide-react";
import { getModel, type CatalogModel } from "../../lib/unified-models";
import { AdminLoad } from "../../app/admin/admin-ui";
import { useAdminChanges } from "../../app/admin/admin-changes";
import { capabilityLabels, compactDecimal } from "../models/unified-types";
import {
  orderLines,
  reasonText,
  readinessLabel,
  type ModelLine,
} from "./model-readiness";
import { detailPath } from "./detail-sections";
import "./admin-models.css";

export function ModelOverviewBoard({ id }: { id: string }) {
  const [model, setModel] = useState<CatalogModel | null>(null);
  const [lines, setLines] = useState<ModelLine[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true); setError("");
    void getModel(id).then((data) => {
      if (!alive) return;
      setModel(data);
      setLines(orderLines(data.lines ?? []));
      setLoading(false);
    }).catch((caught: unknown) => {
      if (!alive) return;
      setError(caught instanceof Error ? caught.message : "加载失败");
      setLoading(false);
    });
    return () => { alive = false; };
  }, [id, reloadKey]);

  useAdminChanges(false, loading);

  const readiness = model?.readiness ?? null;
  const blocked = (readiness?.capabilities ?? []).filter((item) => item.reason !== null);
  const hasBlockedLine = lines.some((line) => line.capabilities.some((item) => item.reason !== null));

  return <AdminLoad loading={loading} error={error} retry={() => setReloadKey((current) => current + 1)}>
    {model && readiness && <div className="unified-form unified-overview">
      <section className="unified-section">
        <div className="unified-section-heading">
          <h2>站点就绪状态</h2>
          <p>站点级就绪，按实际线路、能力配置、凭据与售价判定；不等于特定账户授权或上游实时健康。</p>
        </div>
        <div className="unified-identity-block">
          <div className="unified-identity-row">
            <span className="unified-cell-label">能力</span>
            <div className="unified-chips">
              {model.capabilities.length
                ? model.capabilities.map((cap) => <span className="unified-chip" key={cap}>{capabilityLabels[cap]}</span>)
                : <small>未选择能力</small>}
            </div>
          </div>
          <div className="unified-identity-row">
            <span className="unified-cell-label">销售倍率</span>
            <strong className="unified-tabular">{compactDecimal(model.sales_multiplier)}×</strong>
          </div>
          <div className="unified-identity-row">
            <span className="unified-cell-label">线路</span>
            <strong className="unified-tabular">
              {readiness.line_count} 条关联，{readiness.ready_line_count} 条就绪
            </strong>
          </div>
        </div>
        <div className="unified-readiness-badge" data-ready={readiness.status === "ready" ? "true" : "false"}
          role="status">
          {readiness.status === "ready" ? <CircleCheck size={16} /> : <AlertTriangle size={16} />}
          <strong>{readinessLabel(readiness.status)}</strong>
          {readiness.status !== "ready"
            && <small>{blocked.length} 项能力待处理，处理前该模型不对用户开放。</small>}
        </div>

        {blocked.length > 0 && <ul className="unified-blockers" role="list" aria-label="阻断项">
          {blocked.map((item) => <li key={item.capability} className="unified-blocker">
            <span className="unified-blocker-name">{capabilityLabels[item.capability]}</span>
            <span className="unified-blocker-reason">{reasonText(item.reason)}</span>
            <Link className="secondary unified-blocker-link"
              href={detailPath(model.id, "/pricing")}>
              {item.reason === "pricing_unconfigured" ? "去补价" : "去处理"}
            </Link>
          </li>)}
        </ul>}
      </section>

      <section className="unified-section">
        <div className="unified-section-heading">
          <h2>关联线路</h2>
          <p>线路成本存在不等于可调用；未放行或停用的线路照常列出，靠状态与原因表达。</p>
        </div>
        {lines.length === 0
          ? <p className="admin-empty">该模型暂无现役关联线路，未就绪。先在「供应线路」绑定供应商线路。</p>
          : <div className="unified-catalog" role="table" aria-label="关联线路摘要">
              <div className="unified-catalog-head" role="row">
                <span role="columnheader">线路</span>
                <span role="columnheader">供应商</span>
                <span role="columnheader">优先级</span>
                <span role="columnheader">启用与发布</span>
                <span role="columnheader">能力状态</span>
                <span role="columnheader" className="sr-only">操作</span>
              </div>
              {lines.map((line) => <LineRow key={line.mapping_id} line={line} modelId={model.id} />)}
            </div>}
        {!hasBlockedLine && lines.length > 0
          && <p className="unified-readiness-note" role="status"><CircleCheck size={15} />该模型每项能力均存在就绪线路。</p>}
        <p className="unified-readiness-note">
          <Network size={15} />
          线路的启停、倍率与移除在「供应线路」与供应商入口维护，此处只做查看与跳转。
        </p>
      </section>
    </div>}
  </AdminLoad>;
}

/** 单条线路：名称、供应商、优先级、启停发布，以及该线路每项能力的状态。 */
function LineRow({ line, modelId }: { line: ModelLine; modelId: string }) {
  const blocked = line.capabilities.some((item) => item.reason !== null);
  const target = `/admin/model-connections/${encodeURIComponent(line.connection_id)}/models?mapping_id=${encodeURIComponent(line.mapping_id)}`;
  return <div className="unified-catalog-row" role="row">
    <div className="unified-identity" role="cell">
      <Link href={target}>{line.name}</Link>
      <small>{line.upstream_model}</small>
    </div>
    <div role="cell" className="unified-multiplier">
      <span className="unified-cell-label">供应商</span>
      <strong>{line.connection_name}</strong>
    </div>
    <div role="cell" className="unified-multiplier">
      <span className="unified-cell-label">优先级</span>
      <strong className="unified-tabular">{line.priority}</strong>
    </div>
    <div role="cell" className="unified-status">
      <span className="unified-cell-label">启用与发布</span>
      <span className="unified-readiness" data-ready={blocked ? "false" : "true"}>
        {line.enabled ? "已启用" : "已停用"} · {line.connection_enabled ? "供应商启用" : "供应商停用"} · {line.published ? "已发布" : "未发布"}
      </span>
    </div>
    <div role="cell" className="unified-status">
      <span className="unified-cell-label">能力状态</span>
      {line.capabilities.length === 0
        ? <small>未声明能力</small>
        : <span className="unified-readiness" data-ready={blocked ? "false" : "true"}>
            {line.capabilities.map((item) => `${capabilityLabels[item.capability]}：${item.reason ? reasonText(item.reason) : "就绪"}`).join("；")}
          </span>}
    </div>
    <div role="cell" className="unified-actions">
      <Link className="secondary" href={target}>在供应商侧查看</Link>
      <Link className="secondary" href={detailPath(modelId, "/lines")}>供应线路</Link>
    </div>
  </div>;
}
