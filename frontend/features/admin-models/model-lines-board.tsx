"use client";

// 模型详情 · 供应线路区（task-96）。
//
// 只读展示该标准模型的现役关联线路，并提供跳转：
// - 跳供应商侧对应线路：`/admin/model-connections/{connectionId}/models?mapping_id=...`，
//   供应商页负责高亮定位该行，本区不做启停、倍率或移除，避免第二套写入口；
// - 无关联线路时如实说明未就绪，并给出去供应商绑定的入口。

import Link from "next/link";
import { useEffect, useState } from "react";
import { AlertTriangle, CircleCheck } from "lucide-react";
import { getModel, type CatalogModel } from "../../lib/unified-models";
import { AdminLoad } from "../../app/admin/admin-ui";
import { useAdminChanges } from "../../app/admin/admin-changes";
import { capabilityLabels } from "../models/unified-types";
import {
  lineHasBlock,
  orderLines,
  reasonText,
  type ModelLine,
} from "./model-readiness";
import "./admin-models.css";

export function ModelLinesBoard({ id }: { id: string }) {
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

  const readyLines = lines.filter((line) => !lineHasBlock(line));

  return <AdminLoad loading={loading} error={error} retry={() => setReloadKey((current) => current + 1)}>
    {model && <div className="unified-form unified-lines">
      <section className="unified-section">
        <div className="unified-section-heading">
          <h2>供应线路</h2>
          <p>
            线路是绑定到本标准模型的上游模型。此处只查看与跳转；启停、成本倍率、移除与诊断
            在供应商入口维护，不在这里提供第二套写入口。
          </p>
        </div>

        {lines.length === 0
          ? <p className="admin-empty">
              该模型暂无现役关联线路，未就绪。请先到供应商入口接入上游并绑定到本模型。
            </p>
          : <div className="unified-catalog" role="table" aria-label="供应线路列表">
              <div className="unified-catalog-head" role="row">
                <span role="columnheader">线路</span>
                <span role="columnheader">供应商</span>
                <span role="columnheader">上游模型</span>
                <span role="columnheader">优先级</span>
                <span role="columnheader">启用与发布</span>
                <span role="columnheader">能力状态</span>
                <span role="columnheader" className="sr-only">操作</span>
              </div>
              {lines.map((line) => <LineRow key={line.mapping_id} line={line} />)}
            </div>}

        {lines.length > 0 && <div className="unified-lines-summary">
          <span>
            {lines.length} 条关联线路，{readyLines.length} 条全部能力就绪
            {readyLines.length < lines.length ? `，${lines.length - readyLines.length} 条存在阻断` : ""}。
          </span>
          <span className="unified-lines-note">
            {readyLines.length === lines.length
              ? <CircleCheck size={15} />
              : <AlertTriangle size={15} />}
            站点就绪取决于每项能力都有已发布、配置合格且售价有效的线路；线路启用不等于用户可用。
            成本倍率（继承、覆盖或零）随各线路维护，在供应商侧查看。
          </span>
        </div>}
      </section>
    </div>}
  </AdminLoad>;
}

/** 单条线路：标识、供应商、上游模型、优先级、启停发布与能力状态。 */
function LineRow({ line }: { line: ModelLine }) {
  const blocked = lineHasBlock(line);
  const target = `/admin/model-connections/${encodeURIComponent(line.connection_id)}/models?mapping_id=${encodeURIComponent(line.mapping_id)}`;
  return <div className="unified-catalog-row" role="row">
    <div className="unified-identity" role="cell">
      <Link href={target}>{line.name}</Link>
    </div>
    <div role="cell" className="unified-multiplier">
      <span className="unified-cell-label">供应商</span>
      <strong>{line.connection_name}</strong>
    </div>
    <div role="cell" className="unified-identity">
      <span className="unified-cell-label">上游模型</span>
      <small>{line.upstream_model}</small>
    </div>
    <div role="cell" className="unified-multiplier">
      <span className="unified-cell-label">优先级</span>
      <strong className="unified-tabular">{line.priority}</strong>
    </div>
    <div role="cell" className="unified-status">
      <span className="unified-cell-label">启用与发布</span>
      <span className="unified-readiness" data-ready={line.enabled && line.connection_enabled && line.published ? "true" : "false"}>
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
    </div>
  </div>;
}
