"use client";

// 标准模型价格与成本（#175）：单一标准模型编辑器 + 服务端预览。
//
// 这一页承担两层职责：
// 1. 配置各能力基准价（对话三段、图片张数/规格、Embedding、Rerank，可免费）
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
  type ModelPrice,
  type ModelPriceApply,
  type ModelPrices,
  type PricePreview,
  type PriceUnit,
} from "../../../../lib/unified-models";
import { ComparisonView } from "../../../../features/admin-pricing/pricing-comparison";
import { ChatCostCalculator } from "../../../../features/admin-pricing/chat-cost-calculator";
import { calculableSegment } from "../../../../features/admin-pricing/cost-calculator-mapping";
import { AdminLoad } from "../../admin-ui";
import { useAdminChanges } from "../../admin-changes";
import {
  capabilityHints,
  capabilityLabels,
  capabilityUnits,
  chatSegments,
  compactDecimal,
  defaultPriceUnit,
  imageCapabilities,
  modelReady,
  pricesOfCapability,
  salePrice,
  unitLabel,
  validMultiplier,
  type ChatPrices,
  type ChatSegmentKey,
  type ModelCapability,
} from "../../../../features/models/unified-types";
import "../unified-models.css";
// 复用既有按成本计算弹窗与触发按钮样式，不另发明一套。
import "../../../billing.css";

type Draft = {
  prices: ModelPrices;
  sales_multiplier: string;
};

export function UnifiedPricingBoard({ id }: { id: string }) {
  const [model, setModel] = useState<CatalogModel | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [costDraft, setCostDraft] = useState<ModelPrices | null>(null);
  const [original, setOriginal] = useState("");
  const [costOriginal, setCostOriginal] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [preview, setPreview] = useState<PricePreview | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [costError, setCostError] = useState("");
  const [notice, setNotice] = useState("");
  const [costNotice, setCostNotice] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [conflict, setConflict] = useState(false);
  /** 本次预览所对应的草稿快照；草稿再变动即作废。 */
  const [previewedDraft, setPreviewedDraft] = useState("");
  /** 正在按成本计算的对话计价段；只回填草稿，不直接保存。 */
  const [calculating, setCalculating] = useState<ChatSegmentKey | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true); setLoadError("");
    void getModel(id).then((data) => {
      if (!alive) return;
      const next: Draft = { prices: structuredClone(data.prices ?? {}), sales_multiplier: data.sales_multiplier || "1" };
      // 有能力但缺价格行的模型（例如供应商同步新建）先补齐空行，便于直接补价。
      for (const capability of data.capabilities) ensureRows(next.prices, capability);
      const cost = structuredClone(data.cost_prices ?? {});
      for (const capability of data.capabilities) ensureRows(cost, capability);
      setModel(data);
      setDraft(next);
      setCostDraft(cost);
      setOriginal(JSON.stringify(next));
      setCostOriginal(JSON.stringify(cost));
      setPreview(null); setConfirmed(false); setConflict(false);
      setCostNotice(""); setCostError("");
      setLoading(false);
    }).catch((caught: unknown) => {
      if (!alive) return;
      setLoadError(caught instanceof Error ? caught.message : "加载失败");
      setLoading(false);
    });
    return () => { alive = false; };
  }, [id, reloadKey]);

  const dirty = draft !== null && JSON.stringify(draft) !== original;
  const costDirty = costDraft !== null && JSON.stringify(costDraft) !== costOriginal;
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
        sale: salePrice(item.price, draft.sales_multiplier),
      })));
  }, [model2, draft]);

  const costRows = useMemo(() => {
    if (!model2 || !costDraft) return [];
    return model2.capabilities.flatMap((capability) =>
      pricesOfCapability(costDraft, capability).map((item) => ({
        capability,
        key: item.key,
        label: item.label,
        price: item.price,
      })));
  }, [model2, costDraft]);

  function patchNonChat(capability: Exclude<ModelCapability, "chat">, patch: Partial<ModelPrice>) {
    setDraft((current) => current && ({
      ...current,
      prices: { ...current.prices, [capability]: { ...current.prices[capability], ...patch } as ModelPrice },
    }));
    // 草稿一变，旧预览描述的就不再是将要提交的报价，立即作废。
    invalidatePreview();
  }

  function patchChat(segment: keyof ChatPrices, patch: Partial<ModelPrice>) {
    setDraft((current) => current && ({
      ...current,
      prices: { ...current.prices,
        chat: { ...current.prices.chat, [segment]: { ...current.prices.chat?.[segment], ...patch } as ModelPrice } },
    }));
    invalidatePreview();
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
    patchChat(segment, { unit_size: value.unit_size, credits_per_unit: value.credits_per_unit });
    setCalculating(null);
  }

  function patchCostNonChat(capability: Exclude<ModelCapability, "chat">, patch: Partial<ModelPrice>) {
    setCostDraft((current) => current && ({
      ...current,
      [capability]: { ...current[capability], ...patch } as ModelPrice,
    }));
    setCostError(""); setCostNotice("");
    // 成本是独立写入；它的变化同样让此前售价预览失效，需重新预览。
    invalidatePreview();
  }

  function patchCostChat(segment: keyof ChatPrices, patch: Partial<ModelPrice>) {
    setCostDraft((current) => current && ({
      ...current,
      chat: { ...current.chat, [segment]: { ...current.chat?.[segment], ...patch } as ModelPrice },
    }));
    setCostError(""); setCostNotice("");
    invalidatePreview();
  }

  /** 保存前预览：提交拟变更，得到旧售价差异、受影响映射、冲突与售价成本试算。 */
  async function runPreview() {
    if (!model || !draft) return;
    setBusy("preview"); setError(""); setNotice("");
    // 预览失败时不能沿用上一次结果，先清空再请求。
    invalidatePreview();
    try {
      const body: ModelPriceApply = {
        version: model.version, prices: draft.prices,
        sales_multiplier: draft.sales_multiplier, confirm_price_conflicts: false,
      };
      const result = await previewModelPrices(model.id, body);
      setPreview(result);
      setConfirmed(false);
      // 记录本次预览对应的草稿快照，供应用前比对；不改变已保存基线。
      setPreviewedDraft(JSON.stringify(draft));
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "无法生成预览，请重试");
    } finally { setBusy(""); }
  }

  async function apply() {
    if (!model || !draft || !preview) return;
    // 确认应用的内容必须与已预览的内容完全一致；不一致说明预览已过期。
    if (JSON.stringify(draft) !== previewedDraft) {
      setError("草稿在预览后又发生了变化，请重新预览再应用。");
      invalidatePreview();
      return;
    }
    setBusy("apply"); setError(""); setNotice("");
    try {
      await applyModelPrices(model.id, {
        version: model.version, prices: draft.prices,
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
    const data = await getModel(model.id);
    setModel(data);
    if (side === "prices") {
      const priceDraft: Draft = {
        prices: structuredClone(data.prices ?? {}),
        sales_multiplier: data.sales_multiplier || "1",
      };
      for (const capability of data.capabilities) ensureRows(priceDraft.prices, capability);
      setDraft(priceDraft);
      setOriginal(JSON.stringify(priceDraft));
    } else {
      const cost = structuredClone(data.cost_prices ?? {});
      for (const capability of data.capabilities) ensureRows(cost, capability);
      setCostDraft(cost);
      setCostOriginal(JSON.stringify(cost));
    }
  }

  /** 独立基础成本：与售价分开的写入，成功后带最新版本重读，不伪装成与售价一同成功。 */
  async function saveCost() {
    if (!model || !costDraft) return;
    setBusy("cost"); setCostError(""); setCostNotice("");
    try {
      await updateModel(model.id, {
        version: model.version, name: model.name, capabilities: model.capabilities,
        cost_prices: costDraft,
      });
      // 成功提示以服务端回读为准；只重建成本侧，保留售价侧未提交的草稿。
      await refreshAfterSave("cost");
      setCostNotice("独立基础成本已保存；供应商与线路的覆盖/继承倍率不受影响，历史结算不变。");
      setCostError("");
    } catch (caught: unknown) {
      setCostError(caught instanceof Error ? caught.message : "成本保存失败，请重试");
    } finally { setBusy(""); }
  }

  const conflicts = preview?.legacy_conflicts ?? [];
  const needsConfirm = preview?.requires_confirmation === true;
  const ready = model && draft ? modelReady({ capabilities: model.capabilities, prices: draft.prices }) : false;
  // 预览时用草稿试算的售价成本；未预览时用当前已保存的详情试算。
  const comparison = preview?.pricing_comparison ?? model?.pricing_comparison ?? [];

  return <>
    {notice && <p className="billing-notice" role="status"><Check size={16} />{notice}</p>}
    {costNotice && <p className="billing-notice" role="status"><Check size={16} />{costNotice}</p>}
    {error && <div className="admin-error" role="alert"><span>{error}</span>
      {conflict && <button className="secondary" onClick={() => setReloadKey((current) => current + 1)}>重新加载</button>}</div>}
    {costError && <div className="admin-error" role="alert"><span>{costError}</span>
      <button className="secondary" onClick={() => setReloadKey((current) => current + 1)}>重新加载</button></div>}

    <AdminLoad loading={loading} error={loadError} retry={() => setReloadKey((current) => current + 1)}>
      {model && draft && costDraft && <div className="unified-form">
        <section className="unified-section">
          <div className="unified-section-heading">
            <h2>基准价</h2>
            <p>基准价是计费基础，也是毛利核算的成本底数。用户售价＝基准价 × 销售倍率；历史请求按下单时冻结的售价结算。</p>
          </div>
          <div className="unified-price-table">
            {model.capabilities.includes("chat") && <section className="unified-chat-prices">
              <h3>对话</h3>
              <p>{capabilityHints.chat}</p>
              {chatSegments.map((segment) => <PriceRow key={segment.key} label={segment.label}
                price={draft.prices.chat?.[segment.key]} busy={Boolean(busy)} units={capabilityUnits.chat}
                calculate={calculableSegment(draft.prices.chat?.[segment.key])
                  ? { segment: segment.key, onClick: () => setCalculating(segment.key) } : undefined}
                patch={(patch) => patchChat(segment.key, patch)} />)}
            </section>}
            {model.capabilities.filter((capability) => capability !== "chat").map((capability) =>
              <PriceRow key={capability} label={capabilityLabels[capability]}
                price={draft.prices[capability]} busy={Boolean(busy)} units={capabilityUnits[capability]}
                hint={capabilityHints[capability]}
                patch={(patch) => patchNonChat(capability, patch)} />)}
            {model.capabilities.length === 0 && <p className="admin-empty">该模型未选择能力，请先在编辑页选择。</p>}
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
                <strong>{capabilityLabels[row.capability]}{row.capability === "chat" ? ` · ${row.label}` : ""}</strong>
                <small>{row.price ? unitLabel(row.price.unit, row.price.unit_size) : ""}</small>
              </div>
              <div className="unified-field">基准积分
                <span className="unified-price-free">{row.price?.credits_per_unit ?? "待配置"}</span>
              </div>
              <div className="unified-field">当前售价
                <strong className="unified-margin-value">
                  {(row.sale ?? "—")}
                </strong>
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
            <p>与售价分开维护：留空的成本项按既有规则回退销售基准价。供应商与线路各自维护其默认/覆盖成本倍率，此处不重复写。</p>
          </div>
          <div className="unified-price-table">
            {model.capabilities.includes("chat") && <section className="unified-chat-prices">
              <h3>对话</h3>
              {chatSegments.map((segment) => <PriceRow key={segment.key} label={segment.label}
                price={costDraft.chat?.[segment.key]} busy={Boolean(busy)} units={capabilityUnits.chat}
                patch={(patch) => patchCostChat(segment.key, patch)} />)}
            </section>}
            {model.capabilities.filter((capability) => capability !== "chat").map((capability) =>
              <PriceRow key={capability} label={capabilityLabels[capability]}
                price={costDraft[capability]} busy={Boolean(busy)} units={capabilityUnits[capability]}
                hint={capabilityHints[capability]}
                patch={(patch) => patchCostNonChat(capability, patch)} />)}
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
                <span className="unified-price-free">{previewPrice(item.old_price)}</span>
              </div>
              <div className="unified-field">新售价
                <span className="unified-price-after">{previewPrice(item.new_price)}</span>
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
              key={conflict.mapping_id}>
              <div className="unified-legacy-head">
                <strong>映射 {conflict.mapping_id.slice(0, 8)}…</strong>
                <span className="unified-chip">{conflict.kind}</span>
              </div>
              <dl className="unified-legacy-prices">
                <div data-slot="legacy">
                  <dt>旧售价（冻结在该映射上的价格）</dt>
                  <dd>{legacyPriceText(conflict.legacy_price)}</dd>
                </div>
                <div data-slot="proposed">
                  <dt>拟生效销售价</dt>
                  <dd>{legacyPriceText(conflict.proposed_price)}</dd>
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
          price={draft.prices.chat?.[calculating]} busy={Boolean(busy)}
          restoreFocusSelector={`#cost-calculate-${calculating}`}
          onApply={(value) => applyCalculated(calculating, value)}
          onClose={() => setCalculating(null)} />}
      </div>}
    </AdminLoad>
  </>;
}

/** 有能力但缺价格行时补齐，便于为同步新建的空价模型直接补价。 */
function ensureRows(prices: ModelPrices, capability: ModelCapability) {
  if (capability === "chat") {
    const chat = { ...prices.chat };
    for (const segment of chatSegments) {
      if (!chat[segment.key]) chat[segment.key] = { ...defaultPriceUnit("chat"), credits_per_unit: null };
    }
    prices.chat = chat;
    return;
  }
  if (!prices[capability]) prices[capability] = { ...defaultPriceUnit(capability), credits_per_unit: null };
}

/** 单个价格项编辑行。 */
function PriceRow({ label, price, busy, units, hint, calculate, patch }: {
  label: string;
  price: ModelPrice | undefined;
  busy: boolean;
  units: readonly PriceUnit[];
  hint?: string;
  /** 对话段提供按成本计算入口；缺省表示该段不可换算。 */
  calculate?: { segment: string; onClick: () => void };
  patch: (patch: Partial<ModelPrice>) => void;
}) {
  const current: ModelPrice = price ?? { ...defaultPriceUnit("chat"), credits_per_unit: null };
  const free = current.credits_per_unit === "0";
  return <div className="unified-price-row">
    <div className="unified-price-name">
      <strong>{label}</strong>
      {hint && <small>{hint}</small>}
      {calculate && <button type="button" id={`cost-calculate-${calculate.segment}`} className="policy-calculate"
        disabled={busy} onClick={calculate.onClick} aria-label={`按成本计算${label}`}><Calculator size={14} />按成本计算</button>}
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
  specs: NonNullable<ModelPrice["specs"]>;
  busy: boolean;
  change: (specs: NonNullable<ModelPrice["specs"]>) => void;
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

/**
 * 预览项的价格文本。
 *
 * - 对话：嵌套三段逐项展示；
 * - 图片按规格：顶层 credits_per_unit 常为空，必须逐规格列出标识与金额，
 *   否则旧价与新价都会只剩「待配置」，无法核对；
 * - 其余：单项金额。
 */
function previewPrice(prices: ModelPrice | ChatPrices | null) {
  if (!prices) return "—";
  if ("input_tokens" in prices) {
    return chatSegments.map((segment) =>
      `${segment.label} ${prices[segment.key]?.credits_per_unit ?? "待配置"}`).join(" / ");
  }
  const single = prices as ModelPrice;
  if (single.unit === "spec" && single.specs?.length) {
    return single.specs
      .map((spec) => `${spec.key || "未命名规格"} ${spec.credits_per_unit ?? "待配置"}`)
      .join(" / ");
  }
  return String(single.credits_per_unit ?? "待配置");
}

/**
 * 旧售价冲突项的价格文本。
 *
 * 后端的 `legacy_price`/`proposed_price` 结构与预览价格一致（对话嵌套、
 * 图片按规格带 specs），必须保留单位与规格：旧映射上被冻结的真实金额
 * 与标准价不同，只展示标准价自比会让管理员核对不到冲突本身。
 *
 * Args:
 *   prices: 冲突里带出的价格结构。
 */
function legacyPriceText(prices: unknown) {
  if (!prices || typeof prices !== "object") return "—";
  const record = prices as Record<string, unknown>;
  // 对话：嵌套三段。
  if ("input_tokens" in record) {
    const chat = record as unknown as ChatPrices;
    return chatSegments.map((segment) => {
      const price = chat[segment.key];
      return `${segment.label} ${price?.credits_per_unit ?? "待配置"}`;
    }).join(" / ");
  }
  const single = record as unknown as ModelPrice;
  if (single.unit === "spec" && single.specs?.length) {
    return single.specs
      .map((spec) => `${spec.key || "未命名规格"} ${spec.credits_per_unit ?? "待配置"}`)
      .join(" / ");
  }
  const amount = single.credits_per_unit ?? "待配置";
  return `${amount} / ${unitLabel(single.unit, single.unit_size)}`;
}

/** 单位标识的中文名。 */
function unitName(unit: PriceUnit) {
  if (unit === "tokens") return "Token";
  if (unit === "images") return "张（按成功张数）";
  if (unit === "requests") return "次（按调用）";
  if (unit === "spec") return "按规格";
  if (unit === "free") return "免费";
  return unit;
}
