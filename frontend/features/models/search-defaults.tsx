"use client";

// 站点检索默认标准模型（#175 / #182 方案 A）。
//
// 管理员在这里明确选择或解除站点级的 Embedding 与 Rerank 默认标准模型：
// - 未选 Embedding：沿用现有入库方式，不产生新计费，旧索引空间不变；
// - 未选 Rerank：检索不重排；
// - 已选但该模型不可用时不跨标准模型替换，按不可用处理。
// 用户侧不感知此配置，也不暴露任何成本或供应商信息。

import { useEffect, useState } from "react";
import Link from "next/link";
import { Check, CircleAlert, Loader2, Save } from "lucide-react";
import {
  getSearchModelDefaults,
  isVersionConflict,
  listPublicModels,
  updateSearchModelDefaults,
  type SearchModelDefaults,
} from "../../lib/unified-models";
import { AdminHeading, AdminLoad } from "../admin/admin-ui";
import { useAdminChanges } from "../admin/admin-changes";
import {
  capabilityLabels,
  type CatalogModel,
  type ModelCapability,
  type PublicModel,
} from "./unified-types";
import "./unified-models.css";

/** 检索默认值的字段与能力对应关系。 */
const slots = [
  { key: "embedding_model_id", capability: "embedding" as ModelCapability, label: "向量化（Embedding）",
    hint: "新文档入库与重排候选的向量化来源；未选择时沿用环境已有方式入库，不产生新费用。", },
  { key: "rerank_model_id", capability: "rerank" as ModelCapability, label: "重排（Rerank）",
    hint: "知识库检索的重排来源；未选择时检索不重排，不产生新费用。", },
] as const;

type SlotKey = (typeof slots)[number]["key"];
type Defaults = { embedding_model_id: string | null; rerank_model_id: string | null; version: number };

export function SearchDefaultsBoard({ showHeading = true }: { showHeading?: boolean }) {
  const [defaults, setDefaults] = useState<Defaults | null>(null);
  const [models, setModels] = useState<PublicModel[]>([]);
  const [draft, setDraft] = useState<Record<SlotKey, string>>({ embedding_model_id: "", rerank_model_id: "" });
  const [original, setOriginal] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true); setLoadError("");
    void Promise.all([
      getSearchModelDefaults().then((data: SearchModelDefaults) => { if (alive) { setDefaults(data); setDraft({
        embedding_model_id: data.embedding_model_id ?? "", rerank_model_id: data.rerank_model_id ?? "",
      }); setOriginal(JSON.stringify({ embedding_model_id: data.embedding_model_id ?? "",
        rerank_model_id: data.rerank_model_id ?? "" })); } }),
      listPublicModels().then((list) => { if (alive) setModels(list.models ?? []); }),
    ]).catch((caught: unknown) => {
      if (alive) setLoadError(caught instanceof Error ? caught.message : "加载失败");
    }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [reloadKey]);

  const dirty = !!defaults && JSON.stringify(draft) !== original;
  useAdminChanges(dirty, busy);

  /** 保存：两字段必填，null 表示明确解除；未改动为空串表示该槽位解除。 */
  async function save() {
    if (!defaults) return;
    setBusy(true); setError(""); setNotice(""); setConflict(false);
    try {
      const updated = await updateSearchModelDefaults({
        embedding_model_id: draft.embedding_model_id || null,
        rerank_model_id: draft.rerank_model_id || null,
        version: defaults.version,
      });
      setDefaults(updated);
      setDraft({ embedding_model_id: updated.embedding_model_id ?? "", rerank_model_id: updated.rerank_model_id ?? "" });
      setOriginal(JSON.stringify({ embedding_model_id: updated.embedding_model_id ?? "",
        rerank_model_id: updated.rerank_model_id ?? "" }));
      setNotice("站点检索默认模型已保存");
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "保存失败，请重试");
      setConflict(isVersionConflict(caught));
    } finally { setBusy(false); }
  }

  const changed = (key: SlotKey) => (defaults ? (defaults[key] ?? "") !== draft[key] : false);

  return <>
    {showHeading ? <AdminHeading title="站点检索默认模型" /> : null}
    {showHeading ? <p className="unified-description">
      为全站知识库的向量化与重排指定明确的标准模型。只影响之后的新增入库与检索重排；
      旧索引保持原空间，不会迁移或重新计费。用户不感知此配置。
    </p> : null}

    {notice && <p className="billing-notice" role="status"><Check size={16} />{notice}</p>}
    {error && <div className="admin-error" role="alert"><span>{error}</span>
      {conflict && <button className="secondary" onClick={() => setReloadKey((current) => current + 1)}>重新加载</button>}</div>}

    <AdminLoad loading={loading} error={loadError} retry={() => setReloadKey((current) => current + 1)}>
      <div className="unified-form">
        {slots.map((slot) => <section className="unified-section" key={slot.key}>
          <div className="unified-section-heading">
            <h2>{slot.label}</h2>
            <p>{slot.hint}</p>
          </div>
          <div className="review-pair">
            <div role="radiogroup" aria-label={slot.label}>
              {[{id:"",name:slot.key === "rerank_model_id" ? "检索不重排" : "沿用环境入库",available:true},
                ...models.filter(model => model.capabilities.includes(slot.capability))].map(model =>
                <label className="admin-summary-link" key={model.id}>
                  <input type="radio" name={slot.key} disabled={busy} checked={draft[slot.key] === model.id}
                    onChange={() => setDraft(current => ({...current,[slot.key]:model.id}))} />
                  {model.name}{!model.available && "（当前不可用）"}
                </label>)}
              {!models.some(model => model.capabilities.includes(slot.capability) && model.available) &&
                <Link className="admin-back" href="/admin/model-connections">检查供应商线路</Link>}
            </div>
            <div className="unified-field">当前生效
              <span className="unified-price-free">
                {defaults?.[slot.key]
                  ? models.find((model) => model.id === defaults![slot.key])?.name ?? "已设置"
                  : "未设置"}
                {changed(slot.key) && <> → {draft[slot.key]
                  ? models.find((model) => model.id === draft[slot.key])?.name ?? "待保存"
                  : "解除"}</>}
              </span>
            </div>
          </div>
        </section>)}

        <div className="unified-footer">
          <span>{dirty ? "有未保存的修改；保存后立即对全站新入库与检索生效。" : "当前配置已保存"}</span>
          <div className="unified-footer-actions">
            <button className="primary" disabled={busy || !dirty} onClick={() => void save()}>
              {busy ? <Loader2 size={16} className="spin" /> : <Save size={16} />}保存默认模型
            </button>
          </div>
        </div>
      </div>
    </AdminLoad>
  </>;
}
