"use client";

// 模型详情 · 设置区（task-96 / #175）。
//
// 维护名称、能力和模型参数；参数与价格使用独立保存入口。
//
// 价格、销售倍率与独立成本由「价格与成本」单一入口维护，供应商、线路与内部成本
// 在供应商入口维护，此处不出现，避免同一字段多处写。
//
// `/new` 复用本组件创建模型；创建成功后跳到新模型概览，不使用 router.push 绕过
// 未保存守卫（创建是提交动作，走正常导航由 AdminChangesBoundary 处理）。

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Check, Loader2 } from "lucide-react";
import { ApiError } from "../../../lib/http/api";
import { createModel, getModel, updateModel, type CatalogModel } from "../../../lib/unified-models";
import { AdminHeading, AdminLoad } from "../../admin/admin-ui";
import { useAdminChanges } from "../../admin/admin-changes";
import {
  MODEL_CAPABILITIES,
  capabilityHints,
  capabilityLabels,
  type ModelCapability,
} from "../unified-types";
import { detailPath } from "./detail-sections";
import {
  booleanParameterKeys, booleanParameters, modalityParameterKeys, modalityParameters, modelKeyError,
  numericParameterKeys, numericParameters, parameterDraft, parameterPayload, type ParameterDraft,
} from "./model-parameters";
import { PublicModelDialog } from "./public-model-dialog";
import { supplierReturnPath } from "./public-model-catalog";
import "./admin-models.css";
import { emptyThinking, emptyImageConfig, type ThinkingConfig, type ImageConfig } from "../model-types";
import { ThinkingConfigFields, thinkingConfigError } from "../thinking-config-fields";
import { SupplierImageConfig } from "../providers/supplier-image-config";
import { imageConfigError } from "../providers/supplier-mapping";
import "../providers/supplier-admin.css";
import "../../billing/billing.css";

const defaultVideo = { seconds: [4, 8, 12], sizes: ["1280x720", "720x1280"], first_frame: true };
type Draft = { video?: typeof defaultVideo; name: string; modelKey: string; capabilities: ModelCapability[]; parameters: ParameterDraft;
  thinking?: ThinkingConfig | null; image?: ImageConfig | null };

const blank: Draft = { name: "", modelKey: "", capabilities: [], parameters: parameterDraft() };

function fromModel(model: CatalogModel): Draft {
  return { name: model.name, modelKey: model.model_key, capabilities: [...model.capabilities],
    video: model.technical_parameters.video_config ?? undefined,
    thinking: model.technical_parameters.thinking, image: model.technical_parameters.image_config,
    parameters: parameterDraft(model.technical_parameters) };
}

export function ModelSettingsBoard({ id }: { id: string }) {
  const isNew = id === "new";
  const router = useRouter();
  const params = useSearchParams();
  const returnTo = supplierReturnPath(params.get("return_to"));
  const initialKey = (params.get("catalog_query") ?? "").trim();
  const [model, setModel] = useState<CatalogModel | null>(null);
  const [draft, setDraft] = useState<Draft>(blank);
  const [original, setOriginal] = useState<Draft>(blank);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [openPublic, setOpenPublic] = useState(false);
  const [receipt, setReceipt] = useState("");

  function showModel(data: CatalogModel) {
    setModel(data);
    const clean = fromModel(data);
    setDraft(clean);
    setOriginal(clean);
  }

  useEffect(() => {
    let alive = true;
    setLoading(true); setLoadError("");
    if (isNew) {
      setModel(null);
      const clean = { ...blank, modelKey: modelKeyError(initialKey) ? "" : initialKey };
      setDraft(clean);
      setOriginal(clean);
      setLoading(false);
      return () => { alive = false; };
    }
    void getModel(id).then((data) => {
      if (!alive) return;
      showModel(data);
      setLoading(false);
    }).catch((caught: unknown) => {
      if (!alive) return;
      setLoadError(caught instanceof Error ? caught.message : "加载失败");
      setLoading(false);
    });
    return () => { alive = false; };
  }, [id, isNew, initialKey, reloadKey]);

  const dirty = JSON.stringify(draft) !== JSON.stringify(original);
  const video = draft.video ?? defaultVideo;
  const generation = draft.capabilities.includes("video_generation");
  const chat = draft.capabilities.includes("chat");
  const generate = draft.capabilities.includes("image_generation");
  const edit = draft.capabilities.includes("image_edit");
  useAdminChanges(dirty, busy);

  const invalid = useMemo(() => {
    if (!draft.name.trim()) return "请填写模型名称";
    if (chat && draft.thinking && thinkingConfigError(draft.thinking, true)) return thinkingConfigError(draft.thinking, true);
    if ((generate || edit) && draft.image) {
      if ((generate && !draft.image.generate) || (edit && !draft.image.edit)) return "请为已选图片能力启用对应操作";
      if (imageConfigError(draft.image)) return imageConfigError(draft.image);
    }
    if (isNew && modelKeyError(draft.modelKey.trim())) return modelKeyError(draft.modelKey.trim());
    return parameterPayload(draft.parameters, original.parameters).error ?? "";
  }, [draft, original, isNew]);

  /** 勾选或取消能力，保持后端的能力顺序。 */
  function toggleCapability(capability: ModelCapability, checked: boolean) {
    setDraft((current) => ({
      ...current,
      capabilities: checked
        ? [...current.capabilities, capability].sort(
            (a, b) => MODEL_CAPABILITIES.indexOf(a) - MODEL_CAPABILITIES.indexOf(b))
        : current.capabilities.filter((item) => item !== capability),
    }));
  }

  async function save() {
    if (invalid) { setError(invalid); return; }
    setBusy(true); setError(""); setConflict(false); setReceipt("");
    try {
      const { values } = parameterPayload(draft.parameters, original.parameters);
      const settings = { ...values,
        ...(draft.thinking !== original.thinking || (!chat && original.thinking) ? { thinking: chat ? draft.thinking : null } : {}),
        ...(generation ? { video_config: video } : original.video ? { video_config: null } : {}),
        ...(draft.image !== original.image || (!(generate || edit) && original.image) ? { image_config: generate || edit ? draft.image : null } : {}) };
      const body = { name: draft.name.trim(), capabilities: draft.capabilities,
        ...(Object.keys(settings).length ? { technical_parameters: settings } : {}) };
      if (isNew) {
        const created = await createModel({ ...body, model_key: draft.modelKey.trim() });
        router.replace(supplierReturnPath(returnTo, created.id) ?? detailPath(created.id, ""));
        return;
      }
      // 属性与价格是两个独立写入；本区只写属性，价格变更走价格与成本页。
      const updated = await updateModel(id, {
        ...body,
        version: model!.version,
      });
      showModel({ ...updated, sources: updated.sources ?? model?.sources });
      setReceipt("已保存模型设置");
    } catch (caught: unknown) {
      const duplicate = isNew && caught instanceof ApiError && caught.status === 409;
      setError(duplicate ? "模型 ID 已存在，请返回标准模型列表沿用已添加的模型，或填写不同的 ID。"
        : caught instanceof Error ? caught.message : "保存失败，请重试");
      setConflict(!isNew && caught instanceof ApiError && caught.status === 409);
    } finally { setBusy(false); }
  }

  return <>
    {/* `/new` 不在详情布局内，没有统一的标题来源，这里自带页面标题与返回入口；
        已存在的模型由详情框架提供标题与五分区导航，本区不再重复。 */}
    {isNew && <>
      <Link href={returnTo ?? "/admin/unified-models"} className="admin-back"><ArrowLeft size={15} />{returnTo ? "返回供应商线路" : "标准模型"}</Link>
      <AdminHeading title="手动添加标准模型" />
    </>}
    <AdminLoad loading={loading} error={isNew ? "" : loadError} retry={() => setReloadKey((current) => current + 1)}>
    {(isNew || model) && <form className="unified-form" onSubmit={(event) => {
      event.preventDefault(); if (!busy && (isNew || dirty)) void save();
    }}>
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
        <label className="unified-field">模型 ID
          <input required maxLength={200} value={draft.modelKey} disabled={busy} readOnly={!isNew}
            autoCapitalize="none" spellCheck={false} placeholder="例如：org/model-name"
            aria-describedby="model-key-hint" onChange={(event) => setDraft({ ...draft, modelKey: event.target.value })} />
          <small id="model-key-hint">唯一标识，创建后不可更改。{isNew && "以小写字母或数字开头，可用 . _ : / -。"}</small>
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

      {generation && <section className="unified-section">
        <div className="unified-section-heading"><h2>视频生成规格</h2><p>工作台只显示所选规格中有已发布线路支持的组合。</p></div>
        <fieldset disabled={busy} className="provider-form-fields">
          <legend>时长</legend>
          {defaultVideo.seconds.map(n => <label key={n}><input type="checkbox" checked={video.seconds.includes(n)}
            disabled={video.seconds.length === 1 && video.seconds.includes(n)} onChange={e => setDraft({ ...draft, video: { ...video,
              seconds: e.target.checked ? [...video.seconds, n] : video.seconds.filter(v => v !== n) } })}/>{n} 秒</label>)}
        </fieldset>
        <fieldset disabled={busy} className="provider-form-fields">
          <legend>画面尺寸</legend>
          {[...defaultVideo.sizes, "1792x1024", "1024x1792", "768p:16:9"].map(s => <label key={s}><input type="checkbox" checked={video.sizes.includes(s)}
            disabled={video.sizes.length === 1 && video.sizes.includes(s)} onChange={e => setDraft({ ...draft, video: { ...video,
              sizes: e.target.checked ? [...video.sizes, s] : video.sizes.filter(v => v !== s) } })}/>{s === "768p:16:9" ? "横屏 768p（16:9）" : s.replace("x", " × ")}</label>)}
          <label><input type="checkbox" checked={video.first_frame} onChange={e => setDraft({ ...draft,
            video: { ...video, first_frame: e.target.checked } })}/>支持首帧图片</label>
        </fieldset>
      </section>}

      {chat && <section className="unified-section">
        <div className="unified-section-heading"><h2>思考设置</h2><p>自动继承的线路使用这里的可选档位和默认值。</p></div>
        <fieldset disabled={busy} className="provider-form-fields">
          <ThinkingConfigFields value={draft.thinking ?? emptyThinking} allowProviderDefault
            verified={(model?.canonical_model_id || draft.modelKey) === "openai/gpt-6.3-astra" ? {
              ...emptyThinking, adapter: "openai", kind: "effort", options: ["low", "medium", "high", "xhigh", "max"]
                .map((id, i) => ({ id, value: id, label: ["低", "中", "高", "超高", "最高"][i] })) } : undefined}
            suggestedAdapter={/gemini/i.test(draft.modelKey) ? "gemini" : /claude/i.test(draft.modelKey) ? "anthropic"
              : /deepseek/i.test(draft.modelKey) ? "deepseek" : "openai"}
            onChange={(thinking) => setDraft({ ...draft, thinking: thinking.kind === "unconfigured" ? null : thinking,
              parameters: { ...draft.parameters, supports_reasoning: thinking.kind === "unsupported" ? "false"
                : thinking.kind === "unconfigured" ? "" : "true" } })} />
        </fieldset>
      </section>}
      {(generate || edit) && <section className="unified-section">
        <div className="unified-section-heading"><h2>图片规格与质量</h2><p>新线路默认继承，已有手动线路仅使用双方支持的规格。</p></div>
        <SupplierImageConfig value={draft.image ?? emptyImageConfig} disabled={busy} isNew={isNew && draft.image !== null}
          generate={generate} edit={edit} identifiers={[model?.canonical_model_id || draft.modelKey]}
          change={(image) => setDraft((current) => ({ ...current, image }))} />
        {draft.image && <button type="button" className="secondary" disabled={busy}
          onClick={() => setDraft({ ...draft, image: null })}>清除标准规格</button>}
      </section>}
      <section className="unified-section" aria-labelledby="model-parameters-heading">
        <div className="unified-section-heading model-parameter-heading">
          <h2 id="model-parameters-heading">模型参数</h2>
          {model?.sources?.some((source) => source.source === "models.dev") && <button type="button" className="secondary"
            data-public-parameters-trigger disabled={dirty || busy} onClick={() => setOpenPublic(true)}>从公开目录更新参数</button>}
        </div>
        {model?.sources?.length ? <p className="model-parameter-source">公开来源：{model.sources.map((source) => source.source_key).join("、")}</p> : null}
        <div className="model-parameter-fields">
          {numericParameterKeys.map((key) => <label className="unified-field" key={key}>{numericParameters[key]}
            <input type="text" inputMode="numeric" value={draft.parameters[key]} placeholder="未知" disabled={busy}
              onChange={(event) => setDraft({ ...draft, parameters: { ...draft.parameters, [key]: event.target.value } })} />
          </label>)}
          {modalityParameterKeys.map((key) => <label className="unified-field" key={key}>{modalityParameters[key]}
            <input value={draft.parameters[key]} placeholder={key === "input_modalities" ? "例如 text, image, pdf, audio" : "例如 text"}
              aria-describedby={key === "input_modalities" ? "model-modalities-hint model-input-hint" : "model-modalities-hint"} disabled={busy}
              onChange={(event) => setDraft({ ...draft, parameters: { ...draft.parameters, [key]: event.target.value } })} />
          </label>)}
          {booleanParameterKeys.map((key) => <label className="unified-field" key={key}>{booleanParameters[key]}
            <select value={draft.parameters[key]} disabled={busy || (key === "supports_reasoning" && chat && !!draft.thinking)}
              onChange={(event) => setDraft({ ...draft, parameters: { ...draft.parameters, [key]: event.target.value } })}>
              <option value="">未知</option><option value="true">支持</option><option value="false">不支持</option>
            </select>
          </label>)}
        </div>
        <small id="model-modalities-hint" className="model-parameter-source">模态用逗号分隔；留空表示未知，填「无」表示没有。</small>
        <p id="model-input-hint" className="model-parameter-source">
          线路默认继承输入声明，但实际可用输入还受线路协议及限制影响。image 表示图片理解，不会启用图片生成或编辑；禁用对话附件会阻止发送附件。
        </p>
      </section>

      <div className="unified-footer">
        <span role="status">
          {invalid ? invalid
            : dirty ? "有未保存的修改"
            : receipt || (isNew ? "填写名称与模型 ID 后即可添加" : "没有未保存的修改")}
        </span>
        <div className="unified-footer-actions">
          <Link className="secondary" href={isNew ? returnTo ?? "/admin/unified-models" : detailPath(id, "")}>取消</Link>
          <button className="primary" type="submit" disabled={busy || (!isNew && !dirty) || Boolean(invalid)}>
            {busy ? <Loader2 size={16} className="spin" /> : <Check size={16} />}
            {isNew ? "添加模型" : "保存设置"}
          </button>
        </div>
      </div>

      {error && <div className="admin-error" role="alert"><span>{error}</span>
        {conflict && <button className="secondary" type="button" onClick={() => {
          setError(""); setConflict(false); setReloadKey((current) => current + 1);
        }}>放弃草稿并重新加载</button>}</div>}
    </form>}
  </AdminLoad>
  {model && openPublic && <PublicModelDialog mode="parameters" model={model} restoreFocusSelector="[data-public-parameters-trigger]"
    onClose={() => setOpenPublic(false)} onSuccess={(updated, message) => {
      showModel({ ...updated, sources: updated.sources ?? model.sources });
      setReceipt(message); setOpenPublic(false);
    }} />}
  </>;
}
