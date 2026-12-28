"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Check, Loader2, Save } from "lucide-react";
import {
  getSearchModelDefaults,
  isVersionConflict,
  listModels,
  updateSearchModelDefaults,
  type SearchModelDefaults,
} from "../../lib/unified-models";
import { AdminHeading, AdminLoad } from "../admin/admin-ui";
import { useAdminChanges } from "../admin/admin-changes";
import { reasonText } from "./catalog/model-readiness";
import "./unified-models.css";

const slots = [
  { key: "embedding_model_id", capability: "embedding", label: "向量化模型",
    hint: "未设置时无法新建向量索引。更换模型不会重建已有索引。" },
  { key: "rerank_model_id", capability: "rerank", label: "重排模型",
    hint: "未设置时，知识库检索结果不进行重排。" },
] as const;

type Capability = (typeof slots)[number]["capability"];
type Choice = { id: string; name: string; blocked: string };

// 站点检索不依赖用户公开列表；多能力模型只检查当前槽位。
async function loadChoices(capability: Capability, signal: AbortSignal) {
  const choices: Choice[] = [];
  while (!signal.aborted) {
    const page = await listModels({ capability, limit: 200, offset: choices.length }, signal);
    for (const model of page.items) {
      const state = model.readiness?.capabilities.find(item => item.capability === capability);
      choices.push({ id: model.id, name: model.name,
        blocked: state?.status === "ready" ? "" : state?.reason ? reasonText(state.reason) : "能力未就绪" });
    }
    if (!page.items.length || choices.length >= page.total) break;
  }
  return choices;
}

export function SearchDefaultsBoard({ showHeading = true }: { showHeading?: boolean }) {
  const [defaults, setDefaults] = useState<SearchModelDefaults | null>(null);
  const [models, setModels] = useState<Record<Capability, Choice[]>>({ embedding: [], rerank: [] });
  const [draft, setDraft] = useState<SearchModelDefaults | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true); setLoadError(""); setError(""); setNotice(""); setConflict(false);
    void Promise.all([
      getSearchModelDefaults(signal), loadChoices("embedding", signal), loadChoices("rerank", signal),
    ]).then(([data, embedding, rerank]) => {
      if (signal.aborted) return;
      setDefaults(data); setDraft(data); setModels({ embedding, rerank });
    }).catch((caught: unknown) => {
      if (!signal.aborted) setLoadError(caught instanceof Error ? caught.message : "加载失败");
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [reloadKey]);

  const dirty = !!defaults && !!draft && slots.some(({ key }) => defaults[key] !== draft[key]);
  useAdminChanges(dirty, busy);

  async function save() {
    if (!draft || busy || !dirty) return;
    setBusy(true); setError(""); setNotice(""); setConflict(false);
    try {
      const updated = await updateSearchModelDefaults(draft);
      setDefaults(updated); setDraft(updated);
      setNotice("站点检索默认模型已保存");
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "保存失败，请重试");
      setConflict(isVersionConflict(caught));
    } finally { setBusy(false); }
  }

  return <>
    {showHeading && <AdminHeading title="站点检索默认模型" />}
    {notice && <p className="billing-notice" role="status"><Check size={16} />{notice}</p>}
    {error && <div className="admin-error" role="alert"><span>{error}</span>
      {conflict && <button className="secondary" onClick={() => setReloadKey(current => current + 1)}>重新加载</button>}</div>}

    <AdminLoad loading={loading} error={loadError} retry={() => setReloadKey(current => current + 1)}>
      {draft && <div className="unified-form">
        {slots.map(({ key, capability, label, hint }) => {
          const choices = models[capability];
          const selected = choices.find(model => model.id === draft[key]);
          const problem = draft[key] && !selected ? "原模型已不在当前目录。" : selected?.blocked;
          return <section className="unified-section" key={key}>
            <label className="unified-field">{label}
              <select name={key} value={draft[key] ?? ""} disabled={busy} aria-describedby={`${key}-hint`}
                onChange={event => {
                  setNotice("");
                  setDraft({ ...draft, [key]: event.target.value || null });
                }}>
                <option value="">未设置</option>
                {draft[key] && !selected && <option value={draft[key]} disabled>原模型不可用</option>}
                {choices.map(model => <option key={model.id} value={model.id} disabled={!!model.blocked}>
                  {model.name}{model.blocked && `（${model.blocked}）`}
                </option>)}
              </select>
            </label>
            <div className="unified-field-hint" id={`${key}-hint`}>
              {problem || hint}
              {(problem || !choices.some(model => !model.blocked)) &&
                <Link className="admin-back" href="/admin/model-connections">检查供应商线路</Link>}
            </div>
          </section>;
        })}
        <div className="unified-footer">
          <span>{dirty ? "有未保存的修改" : "当前配置已保存"}</span>
          <div className="unified-footer-actions">
            <button className="primary" disabled={busy || !dirty} onClick={() => void save()}>
              {busy ? <Loader2 size={16} className="spin" /> : <Save size={16} />}保存默认模型
            </button>
          </div>
        </div>
      </div>}
    </AdminLoad>
  </>;
}
