"use client";

// 标准模型价格与成本（#175）：单一标准模型编辑器 + 服务端预览。
//
// 这一页承担两层职责：
// 1. 配置各能力基准价（对话输入/输出/缓存、图片张数/规格、Embedding、Rerank，可免费）
//    与销售倍率，用户售价 = 基准价 × 销售倍率；
// 2. 在同一页面对照每条关联线路的内部成本、换算到售价单位的成本与预计毛利，
//    并独立维护标准模型的独立基础成本。
// 内部成本最终来自供应商线路；此处的成本与毛利是按当前配置的试算，
// 不代表历史毛利，不可比较时不报零、不虚构毛利。
//
// 保存前必须预览：逐项旧价 → 新价、受影响映射、旧售价冲突；确认后回传
// preview_token 写入。独立成本是与售价分开的写入，分步回执，不伪装成一次原子成功。

import { useEffect, useMemo, useState } from "react";
import { Calculator, Check, CircleAlert, Loader2, Plus, Save, Trash2 } from "lucide-react";
import {
  applyModelPrices,
  getModel,
  isVersionConflict,
  previewModelPrices,
  updateModel,
  type CatalogModel,
  type ContextPriceTier,
  type ModelPrice,
  type ModelPriceApply,
  type ModelPrices,
  type PricePreview,
  type PriceUnit,
} from "../../../lib/unified-models";
import { ComparisonView } from "./pricing-comparison";
import { ChatCostCalculator } from "./chat-cost-calculator";
import { calculableSegment, calculatedUnitError } from "./cost-calculator-mapping";
import {
  canUpdatePublicPrices, describePrice, editablePrice, inactiveBasePrices, maxContextTiers, normalizePriceDraft,
  priceUnitPatch, pricingPayload, switchImageMode, validContextThreshold, validCredits, validUnitSize,
  type ImagePriceDrafts, type ImagePriceMode, type PricingSide,
} from "./pricing-draft";
import { PublicModelDialog } from "../../models/catalog/public-model-dialog";
import { AdminLoad } from "../../admin/admin-ui";
import { useAdminChanges } from "../../admin/admin-changes";
import {
  capabilityHints,
  audioLabels, audioMeters, audioUnit,
  capabilityLabels,
  capabilityUnits,
  chatPriceParent,
  chatSegmentLabel,
  chatSegments,
  compactDecimal,
  contextTierLabel,
  isImageCapability,
  modelReady,
  pricesOfCapability,
  salePrice,
  multiplyDecimal,
  unitLabel,
  validMultiplier,
  type ChatPrices,
  type ChatSegmentKey,
  type ImageCapability,
  type ModelCapability,
} from "../../models/unified-types";
import "../../models/unified-models.css";
// 复用既有按成本计算弹窗与触发按钮样式，不另发明一套。
import "../billing.css";

type Draft = {
  prices: ModelPrices;
  sales_multiplier: string;
  imageModes: ImagePriceDrafts;
};

type CostDraft = Pick<Draft, "prices" | "imageModes">;

const saleDraftFrom = (model: CatalogModel): Draft => ({
  prices: normalizePriceDraft(model.prices ?? {}), sales_multiplier: model.sales_multiplier || "1", imageModes: {},
});
const costDraftFrom = (model: CatalogModel): CostDraft => ({ prices: normalizePriceDraft(model.cost_prices ?? {}), imageModes: {} });
const saleSnapshot = ({ prices, sales_multiplier }: Draft) => JSON.stringify({ prices, sales_multiplier });

export function UnifiedPricingBoard({ id }: { id: string }) {
  const [model, setModel] = useState<CatalogModel | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [costDraft, setCostDraft] = useState<CostDraft | null>(null);
  const [original, setOriginal] = useState("");
  const [costOriginal, setCostOriginal] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [preview, setPreview] = useState<PricePreview | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [costError, setCostError] = useState("");
  const [costConflict, setCostConflict] = useState(false);
  const [notice, setNotice] = useState("");
  const [costNotice, setCostNotice] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [conflict, setConflict] = useState(false);
  /** 本次预览所对应的草稿快照；草稿再变动即作废。 */
  const [previewedDraft, setPreviewedDraft] = useState("");
  /** 正在按成本计算的对话计价段；只回填草稿，不直接保存。 */
  const [calculating, setCalculating] = useState<ChatSegmentKey | null>(null);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true); setLoadError("");
    void getModel(id).then((data) => {
      if (!alive) return;
      const next = saleDraftFrom(data);
      const cost = costDraftFrom(data);
      setModel(data);
      setDraft(next);
      setCostDraft(cost);
      setOriginal(saleSnapshot(next));
      setCostOriginal(JSON.stringify(cost.prices));
      setPreview(null); setConfirmed(false); setConflict(false);
      setCostNotice(""); setCostError(""); setCostConflict(false);
      setLoading(false);
    }).catch((caught: unknown) => {
      if (!alive) return;
      setLoadError(caught instanceof Error ? caught.message : "加载失败");
      setLoading(false);
    });
    return () => { alive = false; };
  }, [id, reloadKey]);

  const dirty = draft !== null && saleSnapshot(draft) !== original;
  const costDirty = costDraft !== null && JSON.stringify(costDraft.prices) !== costOriginal;
  const valid = validMultiplier(draft?.sales_multiplier ?? "");
  useAdminChanges(dirty || costDirty, Boolean(busy));

  const model2 = model;
  const rows = useMemo(() => {
    if (!model2 || !draft) return [];
    return model2.capabilities.flatMap((capability) =>
      pricesOfCapability(draft.prices, capability).map((item) => ({
        capability,
        key: item.key,
        label: item.label,
        price: item.price,
        inheritedFrom: item.inheritedFrom,
        sale: salePrice(item.price, draft.sales_multiplier),
      })));
  }, [model2, draft]);

  function changePrices(side: PricingSide, change: (current: CostDraft) => CostDraft) {
    if (side === "sale") setDraft((current) => current && ({ ...current, ...change(current) }));
    else {
      setCostDraft((current) => current && change(current));
      setCostError(""); setCostNotice(""); setCostConflict(false);
    }
    setError(""); setConflict(false);
    invalidatePreview();
  }

  function patchNonChat(side: PricingSide, capability: Exclude<ModelCapability, "chat">, patch: Partial<ModelPrice>) {
    changePrices(side, (current) => ({ ...current, prices: { ...current.prices,
      [capability]: { ...editablePrice(capability, current.prices[capability]), ...patch },
    } }));
  }

  function patchChat(side: PricingSide, segment: keyof ChatPrices, patch: Partial<ModelPrice>) {
    changePrices(side, (current) => ({ ...current, prices: { ...current.prices, chat: { ...current.prices.chat,
      [segment]: { ...editablePrice("chat", current.prices.chat?.[segment]), ...patch },
    } } }));
  }

  function switchImage(side: PricingSide, capability: ImageCapability, mode: ImagePriceMode) {
    changePrices(side, (current) => {
      const result = switchImageMode(current.prices, current.imageModes, capability, mode);
      return { prices: result.prices, imageModes: result.drafts };
    });
  }

  function inheritImageCost(capability: ImageCapability) {
    changePrices("cost", (current) => {
      const prices = { ...current.prices };
      const imageModes = { ...current.imageModes };
      delete prices[capability];
      delete imageModes[capability];
      return { prices, imageModes };
    });
  }

  /** 任何草稿变动都让旧预览失效：确认框、令牌与结果一起清空。 */
  function invalidatePreview() {
    setPreview(null);
    setConfirmed(false);
    setPreviewedDraft("");
  }

  /**
   * 按成本计算的结果只回填对应对话段的草稿，不直接保存。
   *
   * 换算可能同时调整计价用量，两者一起写入同一段；随后必须重新预览并确认才会写入服务端。
   *
   * Args:
   *   segment: 目标对话计价段。
   *   value: 换算得到的单位量与基准积分。
   */
  function applyCalculated(segment: ChatSegmentKey, value: { unit_size: number; credits_per_unit: string }) {
    const unitError = calculatedUnitError(draft?.prices.chat?.[segment] ?? undefined, value.unit_size);
    if (unitError) { setError(unitError); return; }
    patchChat("sale", segment, { unit_size: value.unit_size, credits_per_unit: value.credits_per_unit });
    setCalculating(null);
  }

  /** 保存前预览：提交拟变更，得到旧售价差异、受影响映射、冲突与售价成本试算。 */
  async function runPreview() {
    if (!model || !draft) return;
    // 预览失败时不能沿用上一次结果，先清空再请求。
    invalidatePreview();
    const prepared = pricingPayload(draft.prices, "sale");
    if (!prepared.prices) { setError(prepared.error); return; }
    setBusy("preview"); setError(""); setNotice(""); setConflict(false);
    try {
      const body: ModelPriceApply = {
        version: model.version, prices: prepared.prices,
        sales_multiplier: draft.sales_multiplier, confirm_price_conflicts: false,
      };
      const result = await previewModelPrices(model.id, body);
      setPreview(result);
      setConfirmed(false);
      // 记录本次预览对应的草稿快照，供应用前比对；不改变已保存基线。
      setPreviewedDraft(saleSnapshot(draft));
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "无法生成预览，请重试");
      setConflict(isVersionConflict(caught));
    } finally { setBusy(""); }
  }

  async function apply() {
    if (!model || !draft || !preview) return;
    // 确认应用的内容必须与已预览的内容完全一致；不一致说明预览已过期。
    if (saleSnapshot(draft) !== previewedDraft) {
      setError("草稿在预览后又发生了变化，请重新预览再应用。");
      invalidatePreview();
      return;
    }
    const prepared = pricingPayload(draft.prices, "sale");
    if (!prepared.prices) { setError(prepared.error); return; }
    setBusy("apply"); setError(""); setNotice(""); setConflict(false);
    try {
      await applyModelPrices(model.id, {
        version: model.version, prices: prepared.prices,
        sales_multiplier: draft.sales_multiplier, confirm_price_conflicts: confirmed,
        // 预览后应用一律回传本次预览令牌；后端对任何字符串令牌（含空串）都会校验，
        // 令牌不透明，草稿或版本变化后以 409 拒绝。
        preview_token: preview.preview_token,
      });
      // 成功提示以服务端回读为准：重新 GET 详情同步版本与试算，再显示已保存。
      await refreshAfterSave("prices");
      setNotice("价格已保存，用户售价按新配置生效；历史请求仍按下单时冻结的售价结算。");
      setPreview(null);
    } catch (caught: unknown) {
      // 409（令牌失效或版本冲突）后旧预览作废，保留两份草稿让用户重新预览再应用，
      // 不把失败显示为成功。
      setError(caught instanceof Error ? caught.message : "保存失败，请重试");
      setConflict(isVersionConflict(caught));
      invalidatePreview();
    } finally { setBusy(""); }
  }

  /**
   * 保存成功后重新读取服务端事实，只重建本次保存的一侧，保留另一侧未提交的草稿。
   *
   * 售价与独立成本是两次独立写入，互不改对方基线：保存售价不会动服务端成本，
   * 反之亦然。因此重读后只把已保存侧的草稿与基线对齐服务端，另一侧的草稿与
   * 其基线（dirty 判定）原样保留，不会因刷新丢失未提交修改。
   *
   * Args:
   *   side: 本次保存的一侧（"prices" 或 "cost"）。
   */
  async function refreshAfterSave(side: "prices" | "cost") {
    if (!model) return;
    adoptSavedModel(await getModel(model.id), side);
  }

  function adoptSavedModel(data: CatalogModel, side: "prices" | "cost") {
    setModel(data);
    if (side === "prices") {
      const priceDraft = saleDraftFrom(data);
      setDraft(priceDraft);
      setOriginal(saleSnapshot(priceDraft));
    } else {
      const cost = costDraftFrom(data);
      setCostDraft(cost);
      setCostOriginal(JSON.stringify(cost.prices));
    }
  }

  /** 独立基础成本：与售价分开的写入，成功后带最新版本重读，不伪装成与售价一同成功。 */
  async function saveCost() {
    if (!model || !costDraft) return;
    const prepared = pricingPayload(costDraft.prices, "cost");
    if (!prepared.prices) { setCostError(prepared.error); return; }
    setBusy("cost"); setCostError(""); setCostNotice(""); setCostConflict(false);
    invalidatePreview();
    try {
      await updateModel(model.id, {
        version: model.version, cost_prices: prepared.prices,
      });
      // 成功提示以服务端回读为准；只重建成本侧，保留售价侧未提交的草稿。
      await refreshAfterSave("cost");
      setCostNotice("独立基础成本已保存；供应商与线路的覆盖/继承倍率不受影响，历史结算不变。");
      setCostError("");
    } catch (caught: unknown) {
      setCostError(caught instanceof Error ? caught.message : "成本保存失败，请重试");
      setCostConflict(isVersionConflict(caught));
    } finally { setBusy(""); }
  }

  function renderCapability(side: PricingSide, prices: ModelPrices, capability: Exclude<ModelCapability, "chat">) {
    if (audioLabels[capability]) {
      const specs = prices[capability]?.specs ?? [];
      const options = Object.keys(audioMeters).filter(key => {
        if (key.endsWith(":songs")) return capability === "music_generation";
        if (key === "created:voices") return capability === "voice_design" || capability === "voice_cloning";
        if (key === "tracks:ms") return capability === "audio_separation";
        if (key === "output:ms") return capability !== "audio_separation";
        return true;
      });
      const update = (next: typeof specs) => patchNonChat(side, capability, {
        unit: "spec", unit_size: 1, credits_per_unit: null, enabled: true, specs: next });
      return <section className="unified-chat-prices" key={capability}>
        <h3>{capabilityLabels[capability]}</h3>
        {specs.map((spec, index) => <div className="unified-price-row" key={spec.key}>
          <strong>{audioMeters[spec.key]}</strong>
          <label className="unified-field">单位数量（{unitLabel(audioUnit(spec.key), 1).slice(1)}）
            <input type="number" min={1} disabled={!!busy} value={spec.unit_size || ""}
              onChange={event => update(specs.map(item => item === spec ? { ...item, unit_size: Number(event.target.value) } : item))} />
          </label>
          <span>{unitLabel(audioUnit(spec.key), spec.unit_size)}</span>
          <label className="unified-field">{side === "sale" ? "基准积分" : "成本积分"}
            <input inputMode="decimal" disabled={!!busy} placeholder="免费填 0" value={spec.credits_per_unit ?? ""}
              onChange={event => update(specs.map(item => item === spec ? { ...item, credits_per_unit: event.target.value } : item))} />
          </label>
          <button type="button" className="secondary" disabled={!!busy} aria-label={`移除${audioMeters[spec.key]}`}
            onClick={() => update(specs.filter((_, i) => i !== index))}>移除</button>
        </div>)}
        <label className="unified-field">添加计量项
          <select disabled={!!busy} value="" onChange={event => {
            const key = event.target.value;
            if (key) update([...specs, { key, label: audioMeters[key], credits_per_unit: null,
              unit_size: key.endsWith(":ms") ? 60000 : key.endsWith("tokens") ? 1000000 : key.endsWith(":characters") ? 10000 : 1 }]);
          }}>
            <option value="">{side === "cost" && !specs.length ? "未配置时按售价基准回退" : "选择计量项"}</option>
            {options.filter(key => !specs.some(item => item.key === key)).map(key =>
              <option key={key} value={key}>{audioMeters[key]}</option>)}
          </select>
        </label>
      </section>;
    }
    return <PriceRow key={capability} capability={capability} priceKey={capability} side={side} label={capabilityLabels[capability]}
      standard={model?.technical_parameters.image_config}
      price={prices[capability]} busy={Boolean(busy)} units={capabilityUnits[capability]}
      hint={capabilityHints[capability]}
      switchMode={isImageCapability(capability) ? (mode) => switchImage(side, capability, mode) : undefined}
      clearPrice={isImageCapability(capability) && side === "cost" && prices[capability]
        ? () => inheritImageCost(capability) : undefined}
      inheritText={side === "cost" && !prices[capability] ? "未配置时按售价基准回退" : undefined}
      patch={(patch) => patchNonChat(side, capability, patch)} />;
  }

  function renderChat(side: PricingSide, prices: ModelPrices) {
    return chatSegments.map(({ key, label }) => {
      const price = prices.chat?.[key];
      const parent = chatPriceParent(key);
      const inheritText = side === "sale"
        ? (parent ? `留空继承${chatSegmentLabel(parent)}` : undefined)
        : key.startsWith("cache_creation_")
          ? `留空继承${parent === "input_tokens" ? "输入成本" : "默认创建成本"}；无独立成本时按售价基准回退`
          : "留空按售价基准回退";
      return <PriceRow key={key} capability="chat" priceKey={key} side={side} label={label} price={price}
        busy={Boolean(busy)} units={capabilityUnits.chat}
        inheritText={inheritText}
        calculate={side === "sale" && calculableSegment(price)
          ? { segment: key, onClick: () => setCalculating(key) } : undefined}
        patch={(patch) => patchChat(side, key, patch)} />;
    });
  }

  const conflicts = preview?.legacy_conflicts ?? [];
  const needsConfirm = preview?.requires_confirmation === true;
  const ready = model && draft ? modelReady({ capabilities: model.capabilities, prices: draft.prices }) : false;
  const comparison = model?.pricing_comparison ?? [];

  return <>
    {notice && <p className="billing-notice" role="status"><Check size={16} />{notice}</p>}
    {costNotice && <p className="billing-notice" role="status"><Check size={16} />{costNotice}</p>}
    {error && <div className="admin-error" role="alert"><span>{error}</span>
      {conflict && <button className="secondary" onClick={() => setReloadKey((current) => current + 1)}>重新加载</button>}</div>}
    {costError && <div className="admin-error" role="alert"><span>{costError}</span>
      {costConflict && <button className="secondary" onClick={() => setReloadKey((current) => current + 1)}>重新加载</button>}</div>}

    <AdminLoad loading={loading} error={loadError} retry={() => setReloadKey((current) => current + 1)}>
      {model && draft && costDraft && <div className="unified-form">
        <section className="unified-section">
          <div className="unified-section-heading">
            <h2>基准价</h2>
            <p>用户售价＝基准价 × 销售倍率；历史请求按下单时冻结的售价结算。</p>
            {canUpdatePublicPrices(model) && <button type="button"
              id="public-model-price-update" className="secondary" disabled={Boolean(busy) || dirty || costDirty}
              onClick={() => setImporting(true)}>从公开目录更新价格</button>}
          </div>
          <div className="unified-price-table">
            {model.capabilities.includes("chat") && <section className="unified-chat-prices">
              <h3>对话</h3>
              <p>{capabilityHints.chat}</p>
              <p>按单次调用的总输入确定档位，包含缓存且不重复计算，不含输出。严格超过门槛后，整次调用的输入与输出均采用对应档位，不只计超出部分。</p>
              {renderChat("sale", draft.prices)}
            </section>}
            {model.capabilities.filter((capability) => capability !== "chat").map((capability) =>
              renderCapability("sale", draft.prices, capability))}
            {model.capabilities.length === 0 && <p className="admin-empty">该模型未选择能力，请先在编辑页选择。</p>}
            {inactiveBasePrices(model).map(({ capability, label, price }) => <p className="admin-empty" key={capability}>
              <strong>{label}：价格已保存，能力未启用。</strong> {price}
            </p>)}
          </div>
        </section>

        <section className="unified-section">
          <div className="unified-section-heading">
            <h2>销售倍率</h2>
            <p>用户售价＝基准价 × 销售倍率。默认 1 倍；与内部成本完全独立，改这里不会改成本。</p>
          </div>
          <div className="unified-price-row" style={{ gridTemplateColumns: "220px minmax(0,1fr)" }}>
            <label className="unified-field" data-invalid={valid ? "false" : "true"}>销售倍率
              <input inputMode="decimal" value={draft.sales_multiplier} disabled={Boolean(busy)}
                onChange={(event) => {
                  setDraft({ ...draft, sales_multiplier: event.target.value });
                  invalidatePreview();
                }} />
            </label>
            <div className="unified-field">当前生效
              <span className="unified-price-free">
                {compactDecimal(model.sales_multiplier)}×
                {draft.sales_multiplier !== model.sales_multiplier
                  && <> → {compactDecimal(draft.sales_multiplier)}×</>}
              </span>
            </div>
          </div>
        </section>

        <section className="unified-section">
          <div className="unified-section-heading">
            <h2>用户售价</h2>
            <p>按当前基准价与销售倍率换算的对外价格。内部成本与毛利在下方「成本与毛利」逐条对照，不在此维护。</p>
          </div>
          <div className="unified-price-table">
            {rows.map((row) => <div className="unified-price-row" key={`${row.capability}-${row.key}`}>
              <div className="unified-price-name">
                <strong>{capabilityLabels[row.capability]}{row.label ? ` · ${row.label}` : ""}</strong>
                <small>{row.price ? unitLabel(row.price.unit, row.price.unit_size) : ""}</small>
                {row.inheritedFrom && <small>继承{chatSegmentLabel(row.inheritedFrom)}</small>}
              </div>
              <div className="unified-field">基准积分
                <span className="unified-price-free">{row.price?.credits_per_unit ?? "待配置"}</span>
              </div>
               <div className="unified-field">当前售价
                 <strong className="unified-margin-value">
                   {(row.sale ?? "—")}
                 </strong>
                 {row.price?.enabled && row.price.context_tiers?.map((tier) => <small key={tier.above_tokens}>
                   {contextTierLabel(tier.above_tokens)}：{multiplyDecimal(tier.credits_per_unit, draft.sales_multiplier) ?? "—"}
                 </small>)}
              </div>
              <div className="unified-margin">单位
                <strong data-unhealthy="false">{row.price ? unitLabel(row.price.unit, row.price.unit_size) : "—"}</strong>
              </div>
            </div>)}
          </div>
        </section>

        <section className="unified-section">
          <div className="unified-section-heading">
            <h2>成本与毛利（按当前已保存配置）</h2>
            <p>成本来自各关联线路的当前已保存配置，按相同单位换算到售价单位；不可比较时显示「—」，不报零、不虚构毛利。此区不做草稿应用后试算，后者见下方预览。</p>
          </div>
          <ComparisonView rows={comparison} />
          <p className="unified-comparison-note">
            毛利为按当前已保存配置的试算，不代表历史毛利或该线路旧售价的实际毛利。线路成本存在不等于可调用，请结合线路状态与原因判断。
          </p>
        </section>

        <section className="unified-section">
          <div className="unified-section-heading">
            <h2>独立基础成本</h2>
            <p>只填写要独立设置的成本项。留空时继承或按售价基准回退；填 0 不回退。线路成本仍会应用对应成本倍率。</p>
          </div>
          <div className="unified-price-table">
            {model.capabilities.includes("chat") && <section className="unified-chat-prices">
              <h3>对话</h3>
              <p>成本分档同样按单次调用的总输入确定。留空继承时，默认价和分档一起继承。</p>
              {renderChat("cost", costDraft.prices)}
            </section>}
            {model.capabilities.filter((capability) => capability !== "chat").map((capability) =>
              renderCapability("cost", costDraft.prices, capability))}
            {model.capabilities.length === 0 && <p className="admin-empty">该模型未选择能力，请先在编辑页选择。</p>}
          </div>
          <div className="unified-footer">
            <span>{costDirty ? "有未保存的成本修改；保存成本会使此前售价预览失效。" : "独立成本未改动。"}</span>
            <div className="unified-footer-actions">
              <button className="primary" disabled={Boolean(busy) || !costDirty} onClick={() => void saveCost()}>
                {busy === "cost" ? <Loader2 size={16} className="spin" /> : <Save size={16} />}保存独立成本</button>
            </div>
          </div>
        </section>

        <div className="unified-footer">
          <span>{!valid ? "倍率须为 0–1000，最多四位小数。"
            : dirty ? "有未保存的修改；保存前请先预览影响。"
            : "未改动价格时也可预览待确认的旧售价冲突。"}</span>
          <div className="unified-footer-actions">
            {/* 不允许用 !dirty 挡住预览：待确认的迁移冲突需要在未改价格时也能核对并确认。 */}
            <button className="secondary" disabled={Boolean(busy) || !valid} onClick={() => void runPreview()}>
              {busy === "preview" ? <Loader2 size={16} className="spin" /> : <Save size={16} />}预览影响
            </button>
          </div>
        </div>

        {preview && <section className="unified-section unified-preview">
          <div className="unified-section-heading">
            <h2>保存前预览</h2>
            <p>逐项展示旧售价到新售价的变化、受影响映射、旧售价冲突及草稿下的试算；确认后才会写入。</p>
          </div>
          <div className="unified-price-table">
            {preview.items.length === 0 && <p className="admin-empty">没有受影响的价格；首次配置价格时可能没有旧价可比。</p>}
            {preview.items.map((item) => <div className="unified-price-row" key={item.capability}>
              <div className="unified-price-name">
                <strong>{capabilityLabels[item.capability]}</strong>
              </div>
              <div className="unified-field">旧售价
                <span className="unified-price-free">{describePrice(item.old_price)}</span>
              </div>
              <div className="unified-field">新售价
                <span className="unified-price-after">{describePrice(item.new_price)}</span>
              </div>
              <div className="unified-field">受影响映射
                <span className="unified-price-free">{item.affected_mappings.length} 个</span>
              </div>
            </div>)}
          </div>
          <ComparisonView rows={preview.pricing_comparison} />
          <p className="unified-comparison-note">
            以下为草稿拟售下的试算。线路成本来自当前已保存配置，但当草稿会改变成本回退基准时，
            后端另附同单位的「应用后」成本（after_cost）与毛利（after_gross_margin_credits）：
            这一列反映草稿应用后成本试算的真实影响，仅为试算，不是回执；未变化的行显示「不变」。
          </p>
          {conflicts.length > 0 && <div className="admin-error" role="alert">
            <span><CircleAlert size={15} />检测到 {conflicts.length} 条旧售价冲突；请逐项核对后勾选确认覆盖。</span>
          </div>}
          {conflicts.length > 0 && <div className="unified-legacy-conflicts" role="list"
            aria-label="旧售价冲突明细">
            {conflicts.map((conflict) => <div className="unified-legacy-row" role="listitem"
               key={`${conflict.mapping_id}-${conflict.kind}`}>
              <div className="unified-legacy-head">
                <strong>映射 {conflict.mapping_id.slice(0, 8)}…</strong>
                <span className="unified-chip">{conflict.kind}</span>
              </div>
              <dl className="unified-legacy-prices">
                <div data-slot="legacy">
                  <dt>旧售价（冻结在该映射上的价格）</dt>
                  <dd>{describePrice(conflict.legacy_price)}</dd>
                </div>
                <div data-slot="proposed">
                  <dt>拟生效销售价</dt>
                  <dd>{describePrice(conflict.proposed_price)}</dd>
                </div>
              </dl>
            </div>)}
          </div>}
          {needsConfirm && <label className="unified-confirm">
            <input type="checkbox" checked={confirmed} disabled={!conflicts.length && !dirty}
              onChange={(event) => setConfirmed(event.target.checked)} />
            <span>我已核对上述旧售价变化，确认按新价格覆盖（历史账单与快照不变）。</span>
          </label>}
          <div className="unified-footer-actions">
            <button className="secondary" onClick={() => setPreview(null)}>取消</button>
            <button className="primary" disabled={Boolean(busy) || (needsConfirm && !confirmed)} onClick={() => void apply()}>
              {busy === "apply" ? <Loader2 size={16} className="spin" /> : <Check size={16} />}确认应用
            </button>
          </div>
        </section>}
        {!ready && <p className="unified-noscript">
          价格未配齐前该模型不会开放给用户；这里可补齐各能力基准价。</p>}
        {calculating && <ChatCostCalculator segment={calculating} version={model.version}
          price={draft.prices.chat?.[calculating] ?? undefined} busy={Boolean(busy)}
          restoreFocusSelector={`#cost-calculate-${calculating}`}
          onApply={(value) => applyCalculated(calculating, value)}
          onClose={() => setCalculating(null)} />}
        {importing && <PublicModelDialog model={model} mode="prices" restoreFocusSelector="#public-model-price-update"
          onClose={() => setImporting(false)}
          onSuccess={(updated, message) => {
            // 先回显已经成功应用的价格，再拉取完整利润试算；不卸载触发按钮，便于回焦。
            adoptSavedModel({ ...model, ...updated, pricing_comparison: [] }, "prices");
            setNotice(message);
            setImporting(false);
            invalidatePreview();
            void getModel(updated.id).then((data) => {
              setModel((current) => current?.id === data.id && current.version === data.version ? data : current);
            }).catch(() => {
              setError("价格已更新，但无法刷新线路试算。可重新加载查看最新试算。");
              setConflict(true);
            });
          }} />}
      </div>}
    </AdminLoad>
  </>;
}

/** 单个价格项编辑行。 */
function PriceRow({ label, capability, priceKey, side, price, busy, units, hint, inheritText, switchMode, clearPrice, calculate, patch, standard }: {
  standard?: CatalogModel["technical_parameters"]["image_config"];
  label: string;
  capability: ModelCapability;
  priceKey: string;
  side: PricingSide;
  price: ModelPrice | null | undefined;
  busy: boolean;
  units: readonly PriceUnit[];
  hint?: string;
  inheritText?: string;
  switchMode?: (mode: ImagePriceMode) => void;
  clearPrice?: () => void;
  /** 对话段提供按成本计算入口；缺省表示该段不可换算。 */
  calculate?: { segment: string; onClick: () => void };
  patch: (patch: Partial<ModelPrice>) => void;
}) {
  const current = editablePrice(capability, price);
  const free = current.credits_per_unit !== null && validCredits(current.credits_per_unit) && Number(current.credits_per_unit) === 0;
  const creditLabel = side === "sale" ? "基准积分" : "成本积分";
  const invalidCredits = current.credits_per_unit === null ? Boolean(price?.enabled && !inheritText)
    : !validCredits(current.credits_per_unit);
  const availableUnits = units.includes(current.unit) ? units : [...units, current.unit];
  return <div className="unified-price-row" data-price-scope={side} data-price-key={priceKey}>
    <div className="unified-price-name">
      <strong>{label}</strong>
      {hint && <small>{hint}</small>}
      {inheritText && <small>{inheritText}</small>}
      {clearPrice && <button type="button" className="secondary" disabled={busy}
        onClick={clearPrice}>清除独立成本</button>}
      {calculate && <button type="button" id={`cost-calculate-${calculate.segment}`} className="policy-calculate"
        disabled={busy} onClick={calculate.onClick} aria-label={`按成本计算${label}`}><Calculator size={14} />按成本计算</button>}
      {calculate && Boolean(current.context_tiers?.length) && <small>按成本计算仅回填默认价，请使用原计价用量。</small>}
    </div>
    <label className="unified-field">计价单位
      <select value={current.unit} disabled={busy}
        onChange={(event) => {
          const unit = event.target.value as PriceUnit;
          if (switchMode && (unit === "images" || unit === "spec")) switchMode(unit);
          else patch(priceUnitPatch(current, unit));
        }}>
        {availableUnits.map((unit) => <option key={unit} value={unit}>{unitName(unit)}</option>)}
      </select>
    </label>
    {current.unit === "spec"
      ? <div className="unified-field">计费方式<span className="unified-price-free">按下方规格逐项定价</span></div>
      : <label className="unified-field">单位数量
          <input type="number" min={1} max={2147483647} step={1} value={current.unit_size || ""} disabled={busy}
            aria-invalid={!validUnitSize(current.unit_size)}
            onChange={(event) => patch({ unit_size: Number(event.target.value) })} />
        </label>}
    {current.unit === "spec"
      ? <div className="unified-field">—</div>
      : <label className="unified-field" data-invalid={invalidCredits}>
          {creditLabel}
          <input inputMode="decimal" placeholder={inheritText ? "继承" : "待配置"}
            value={current.credits_per_unit ?? ""} disabled={busy} aria-invalid={invalidCredits}
            onChange={(event) => patch({ credits_per_unit: event.target.value === "" ? null : event.target.value })} />
        </label>}
    {current.unit === "spec"
      ? <span />
      : <label className="unified-price-free">
          <input type="checkbox" checked={free} disabled={busy}
            onChange={(event) => patch({ credits_per_unit: event.target.checked ? "0" : null })} />
          免费
        </label>}
    {current.unit === "spec" && <SpecEditor specs={current.specs ?? []} busy={busy} creditLabel={creditLabel}
      standard={standard} operation={capability === "image_edit" ? "edit" : "generate"}
      change={(specs) => patch({ specs })} />}
    {capability === "chat" && <ContextTierEditor tiers={current.context_tiers ?? []} busy={busy}
      creditLabel={creditLabel} unitSize={current.unit_size} change={(context_tiers) => patch({ context_tiers })} />}
  </div>;
}

/** 对话 Token 行的分档沿用本行单位；删除最后一项时明确提交空数组。 */
function ContextTierEditor({ tiers, busy, creditLabel, unitSize, change }: {
  tiers: ContextPriceTier[];
  busy: boolean;
  creditLabel: string;
  unitSize: number;
  change: (tiers: ContextPriceTier[]) => void;
}) {
  const update = (index: number, patch: Partial<ContextPriceTier>) =>
    change(tiers.map((tier, i) => i === index ? { ...tier, ...patch } : tier));
  return <details className="unified-specs">
    <summary>上下文分档{tiers.length ? `（${tiers.length} 档）` : "（可选）"}</summary>
    <p className="unified-field">各档沿用本行的计价单位：{unitLabel("tokens", unitSize)}。修改单位数量后，请核对各档积分。无匹配分档时使用默认单价。</p>
    {tiers.map((tier, index) => <div className="unified-spec-row" key={index}>
      <label className="unified-field">总输入大于（Token）
        <input type="number" min={0} max={2147483647} step={1}
          value={Number.isNaN(tier.above_tokens) ? "" : tier.above_tokens} disabled={busy}
          aria-invalid={!validContextThreshold(tier.above_tokens) || tiers.some((other, i) => i !== index && other.above_tokens === tier.above_tokens)}
          onChange={(event) => update(index, { above_tokens: event.target.valueAsNumber })} />
      </label>
      <label className="unified-field">分档{creditLabel}
        <input inputMode="decimal" value={tier.credits_per_unit} disabled={busy}
          aria-invalid={!validCredits(tier.credits_per_unit)}
          onChange={(event) => update(index, { credits_per_unit: event.target.value })} />
      </label>
      <button type="button" className="secondary unified-spec-remove" disabled={busy}
        aria-label={`移除分档 ${index + 1}`} onClick={() => change(tiers.filter((_, i) => i !== index))}>
        <Trash2 size={15} />移除
      </button>
    </div>)}
    <button type="button" className="secondary unified-spec-add" disabled={busy || tiers.length >= maxContextTiers}
      onClick={() => change([...tiers, { above_tokens: Number.NaN, credits_per_unit: "" }])}>
      <Plus size={15} />添加分档
    </button>
  </details>;
}

/** 规格价编辑：图片按规格计费时逐个维护。 */
function SpecEditor({ specs, busy, creditLabel, change, standard, operation }: {
  standard?: CatalogModel["technical_parameters"]["image_config"];
  operation: "generate" | "edit";
  specs: NonNullable<ModelPrice["specs"]>;
  busy: boolean;
  creditLabel: string;
  change: (specs: NonNullable<ModelPrice["specs"]>) => void;
}) {
  const [quality, setQuality] = useState("");
  const [amount, setAmount] = useState("");
  const rows = standard?.specs.filter((s) => s.operation === operation) ?? [];
  const options = standard?.[operation] ? rows.length ? rows : [standard.defaults?.[operation] ??
    { size: standard.default_size, quality: standard.default_quality }] : [];
  const targets = options.filter((s) => !quality || s.quality === quality).map((s) => `${s.size}:${s.quality}`);
  const missing = targets.filter((key) => !specs.some((s) => s.key === key));
  const existing = specs.filter((s) => s.key || s.credits_per_unit != null || s.label);
  function fill() {
    const value = amount.trim() || null;
    change([...existing.map((s) => targets.includes(s.key) && s.credits_per_unit == null ? { ...s, credits_per_unit: value } : s),
      ...missing.map((key) => ({ key, label: "", credits_per_unit: value, unit_size: 1 }))]);
  }
  return <div className="unified-specs">
    {options.length > 0 && <div className="unified-spec-row">
      <label className="unified-field">标准模型规格<select disabled={busy} value={quality} onChange={(e) => setQuality(e.target.value)}>
        <option value="">全部档位</option>{[...new Set(options.map((s) => s.quality))].map((q) => <option key={q}>{q}</option>)}
      </select></label>
      <label className="unified-field">批量填入（每张）<input disabled={busy} inputMode="decimal" placeholder="留空仅添加规格" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
      <button type="button" className="secondary" disabled={busy || !targets.length || existing.length + missing.length > 100} onClick={fill}>补齐规格与空价</button>
    </div>}
    {specs.map((spec, index) => <div className="unified-spec-row" key={index}>
      <label className="unified-field">规格标识
        <input value={spec.key} disabled={busy} placeholder="如 1024x1024:high 或 9:16:2K"
          onChange={(event) => change(specs.map((item, i) => i === index ? { ...item, key: event.target.value } : item))} />
        <span className="unified-field-hint">最后一段是质量或分辨率，前面是尺寸或宽高比。</span>
      </label>
      <label className="unified-field">{creditLabel}
        <input inputMode="decimal" value={spec.credits_per_unit ?? ""} disabled={busy} placeholder="待配置"
          onChange={(event) => change(specs.map((item, i) => i === index
            ? { ...item, credits_per_unit: event.target.value === "" ? null : event.target.value } : item))} />
      </label>
      <button type="button" className="secondary unified-spec-remove" disabled={busy}
        aria-label={`移除规格 ${spec.key || index + 1}`}
        onClick={() => change(specs.filter((_, i) => i !== index))}><Trash2 size={15} />移除</button>
    </div>)}
    <button type="button" className="secondary unified-spec-add" disabled={busy || specs.length >= 100}
      onClick={() => change([...specs, { key: "", label: "", unit_size: 1, credits_per_unit: null }])}>
      <Plus size={15} />添加规格
    </button>
  </div>;
}

/** 单位标识的中文名。 */
function unitName(unit: PriceUnit) {
  if (unit === "tokens") return "Token";
  if (unit === "seconds") return "秒（按生成时长）";
  if (unit === "images") return "张（按成功张数）";
  if (unit === "requests") return "次（按调用）";
  if (unit === "spec") return "按规格";
  if (unit === "free") return "免费";
  return unit;
}
