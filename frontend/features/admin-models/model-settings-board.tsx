"use client";

// 模型详情 · 设置区（task-96 / #175）。
//
// 只维护**模型属性**：名称与能力集合，真实写入 `PUT /site/admin/unified-models/{id}`
// 并携带读到的 `version`，保存成功后再按服务端回执更新草稿。
//
// 价格、销售倍率与独立成本由「价格与成本」单一入口维护，供应商、线路与内部成本
// 在供应商入口维护，此处不出现，避免同一字段多处写。
//
// `/new` 复用本组件创建模型；创建成功后跳到新模型概览，不使用 router.push 绕过
// 未保存守卫（创建是提交动作，走正常导航由 AdminChangesBoundary 处理）。

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Check, Loader2 } from "lucide-react";
import { ApiError, request } from "../../app/api";
import { getModel, updateModel, type CatalogModel } from "../../lib/unified-models";
import { AdminHeading, AdminLoad } from "../../app/admin/admin-ui";
import { useAdminChanges } from "../../app/admin/admin-changes";
import {
  MODEL_CAPABILITIES,
  capabilityHints,
  capabilityLabels,
  type ModelCapability,
} from "../models/unified-types";
import { detailPath } from "./detail-sections";
import "./admin-models.css";

type Draft = { name: string; capabilities: ModelCapability[] };

const blank: Draft = { name: "", capabilities: [] };

export function ModelSettingsBoard({ id }: { id: string }) {
  const isNew = id === "new";
  const router = useRouter();
  const [model, setModel] = useState<CatalogModel | null>(null);
  const [draft, setDraft] = useState<Draft>(blank);
  const [original, setOriginal] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true); setLoadError("");
    if (isNew) {
      setModel(null);
      setDraft(blank);
      setOriginal(JSON.stringify(blank));
      setLoading(false);
      return () => { alive = false; };
    }
    void getModel(id).then((data) => {
      if (!alive) return;
      setModel(data);
      setDraft({ name: data.name, capabilities: [...data.capabilities] });
      setOriginal(JSON.stringify({ name: data.name, capabilities: [...data.capabilities] }));
      setLoading(false);
    }).catch((caught: unknown) => {
      if (!alive) return;
      setLoadError(caught instanceof Error ? caught.message : "加载失败");
      setLoading(false);
    });
    return () => { alive = false; };
  }, [id, isNew, reloadKey]);

  const dirty = JSON.stringify(draft) !== original;
  useAdminChanges(dirty, busy);

  const invalid = useMemo(() => {
    if (!draft.name.trim()) return "请填写模型名称";
    if (!draft.capabilities.length) return "请至少选择一项能力";
    if (draft.capabilities.length !== new Set(draft.capabilities).size) return "能力列表不能重复";
    return "";
  }, [draft]);

  /** 勾选或取消能力，保持后端的能力顺序。 */
  function toggleCapability(capability: ModelCapability, checked: boolean) {
    setDraft((current) => ({
      name: current.name,
      capabilities: checked
        ? [...current.capabilities, capability].sort(
            (a, b) => MODEL_CAPABILITIES.indexOf(a) - MODEL_CAPABILITIES.indexOf(b))
        : current.capabilities.filter((item) => item !== capability),
    }));
  }

  async function save() {
    if (invalid) { setError(invalid); return; }
    setBusy(true); setError(""); setConflict(false);
    try {
      if (isNew) {
        const created = await request<CatalogModel>("/site/admin/unified-models", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: draft.name.trim(), capabilities: draft.capabilities }),
        });
        router.replace(detailPath(created.id, ""));
        return;
      }
      // 属性与价格是两个独立写入；本区只写属性，价格变更走价格与成本页。
      const updated = await updateModel(id, {
        name: draft.name.trim(),
        capabilities: draft.capabilities,
        version: model!.version,
      });
      setModel(updated);
      setDraft({ name: updated.name, capabilities: [...updated.capabilities] });
      setOriginal(JSON.stringify({ name: updated.name, capabilities: [...updated.capabilities] }));
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "保存失败，请重试");
      setConflict(caught instanceof ApiError && caught.status === 409);
    } finally { setBusy(false); }
  }

  return <>
    {/* `/new` 不在详情布局内，没有统一的标题来源，这里自带页面标题与返回入口；
        已存在的模型由详情框架提供标题与五分区导航，本区不再重复。 */}
    {isNew && <>
      <Link href="/admin/unified-models" className="admin-back"><ArrowLeft size={15} />标准模型</Link>
      <AdminHeading title="新增标准模型" />
    </>}
    <AdminLoad loading={loading} error={isNew ? "" : loadError} retry={() => setReloadKey((current) => current + 1)}>
    {(isNew || model) && <div className="unified-form">
      <section className="unified-section">
        <div className="unified-section-heading">
          <h2>模型属性</h2>
          <p>用户只会看到这里的名称与能力；供应商、上游标识与内部成本不在此维护。</p>
        </div>
        <label className="unified-field">模型名称
          <input required maxLength={120} value={draft.name} disabled={busy}
            placeholder="例如：通用对话模型" aria-label="模型名称"
            onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        </label>
      </section>

      <section className="unified-section">
        <div className="unified-section-heading">
          <h2>能力</h2>
          <p>同一模型可同时具备多项能力，用户按能力选择；能力是站点就绪判定的依据。</p>
        </div>
        <div className="unified-capability-picker">
          {MODEL_CAPABILITIES.map((capability) => <label className="unified-capability-option" key={capability}>
            <input type="checkbox" checked={draft.capabilities.includes(capability)} disabled={busy}
              aria-label={`选择${capabilityLabels[capability]}能力`}
              onChange={(event) => toggleCapability(capability, event.target.checked)} />
            <span>
              <strong>{capabilityLabels[capability]}</strong>
              <small>{capabilityHints[capability]}</small>
            </span>
          </label>)}
        </div>
      </section>

      <div className="unified-footer">
        <span>
          {invalid ? invalid
            : dirty ? "有未保存的修改"
            : isNew ? "填写名称与能力后创建" : "属性已保存，未改动时无需保存"}
        </span>
        <div className="unified-footer-actions">
          <Link className="secondary" href={isNew ? "/admin/unified-models" : detailPath(id, "")}>取消</Link>
          <button className="primary" type="button" disabled={busy || (!isNew && !dirty) || Boolean(invalid)}
            onClick={() => void save()}>
            {busy ? <Loader2 size={16} className="spin" /> : <Check size={16} />}
            {isNew ? "创建模型" : "保存属性"}
          </button>
        </div>
      </div>

      {error && <div className="admin-error" role="alert"><span>{error}</span>
        {conflict && <button className="secondary" onClick={() => setReloadKey((current) => current + 1)}>重新加载</button>}</div>}
    </div>}
  </AdminLoad>
  </>;
}
