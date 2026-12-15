"use client";

// 标准模型编辑（#175）：能力、规格与基准价。
//
// 这里只维护“标准模型”本身：能力集合、各能力计价单位与基准价。
// 供应商成本倍率与优先级在「供应商」入口；销售倍率与毛利在「定价」入口。
// 对话按输入/缓存输入/输出三段分别定价；图片可按张数或规格；均可免费。

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Check, Loader2, Plus, Trash2 } from "lucide-react";
import { ApiError, request } from "../../../api";
import { AdminHeading, AdminLoad, json, useAdminResource } from "../../admin-ui";
import { useAdminChanges } from "../../admin-changes";
import {
  MODEL_CAPABILITIES,
  capabilityHints,
  capabilityLabels,
  capabilityUnits,
  chatSegments,
  defaultPriceUnit,
  modelReady,
  validMultiplier,
  type CatalogModel,
  type ChatPrices,
  type ImagePriceSpec,
  type ModelCapability,
  type ModelPrice,
  type ModelPrices,
  type PriceUnit,
} from "../../../../features/models/unified-types";
import "../unified-models.css";

type Draft = {
  name: string;
  capabilities: ModelCapability[];
  prices: ModelPrices;
  sales_multiplier: string;
};

const blank: Draft = { name: "", capabilities: [], prices: {}, sales_multiplier: "1" };

/** 从服务端模型构造草稿，保证对话三段齐全便于编辑。 */
function draftOf(model: CatalogModel): Draft {
  return {
    name: model.name,
    capabilities: [...model.capabilities],
    prices: structuredClone(model.prices ?? {}),
    sales_multiplier: model.sales_multiplier || "1",
  };
}

/** 补齐对话三段价格行，避免界面出现缺项。 */
function withChat(prices: ModelPrices, existed?: ChatPrices): ModelPrices {
  const chat: ChatPrices = { ...existed };
  for (const segment of chatSegments) {
    if (!chat[segment.key]) chat[segment.key] = { ...defaultPriceUnit("chat"), credits_per_unit: null };
  }
  return { ...prices, chat };
}

export function UnifiedModelEditor({ id }: { id: string }) {
  const isNew = id === "new";
  const router = useRouter();
  const resource = useAdminResource<CatalogModel>(
    isNew ? null : `/site/admin/unified-models/${encodeURIComponent(id)}`);
  const [draft, setDraft] = useState<Draft>(blank);
  const [original, setOriginal] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    if (!resource.data) return;
    const next = draftOf(resource.data);
    if (next.capabilities.includes("chat")) next.prices = withChat(next.prices, next.prices.chat);
    setDraft(next);
    setOriginal(JSON.stringify(next));
  }, [resource.data]);

  const dirty = isNew
    ? JSON.stringify(draft) !== JSON.stringify(blank)
    : JSON.stringify(draft) !== original;
  useAdminChanges(dirty, busy);

  /** 勾选或取消能力；勾选时补齐默认价格行，取消时保留已填内容以便恢复。 */
  function toggleCapability(capability: ModelCapability, checked: boolean) {
    setDraft((current) => {
      const capabilities = checked
        ? [...current.capabilities, capability].sort(
            (a, b) => MODEL_CAPABILITIES.indexOf(a) - MODEL_CAPABILITIES.indexOf(b))
        : current.capabilities.filter((item) => item !== capability);
      let prices = { ...current.prices };
      if (checked) {
        prices = capability === "chat" ? withChat(prices, prices.chat)
          : prices[capability] ? prices
            : { ...prices, [capability]: { ...defaultPriceUnit(capability), credits_per_unit: null } };
      }
      return { ...current, capabilities, prices };
    });
  }

  function patchNonChat(capability: Exclude<ModelCapability, "chat">, patch: Partial<ModelPrice>) {
    setDraft((current) => ({
      ...current,
      prices: { ...current.prices, [capability]: { ...current.prices[capability], ...patch } as ModelPrice },
    }));
  }

  function patchChat(segment: keyof ChatPrices, patch: Partial<ModelPrice>) {
    setDraft((current) => ({
      ...current,
      prices: { ...current.prices,
        chat: { ...current.prices.chat, [segment]: { ...current.prices.chat?.[segment], ...patch } as ModelPrice } },
    }));
  }

  const invalid = useMemo(() => {
    if (!draft.name.trim()) return "请填写模型名称";
    if (!draft.capabilities.length) return "请至少选择一项能力";
    if (!validMultiplier(draft.sales_multiplier)) return "销售倍率须为 0–1000，最多四位小数";
    for (const capability of draft.capabilities) {
      const items = capability === "chat"
        ? chatSegments.map((segment) => ({ label: segment.label, price: draft.prices.chat?.[segment.key] }))
        : [{ label: capabilityLabels[capability], price: draft.prices[capability] }];
      for (const item of items) {
        if (!item.price) continue;
        if (!Number.isInteger(item.price.unit_size) || item.price.unit_size < 1)
          return `${item.label}的单位数量须为正整数`;
        if (item.price.unit === "spec") {
          if (!item.price.specs?.length) return `${item.label}按规格计价时至少需要一个规格`;
          if (item.price.specs.some((spec) => !spec.key.trim() || spec.credits_per_unit === null))
            return `${item.label}的每个规格都需要标识与价格`;
        }
      }
    }
    return "";
  }, [draft]);

  async function save() {
    if (invalid) { setError(invalid); return; }
    setBusy(true); setError(""); setNotice(""); setConflict(false);
    /**
     * 按契约，PUT 只接受 name 与 capabilities；价格与倍率的变更
     * 必须走「定价」页的 price-apply（带版本与冲突确认）。
     */
    const body = { name: draft.name.trim(), capabilities: draft.capabilities };
    try {
      if (isNew) {
        const created = await request<CatalogModel>("/site/admin/unified-models",
          json({ ...body, prices: pickSelectedPrices(draft), sales_multiplier: draft.sales_multiplier }));
        router.replace(`/admin/unified-models/${created.id}`);
        return;
      }
      const updated = await request<CatalogModel>(
        `/site/admin/unified-models/${encodeURIComponent(id)}`,
        json({ ...body, version: resource.data!.version }, "PUT"));
      const next = draftOf(updated);
      if (next.capabilities.includes("chat")) next.prices = withChat(next.prices, next.prices.chat);
      setDraft(next);
      setOriginal(JSON.stringify(next));
      setNotice("标准模型已保存");
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "保存失败，请重试");
      setConflict(caught instanceof ApiError && caught.status === 409);
    } finally { setBusy(false); }
  }

  const ready = modelReady({ capabilities: draft.capabilities, prices: draft.prices });

  return <>
    <Link href="/admin/unified-models" className="admin-back"><ArrowLeft size={15} />标准模型</Link>
    <AdminHeading title={isNew ? "新增标准模型" : resource.data?.name ?? "标准模型"}>
      {!isNew && <>
        <Link className="secondary" href={`/admin/unified-models/${id}/pricing`}>前往定价</Link>
        <Link className="secondary" href={`/admin/unified-models/${id}/usage`}>用量与毛利</Link>
      </>}
    </AdminHeading>

    {notice && <p className="billing-notice" role="status"><Check size={16} />{notice}</p>}
    {error && <div className="admin-error" role="alert"><span>{error}</span>
      {conflict && <button className="secondary" onClick={() => void resource.reload()}>重新加载</button>}</div>}

    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      <form className="unified-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <section className="unified-section">
          <div className="unified-section-heading">
            <h2>基本信息</h2>
            <p>用户只会看到这里的名称，不会看到供应商或上游标识。</p>
          </div>
          <label className="unified-field">模型名称
            <input required maxLength={120} value={draft.name} disabled={busy}
              placeholder="例如：通用对话模型"
              onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
          </label>
        </section>

        <section className="unified-section">
          <div className="unified-section-heading">
            <h2>能力</h2>
            <p>同一模型可同时具备多项能力，用户按能力选择。</p>
          </div>
          <div className="unified-capability-picker">
            {MODEL_CAPABILITIES.map((capability) => <label className="unified-capability-option" key={capability}>
              <input type="checkbox" checked={draft.capabilities.includes(capability)} disabled={busy}
                onChange={(event) => toggleCapability(capability, event.target.checked)} />
              <span>
                <strong>{capabilityLabels[capability]}</strong>
                <small>{capabilityHints[capability]}</small>
              </span>
            </label>)}
          </div>
        </section>

        {draft.capabilities.length > 0 && <section className="unified-section">
          <div className="unified-section-heading">
            <h2>基准价</h2>
            <p>基准价是计费基础。用户售价在「定价」按销售倍率换算，默认 1 倍。</p>
          </div>
          <div className="unified-price-table">
            {draft.capabilities.includes("chat") && <section className="unified-chat-prices">
              <h3>对话</h3>
              <p>输入、缓存输入与输出分别计价；未配置的项不会产生费用。</p>
              {chatSegments.map((segment) => <PriceRow key={segment.key}
                capability="chat" label={segment.label}
                price={draft.prices.chat?.[segment.key]} busy={busy}
                units={capabilityUnits.chat}
                patch={(patch) => patchChat(segment.key, patch)} />)}
            </section>}
            {draft.capabilities.filter((capability) => capability !== "chat").map((capability) =>
              <PriceRow key={capability} capability={capability} label={capabilityLabels[capability]}
                price={draft.prices[capability]} busy={busy} units={capabilityUnits[capability]}
                hint={capabilityHints[capability]}
                patch={(patch) => patchNonChat(capability, patch)} />)}
          </div>
        </section>}

        <div className="unified-footer">
          <span>{dirty ? "有未保存的修改" : isNew ? "" : "已保存"}</span>
          <div className="unified-footer-actions">
            <Link className="secondary" href="/admin/unified-models">取消</Link>
            <button className="primary" type="submit" disabled={busy || (!isNew && !dirty)}>
              {busy ? <Loader2 size={16} className="spin" /> : <Check size={16} />}
              {isNew ? "创建模型" : "保存"}
            </button>
          </div>
        </div>
      </form>
    </AdminLoad>
  </>;
}

/** 只提交已选能力的价格，避免取消能力后旧价格仍被写入。 */
function pickSelectedPrices(draft: Draft): ModelPrices {
  const prices: ModelPrices = {};
  for (const capability of draft.capabilities) {
    if (capability === "chat") {
      if (draft.prices.chat) prices.chat = draft.prices.chat;
    } else if (draft.prices[capability]) {
      prices[capability] = draft.prices[capability];
    }
  }
  return prices;
}

/** 单个价格项编辑行：单位、单位数量、积分与免费开关，图片支持按规格定价。 */
function PriceRow({ capability, label, price, busy, units, hint, patch }: {
  capability: ModelCapability;
  label: string;
  price: ModelPrice | undefined;
  busy: boolean;
  units: readonly PriceUnit[];
  hint?: string;
  patch: (patch: Partial<ModelPrice>) => void;
}) {
  const current: ModelPrice = price ?? { ...defaultPriceUnit(capability), credits_per_unit: null };
  const free = current.credits_per_unit === "0";
  return <div className="unified-price-row">
    <div className="unified-price-name">
      <strong>{label}</strong>
      {hint && <small>{hint}</small>}
    </div>
    <label className="unified-field">计价单位
      <select value={current.unit} disabled={busy}
        onChange={(event) => patch({ unit: event.target.value as PriceUnit })}>
        {units.map((unit) => <option key={unit} value={unit}>{unitName(unit)}</option>)}
      </select>
    </label>
    {current.unit === "spec"
      ? <div className="unified-field">计费方式<span className="unified-price-free">按下方规格逐项定价</span></div>
      : <label className="unified-field">单位数量
          <input type="number" min={1} max={2147483647} step={1} value={current.unit_size} disabled={busy}
            onChange={(event) => patch({ unit_size: Number(event.target.value) })} />
        </label>}
    {current.unit === "spec"
      ? <div className="unified-field">—</div>
      : <label className="unified-field" data-invalid={current.credits_per_unit === null ? "true" : "false"}>
          基准积分
          <input inputMode="decimal" placeholder="待配置" value={current.credits_per_unit ?? ""} disabled={busy || free}
            onChange={(event) => patch({ credits_per_unit: event.target.value === "" ? null : event.target.value })} />
        </label>}
    {current.unit === "spec"
      ? <span />
      : <label className="unified-price-free">
          <input type="checkbox" checked={free} disabled={busy}
            onChange={(event) => patch({ credits_per_unit: event.target.checked ? "0" : null })} />
          免费
        </label>}
    {current.unit === "spec" && <SpecEditor specs={current.specs ?? []} busy={busy}
      change={(specs) => patch({ specs })} />}
  </div>;
}

/** 规格价编辑：图片按规格计费时逐个维护。 */
function SpecEditor({ specs, busy, change }: {
  specs: ImagePriceSpec[];
  busy: boolean;
  change: (specs: ImagePriceSpec[]) => void;
}) {
  return <div className="unified-specs">
    {specs.map((spec, index) => <div className="unified-spec-row" key={index}>
      <label className="unified-field">规格标识
        <input value={spec.key} disabled={busy} placeholder="如 1024x1024:standard"
          onChange={(event) => change(specs.map((item, i) => i === index ? { ...item, key: event.target.value } : item))} />
      </label>
      <label className="unified-field">基准积分
        <input inputMode="decimal" value={spec.credits_per_unit ?? ""} disabled={busy} placeholder="待配置"
          onChange={(event) => change(specs.map((item, i) => i === index
            ? { ...item, credits_per_unit: event.target.value === "" ? null : event.target.value } : item))} />
      </label>
      <button type="button" className="secondary unified-spec-remove" disabled={busy}
        aria-label={`移除规格 ${spec.key || index + 1}`}
        onClick={() => change(specs.filter((_, i) => i !== index))}><Trash2 size={15} />移除</button>
    </div>)}
    <button type="button" className="secondary unified-spec-add" disabled={busy}
      onClick={() => change([...specs, { key: "", label: "", unit_size: 1, credits_per_unit: null }])}>
      <Plus size={15} />添加规格
    </button>
  </div>;
}

/** 单位标识的中文名。 */
function unitName(unit: string) {
  if (unit === "tokens") return "Token";
  if (unit === "images") return "张（按成功张数）";
  if (unit === "calls") return "次（按调用）";
  if (unit === "spec") return "按规格";
  return unit;
}
