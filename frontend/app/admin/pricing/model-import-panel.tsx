"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  Check,
  CircleAlert,
  CircleSlash,
  Download,
  Loader2,
  Minus,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { ApiError, request } from "../../api";
import { json } from "../admin-ui";
import { useAdminChanges } from "../admin-changes";
import { formatCredits } from "../../credit-format";
import {
  batchSelections,
  cacheAgeText,
  fetchedAtText,
  formatDecimal,
  importActionLabels,
  importReasonText,
  importSummary,
  isManualPricingWarning,
  modelFacts,
  partialFailureText,
  previewPriceRows,
  selectable,
  selectableIds,
  sourceHealth,
  unitText,
  usdPriceText,
  type ImportApplyResult,
  type ImportApplyItem,
  type ImportPreview,
  type ImportPreviewItem,
  type ImportReason,
  type ImportSource,
  type PublicCatalog,
  type PublicModel,
} from "./model-import";
import "./model-import.css";

const root = "/site/admin/model-pricing/import";
const sourceHint = "来源：models.dev 公开目录。美元报价按 1:1 数值 × 每元积分换算，不含汇率、利润或手续费。供应商倍率不受影响。";

type Notice = { kind: "success" | "error"; text: string };

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

/**
 * 一键同步：拉取公开目录 → 预览差异 → 选择 → 确认应用。
 *
 * Args:
 *   onApplied: 应用成功后的回调，参数为可直接展示的回执文案。
 *     回执由父级持有，因为父级重新加载数据时会卸载本面板，面板内状态会丢失。
 */
export function ModelImportPanel({ onApplied }: { onApplied: (receipt: string) => void }) {
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<PublicCatalog | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [conflict, setConflict] = useState(false);
  const [query, setQuery] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  /** 管理员显式同意覆盖被检测为已手动改价的模型。 */
  const [manualAccepted, setManualAccepted] = useState(false);
  /** 应用回执中的跳过原因，便于管理员核对哪些没成功。 */
  const [appliedResult, setAppliedResult] = useState<{ applied: number; skipped: number; reasons: string[] } | null>(null);

  const pull = useCallback(async (refresh: boolean) => {
    setLoading(true); setNotice(null); setPreview(null); setConflict(false);
    setSelected(new Set());
    try {
      const data = await request<PublicCatalog>(`${root}/models.dev${refresh ? "?refresh=true" : ""}`);
      setCatalog(data);
    } catch (error: unknown) {
      setNotice({ kind: "error", text: errorText(error, "无法获取公开模型目录，请稍后重试") });
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { if (open && !catalog) void pull(false); }, [open, catalog, pull]);
  useAdminChanges(false, Boolean(busy) || loading);

  const runPreview = useCallback(async () => {
    if (!catalog) return;
    setBusy("preview"); setNotice(null); setConflict(false);
    try {
      const data = await request<ImportPreview>(`${root}/preview`, json({
        source_version: catalog.source.version, refresh: false,
      }));
      setPreview(data);
      // 默认全选所有可应用项，管理员可再取消。
      setSelected(new Set(selectableIds(data.items)));
    } catch (error: unknown) {
      setNotice({ kind: "error", text: errorText(error, "无法生成差异预览，请重试") });
      setConflict(error instanceof ApiError && error.status === 409);
    } finally { setBusy(""); }
  }, [catalog]);

  async function apply() {
    if (!preview) return;
    const items = preview.items.filter((item) => selected.has(item.model_id) && selectable(item));
    if (!items.length) { setNotice({ kind: "error", text: "请至少选择一个可同步的模型" }); return; }
    setBusy("apply"); setNotice(null); setConflict(false);
    // 覆盖被检测为「已手动改价」的模型，必须由管理员显式确认；按条目下发。
    const selections = items.map((item) => ({
      model_id: item.model_id,
      action: item.action === "new" ? "new" : "update",
      allow_manual_override: manualAccepted && isManualPricingWarning(item),
      // 更新已有模型必须带共享模型 ID 与版本，供后端做乐观锁校验。
      ...(item.action === "updated"
        ? { catalog_model_id: item.catalog_model_id ?? undefined, version: item.version ?? undefined }
        : {}),
    }));
    // 分批提交的状态必须在 try 外维护：中途失败时前面的成功结果仍需如实报告。
    const applied: ImportApplyItem[] = [];
    const skippedItems: ImportApplyItem[] = [];
    let submitted = 0;
    let lastSource: ImportSource | null = null;
    let failure: unknown = null;
    try {
      // 后端单次上限 500 条，超出必须分批，最后合并回执。
      for (const batch of batchSelections(selections)) {
        const result = await request<ImportApplyResult>(`${root}/apply`, json({
          source_version: preview.source.version,
          reference_fingerprint: preview.reference.fingerprint ?? null,
          selections: batch,
        }));
        applied.push(...(result.applied ?? []));
        skippedItems.push(...(result.skipped ?? []));
        submitted += batch.length;
        lastSource = result.source;
      }
    } catch (error: unknown) {
      failure = error;
    }

    if (!failure) {
      setAppliedResult({ applied: applied.length, skipped: skippedItems.length,
        reasons: skippedItems.map((entry) => importReasonText(entry.reason)).filter(Boolean) });
      setPreview(null);
      setSelected(new Set());
      setCatalog(null);
      setManualAccepted(false);
      // 回执交给父级展示：父级重载数据会卸载本面板。
      onApplied(`已应用 ${applied.length} 个模型${skippedItems.length ? `，跳过 ${skippedItems.length} 个` : ""}。源数据时间为 ${fetchedAtText(lastSource?.fetched_at ?? null)}。`);
      setBusy("");
      return;
    }

    setBusy("");
    /**
     * 部分成功必须说清「已成功多少、还剩多少没做」，
     * 否则管理员会以为整批失败而重复提交已经成功的部分。
     */
    const remaining = selections.length - submitted;
    const reason = errorText(failure, "应用同步失败，请重试");
    if (applied.length > 0) {
      // 已有写入：刷新目录让页面反映真实状态，并保留已提交部分的信息。
      onApplied(partialFailureText(applied.length, remaining, selections.length));
      setPreview(null);
      setSelected(new Set());
      setCatalog(null);
      setManualAccepted(false);
      setNotice({ kind: "error",
        text: `${partialFailureText(applied.length, remaining, selections.length)}${reason}` });
      return;
    }
    setNotice({ kind: "error", text: `${partialFailureText(0, remaining, selections.length)}${reason}` });
    /**
     * 409 表示套餐指纹或模型版本已变，当前选择不再可信：
     * 作废选择并要求重新预览，避免用过期版本覆盖。
     */
    if (failure instanceof ApiError && failure.status === 409) {
      setConflict(true);
      setPreview(null);
      setSelected(new Set());
      setManualAccepted(false);
    }
  }

  const items = preview?.items ?? [];
  const summary = useMemo(() => importSummary(items), [items]);
  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return items.filter((item) => {
      if (!showHidden && (item.action === "unchanged" || item.action === "skipped")) return false;
      if (!keyword) return true;
      return `${item.name ?? ""} ${item.model_id} ${item.provider_name ?? ""}`.toLowerCase().includes(keyword);
    });
  }, [items, query, showHidden]);
  const allSelected = summary.addable + summary.updatable > 0
    && selected.size >= summary.addable + summary.updatable;
  /** 已选中的手动定价警告项数量，决定是否需要额外确认。 */
  const manualCount = items.filter((item) => selected.has(item.model_id)
    && isManualPricingWarning(item)).length;

  function toggleAll() {
    // 选择集合变化即视为新的授权范围，之前的手动覆盖确认作废。
    setManualAccepted(false);
    setSelected(allSelected ? new Set() : new Set(selectableIds(items)));
  }
  function toggle(modelId: string) {
    // 同上：增删任何一项都要求重新确认是否覆盖手动定价。
    setManualAccepted(false);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(modelId)) next.delete(modelId); else next.add(modelId);
      return next;
    });
  }

  const health = catalog ? sourceHealth(catalog.source) : null;

  return <section className="pricing-section import-section" aria-labelledby="pricing-import-heading">
    <div className="pricing-section-heading">
      <div>
        <h2 id="pricing-import-heading">从公开目录同步</h2>
        <p>把 models.dev 的公开报价换算成基准积分，预览差异后选择要新增或更新的模型。手动定价不会被覆盖，供应商倍率也不变。</p>
      </div>
      {!open && <button className="primary" onClick={() => setOpen(true)}><Download size={16} />一键同步</button>}
    </div>

    {open && <div className="import-panel">
      <div className="import-toolbar">
        <button className="secondary" disabled={loading || Boolean(busy)} onClick={() => void pull(true)}>
          {loading ? <Loader2 size={16} className="spin" /> : <RefreshCw size={16} />}重新获取
        </button>
        <button className="secondary" disabled={loading || Boolean(busy)} onClick={() => { setOpen(false); setCatalog(null); setPreview(null); setNotice(null); }}>
          收起
        </button>
        <p className="import-source-hint">{sourceHint}</p>
      </div>

      {notice && (notice.kind === "success"
        ? <p className="billing-notice" role="status"><Check size={16} />{notice.text}</p>
        : <div className="admin-error" role="alert"><span>{notice.text}</span>
            {conflict && <button className="secondary" onClick={() => void runPreview()}>重新预览</button>}</div>)}

      {loading && !catalog && <div className="admin-skeleton" role="status" aria-label="正在获取公开目录">
        {Array.from({ length: 4 }, (_, index) => <span className="auth-skeleton" key={index} />)}
      </div>}

      {catalog && <>
        <SourceSummary source={catalog.source} health={health} count={catalog.models.length} />

        {catalog.source.error
          ? <div className="import-blocked" role="alert">
              <CircleAlert size={16} />
              <div><strong>暂时无法同步</strong><p>{catalog.source.error}</p></div>
            </div>
          : !preview && <div className="import-actions">
              <button className="primary" disabled={Boolean(busy)} onClick={() => void runPreview()}>
                {busy === "preview" ? <Loader2 size={16} className="spin" /> : <ArrowRight size={16} />}预览差异
              </button>
              <span>对比公开报价与当前基准价，确认后再应用。</span>
            </div>}
      </>}

      {preview && <>
        <div className="import-summary" role="status">
          <span className="import-count" data-tone="new">新增 <strong>{summary.addable}</strong></span>
          <span className="import-count" data-tone="updated">更新 <strong>{summary.updatable}</strong></span>
          <span className="import-count" data-tone="unchanged">无变化 <strong>{summary.unchanged}</strong></span>
          <span className="import-count" data-tone="skipped">不可同步 <strong>{summary.skipped}</strong></span>
        </div>

        <div className="import-controls">
          <label className="import-check"><input type="checkbox" checked={allSelected}
            disabled={summary.addable + summary.updatable === 0} onChange={toggleAll} />全选可同步项</label>
          <label className="import-search">筛选模型<input value={query} placeholder="名称或上游标识"
            onChange={(event) => setQuery(event.target.value)} /></label>
          <label className="import-check"><input type="checkbox" checked={showHidden}
            onChange={(event) => setShowHidden(event.target.checked)} />显示无变化与不可同步</label>
        </div>

        {filtered.length === 0 && <p className="pricing-empty">没有符合筛选条件的模型。</p>}

        <ul className="import-list" role="list">
          {filtered.map((item) => <ImportRow key={item.model_id} item={item}
            checked={selected.has(item.model_id)} toggle={() => toggle(item.model_id)} />)}
        </ul>

        <div className="import-confirm">
          <p>
            将应用 <strong>{selected.size}</strong> 个模型。仅写入共享模型基准积分，
            <strong>不改变</strong>任何供应商倍率、覆盖倍率或启用状态；来源{" "}
            {/* 目录版本是 sha256，窄屏必须能断行，否则会把确认区撑出容器。 */}
            <code className="import-version">{preview.source.version}</code>，
            获取于 {fetchedAtText(preview.source.fetched_at)}。
          </p>
          {manualCount > 0 && <label className="import-manual-confirm">
            <input type="checkbox" checked={manualAccepted}
              onChange={(event) => setManualAccepted(event.target.checked)} />
            <span>所选中有 <strong>{manualCount}</strong> 个模型的当前价格与上次导入结果不同，
              可能已被手动调整。我确认要用公开报价覆盖它们。</span>
          </label>}
          {appliedResult && <div className="import-result" role="status">
            <strong>已应用 {appliedResult.applied} 个模型</strong>
            {appliedResult.skipped > 0 && <span>，跳过 {appliedResult.skipped} 个
              {appliedResult.reasons.length > 0 && `（${appliedResult.reasons.join("；")}）`}</span>}
          </div>}
          <div className="import-confirm-actions">
            <button className="secondary" disabled={Boolean(busy)} onClick={() => { setPreview(null); setSelected(new Set()); }}>
              取消
            </button>
            <button className="secondary" disabled={Boolean(busy)} onClick={() => void runPreview()}>
              {busy === "preview" ? <Loader2 size={16} className="spin" /> : <RotateCcw size={16} />}重新预览
            </button>
            <button className="primary"
              disabled={Boolean(busy) || selected.size === 0 || (manualCount > 0 && !manualAccepted)}
              onClick={() => void apply()}>
              {busy === "apply" ? <Loader2 size={16} className="spin" /> : <Check size={16} />}确认应用 {selected.size} 个
            </button>
          </div>
          {manualCount > 0 && !manualAccepted && <p className="import-blocked-note">
            需先确认覆盖手动定价的模型，才能应用。</p>}
        </div>
      </>}
    </div>}
  </section>;
}

/** 来源与换算基准，始终可见，便于判断数据新鲜度。 */
function SourceSummary({ source, health, count }: {
  source: ImportSource;
  health: { tone: "error" | "warning" | "muted"; text: string } | null;
  count: number;
}) {
  const age = cacheAgeText(source.age_seconds);
  return <dl className="import-source">
    <div><dt>来源</dt><dd><a href={source.url} target="_blank" rel="noreferrer">models.dev</a></dd></div>
    <div><dt>目录版本</dt><dd title={source.version}>{source.version ? `${source.version.slice(0, 12)}…` : "—"}</dd></div>
    <div><dt>获取时间</dt><dd>{fetchedAtText(source.fetched_at)}{age && <small className="import-age">（{age}）</small>}</dd></div>
    <div><dt>公开模型</dt><dd>{count} 个</dd></div>
    <div><dt>数据状态</dt><dd className="import-health" data-tone={health?.tone ?? "muted"}>{health?.text ?? "—"}</dd></div>
    <div className="import-source-wide"><dt>换算</dt><dd>美元、人民币报价均按 1:1 数值 × 每元积分；无汇率、利润或手续费。</dd></div>
  </dl>;
}

/** 单条差异：动作、原因、模型信息和前后价格。 */
function ImportRow({ item, checked, toggle }: {
  item: ImportPreviewItem;
  checked: boolean;
  toggle: () => void;
}) {
  const canSelect = selectable(item);
  const rows = previewPriceRows(item);
  const facts = modelFacts(item);
  const reason = importReasonText(item.reason);
  const warning = isManualPricingWarning(item);
  return <li className="import-row" data-action={item.action}>
    <label className="import-row-check">
      <input type="checkbox" checked={checked} disabled={!canSelect} onChange={toggle}
        aria-label={`${importActionLabels[item.action]}${item.name ?? item.model_id}`} />
      {canSelect ? null : item.action === "unchanged"
        ? <Minus size={15} aria-hidden="true" />
        : <CircleSlash size={15} aria-hidden="true" />}
    </label>
    <div className="import-row-main">
      <div className="import-row-head">
        <strong>{item.name ?? item.model_id}</strong>
        <span className="import-action" data-action={item.action}>{importActionLabels[item.action]}</span>
        {item.provider_name && <small>{item.provider_name}</small>}
      </div>
      {/* 复合键含供应商前缀；上游原始 ID 单独展示，便于对照公开目录。 */}
      <code className="import-row-id" title={item.model_id}>
        上游标识 {item.source_model_id ?? item.model_id}
        {item.provider_id && <span className="import-row-provider"> · {item.provider_id}</span>}
      </code>
      {/* 能力与上下文用于核对换算到的是同一个模型，而不是同名但能力不同的条目。 */}
      {facts.length > 0 && <p className="import-row-facts">{facts.join(" · ")}</p>}
      {reason && <p className="import-row-reason" data-warning={warning}>
        <CircleAlert size={13} aria-hidden="true" />{reason}</p>}
    </div>
    {/* 不可同步的行不会被写入，展示价格会让人误以为是目录缺数据而非按分档/精度跳过。 */}
    {item.action === "skipped" ? null : <dl className="import-row-prices">
      {rows.map((row) => <div key={row.capability} data-changed={row.changed}
        data-unit-changed={row.unitChanged}>
        <dt>{row.label}</dt>
        <dd>
          {row.before === null
            /* 新增模型没有原价，直接给新价，不画“— →”误导成变更。 */
            ? (row.after === null
                /* 无变化的行原本就没这一项，说明保持现状而不是“目录缺数据”。 */
                ? <span className="import-price import-price-missing">
                    {item.action === "unchanged" ? "保持现状" : "目录未提供"}</span>
                : <>
                    <span className="import-price import-price-after">{formatCredits(row.after)}</span>
                    <small>{unitText(row.afterUnitSize)}</small>
                  </>)
            : <>
              <span className={row.changed ? "import-price import-price-before" : "import-price"}>
                {formatCredits(row.before)}</span>
              {row.changed && <ArrowRight size={13} aria-hidden="true" />}
              {row.changed && (row.after === null
                ? <span className="import-price import-price-missing">不再写入</span>
                : <span className="import-price import-price-after">{formatCredits(row.after)}</span>)}
            </>}
          {/* 前后单位不同时必须分别标注，否则同一数字会被误读成不同量级。 */}
          {row.unitChanged
            ? <small className="import-unit-split">
                原 {unitText(row.beforeUnitSize)} → 新 {unitText(row.afterUnitSize)}
              </small>
            : <small>{unitText(row.unitSize)}</small>}
        </dd>
      </div>)}
    </dl>}
  </li>;
}

/** 目录浏览（未预览时）用的报价列表，便于管理员核对原始美元报价。 */
export function PublicModelList({ models }: { models: PublicModel[] }) {
  return <ul className="import-list" role="list">
    {models.slice(0, 50).map((model) => <li className="import-row" key={`${model.provider_id}/${model.id}`} data-action="unchanged">
      <div className="import-row-main">
        <div className="import-row-head"><strong>{model.name}</strong><small>{model.provider_name}</small></div>
        <code className="import-row-id">{model.id}</code>
      </div>
      <dl className="import-row-prices">
        <div><dt>输入</dt><dd><span className="import-price">{usdPriceText(model.prices?.input)}</span></dd></div>
        <div><dt>输出</dt><dd><span className="import-price">{usdPriceText(model.prices?.output)}</span></dd></div>
        <div><dt>缓存读取</dt><dd><span className="import-price">{usdPriceText(model.prices?.cache_read)}</span></dd></div>
      </dl>
    </li>)}
  </ul>;
}
