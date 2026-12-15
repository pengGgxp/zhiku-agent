"use client";

// 标准模型定价（#175）：销售倍率与毛利展示，保存前预览冲突。
//
// 这一页只关心“卖给用户多少钱”：用户售价 = 基准价 × 销售倍率。
// 内部成本与倍率在供应商入口维护，两者独立；历史请求按下单时冻结的售价结算。

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Check, CircleAlert, Loader2 } from "lucide-react";
import {
  getModel,
  isVersionConflict,
  applyModelPrices,
  previewModelPrices,
  type PricePreview,
  type ModelPriceApply,
} from "../../../../lib/unified-models";
import { AdminHeading, AdminLoad } from "../../admin-ui";
import { useAdminChanges } from "../../admin-changes";
import {
  capabilityLabels,
  chatSegments,
  compactDecimal,
  margin,
  marginPercent,
  multiplierText,
  pricesOfCapability,
  salePrice,
  unitLabel,
  validMultiplier,
  type CatalogModel,
  type ChatPrices,
  type ModelPrice,
} from "../../../../features/models/unified-types";
import "../unified-models.css";

export function UnifiedPricingBoard({ id }: { id: string }) {
  const [model, setModel] = useState<CatalogModel | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [value, setValue] = useState("1");
  const [original, setOriginal] = useState("1");
  const [preview, setPreview] = useState<PricePreview | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true); setLoadError("");
    void getModel(id).then((data) => {
      if (!alive) return;
      setModel(data);
      setValue(data.sales_multiplier || "1");
      setOriginal(data.sales_multiplier || "1");
      setPreview(null); setConfirmed(false); setConflict(false);
      setLoading(false);
    }).catch((caught: unknown) => {
      if (!alive) return;
      setLoadError(caught instanceof Error ? caught.message : "加载失败");
      setLoading(false);
    });
    return () => { alive = false; };
  }, [id, reloadKey]);

  const dirty = model !== null && value !== original;
  const valid = validMultiplier(value);
  useAdminChanges(dirty, Boolean(busy));

  const rows = useMemo(() => {
    if (!model) return [];
    return model.capabilities.flatMap((capability) =>
      pricesOfCapability(model.prices, capability).map((item) => {
        const sale = salePrice(item.price, value || model.sales_multiplier);
        const previous = dirty ? salePrice(item.price, original) : sale;
        return { capability, ...item, sale, previous };
      }));
  }, [model, value, original, dirty]);

  /** 保存前预览：提交拟变更，得到旧售价差异与冲突。 */
  async function runPreview() {
    if (!model) return;
    setBusy("preview"); setError(""); setNotice("");
    try {
      const draft: ModelPriceApply = {
        version: model.version, prices: model.prices ?? {},
        sales_multiplier: value, confirm_price_conflicts: false,
      };
      const result = await previewModelPrices(model.id, draft);
      setPreview(result);
      setConfirmed(false);
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "无法生成预览，请重试");
    } finally { setBusy(""); }
  }

  async function apply() {
    if (!model || !preview) return;
    setBusy("apply"); setError(""); setNotice("");
    try {
      await applyModelPrices(model.id, {
        version: model.version, prices: model.prices ?? {},
        sales_multiplier: value, confirm_price_conflicts: confirmed,
      });
      setNotice("价格已保存，用户售价已按新倍率生效");
      setPreview(null);
      setReloadKey((current) => current + 1);
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "保存失败，请重试");
      setConflict(isVersionConflict(caught));
    } finally { setBusy(""); }
  }

  const conflicts = preview?.legacy_conflicts ?? [];
  const needsConfirm = preview?.requires_confirmation === true;

  return <>
    <Link href="/admin/unified-models" className="admin-back"><ArrowLeft size={15} />标准模型</Link>
    <AdminHeading title={model ? `${model.name} 定价` : "模型定价"}>
      {model && <Link className="secondary" href={`/admin/unified-models/${model.id}`}>返回编辑</Link>}
    </AdminHeading>

    {notice && <p className="billing-notice" role="status"><Check size={16} />{notice}</p>}
    {error && <div className="admin-error" role="alert"><span>{error}</span>
      {conflict && <button className="secondary" onClick={() => setReloadKey((current) => current + 1)}>重新加载</button>}</div>}

    <AdminLoad loading={loading} error={loadError} retry={() => setReloadKey((current) => current + 1)}>
      {model && <div className="unified-form">
        <section className="unified-section">
          <div className="unified-section-heading">
            <h2>销售倍率</h2>
            <p>用户售价＝基准价 × 销售倍率。默认 1 倍；与内部成本完全独立，改这里不会改成本。</p>
          </div>
          <div className="unified-price-row" style={{ gridTemplateColumns: "220px minmax(0,1fr)" }}>
            <label className="unified-field" data-invalid={valid ? "false" : "true"}>销售倍率
              <input inputMode="decimal" value={value} disabled={Boolean(busy)}
                onChange={(event) => setValue(event.target.value)} />
            </label>
            <div className="unified-field">当前生效
              <span className="unified-price-free">
                {dirty ? `${multiplierText(original)} → ${multiplierText(value)}` : multiplierText(value)}
              </span>
            </div>
          </div>
        </section>

        <section className="unified-section">
          <div className="unified-section-heading">
            <h2>用户售价</h2>
            <p>历史请求按下单时冻结的售价结算，不随倍率重算。</p>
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
                  {dirty && row.previous !== row.sale ? <>
                    <span className="unified-price-before">{row.previous ?? "—"}</span>
                    <span aria-hidden="true"> → </span>
                    <span className="unified-price-after">{row.sale ?? "—"}</span>
                  </> : (row.sale ?? "—")}
                </strong>
              </div>
              <div className="unified-margin">毛利
                <strong data-unhealthy="false">—</strong>
                <small>成本由供应商映射决定，在「供应商」入口维护。</small>
              </div>
            </div>)}
          </div>
        </section>

        <div className="unified-footer">
          <span>{!valid ? "倍率须为 0–1000，最多四位小数。" : dirty ? "有未保存的修改，保存前请先预览影响。" : "暂无修改"}</span>
          <div className="unified-footer-actions">
            <button className="secondary" disabled={Boolean(busy) || !valid || !dirty} onClick={() => void runPreview()}>
              {busy === "preview" ? <Loader2 size={16} className="spin" /> : null}预览影响
            </button>
          </div>
        </div>

        {preview && <section className="unified-section unified-preview">
          <div className="unified-section-heading">
            <h2>保存前预览</h2>
            <p>逐项展示旧售价到新售价的变化与受影响对象。确认后才会写入。</p>
          </div>
          <div className="unified-price-table">
            {preview.items.length === 0 && <p className="admin-empty">没有受影响的价格。</p>}
            {preview.items.map((item) => <div className="unified-price-row" key={item.capability}>
              <div className="unified-price-name">
                <strong>{capabilityLabels[item.capability]}</strong>
              </div>
              <div className="unified-field">旧售价
                <span className="unified-price-free">{priceText(item.old_price, original)}</span>
              </div>
              <div className="unified-field">新售价
                <span className="unified-price-after">{priceText(item.new_price, value)}</span>
              </div>
              <div className="unified-field">受影响映射
                <span className="unified-price-free">{item.affected_mappings.length} 个</span>
              </div>
            </div>)}
          </div>
          {conflicts.length > 0 && <div className="admin-error" role="alert">
            <span><CircleAlert size={15} />检测到 {conflicts.length} 条旧售价冲突，需要确认后才能覆盖。</span>
          </div>}
          {needsConfirm && <label className="unified-confirm">
            <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            <span>我了解这些旧售价会按新基准价重算（历史账单不变），确认继续。</span>
          </label>}
          <div className="unified-footer-actions">
            <button className="secondary" onClick={() => setPreview(null)}>取消</button>
            <button className="primary" disabled={Boolean(busy) || (needsConfirm && !confirmed)} onClick={() => void apply()}>
              {busy === "apply" ? <Loader2 size={16} className="spin" /> : <Check size={16} />}确认应用
            </button>
          </div>
        </section>}
      </div>}
    </AdminLoad>
  </>;
}

/**
 * 预览项的价格文本。
 *
 * 对话能力是嵌套三段（输入/缓存输入/输出），逐段换算后合并展示；
 * 其余能力是单个 ModelPrice。
 *
 * Args:
 *   prices: 预览项里的价格，可能为对话嵌套、单项或缺省。
 *   multiplier: 参与换算的销售倍率。
 */
function priceText(prices: ModelPrice | ChatPrices | null, multiplier: string) {
  if (!prices) return "—";
  const chat = "input_tokens" in prices ? prices as ChatPrices : null;
  if (chat) {
    const sale = chatSegments.map((segment) => salePrice(chat[segment.key], multiplier));
    return sale.map((item) => item ?? "待配置").join(" / ");
  }
  return String((prices as ModelPrice).credits_per_unit ?? "待配置");
}
