"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { ApiError, request } from "../../../lib/http/api";
import { json, Pagination, useAdminResource } from "../../admin/admin-ui";
import { Dialog } from "../../../components/ui/dialog";
import { SearchInput } from "../../../components/ui/search-input";
import { MODEL_CAPABILITIES, type CatalogModel, type ModelCapability } from "../../../lib/unified-models";
import { capabilityLabels } from "../unified-types";
import { modelKeyError, parameterRows } from "./model-parameters";
import {
  applyRequest, directoryPath, emptyImportSelection, newModelImportSelection, priceImportNextStep, priceIssueText, priceRows, priceUpdateState,
  publicImportEndpoint, publicPageSize, publicReceipt,
  type ImportSelection, type PreviewRequest, type PublicApplyResult, type PublicPage, type PublicPreview, type PublicSource,
} from "./public-model-catalog";
import "./public-model-catalog.css";

type SharedProps = {
  onClose: () => void;
  onSuccess: (model: CatalogModel, message: string) => void;
  restoreFocusSelector?: string;
};
type Props = SharedProps & (
  | { mode: "add"; initialQuery?: string; onManual?: () => void }
  | { mode: "parameters" | "prices"; model: CatalogModel }
);

const searchSelector = "[data-public-model-search]";
const reviewSelector = "[data-public-model-review]";

export function PublicModelDialog(props: Props) {
  const { mode } = props;
  const model = mode === "add" ? null : props.model;
  const sources = model?.sources?.filter((source) => source.source === "models.dev") ?? [];
  const [sourceKey, setSourceKey] = useState(sources[0]?.source_key ?? "");
  const [query, setQuery] = useState(mode === "add" ? props.initialQuery ?? "" : "");
  const [search, setSearch] = useState(query.trim());
  const [providerQuery, setProviderQuery] = useState("");
  const [provider, setProvider] = useState("");
  const [capability, setCapability] = useState<ModelCapability | "">("");
  const [page, setPage] = useState(1);
  const [target, setTarget] = useState<PreviewRequest | null>(() => model ? {
    source_key: sources[0]?.source_key, catalog_model_id: model.id, refresh: true,
  } : null);
  const directory = useAdminResource<PublicPage>(mode === "add" && !target ? directoryPath(search, page, provider, capability) : null);
  const [preview, setPreview] = useState<PublicPreview | null>(null);
  const [publicSources, setPublicSources] = useState<PublicSource[]>([]);
  const [previewError, setPreviewError] = useState("");
  const [applyError, setApplyError] = useState("");
  const [stale, setStale] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [revision, setRevision] = useState<ImportSelection>(emptyImportSelection);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const review = useRef<HTMLHeadingElement>(null);
  const returnToResults = useRef(false);

  useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    void request<PublicPreview>(`${publicImportEndpoint}/preview`, { ...json(target), signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setRevision(newModelImportSelection(data, mode));
        setPreview(data);
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted) setPreviewError(errorText(caught, "无法预览，请重试"));
      });
    review.current?.focus();
    return () => controller.abort();
  }, [attempt, mode, target]);

  useEffect(() => {
    if (!target && returnToResults.current) {
      returnToResults.current = false;
      document.querySelector<HTMLInputElement>(searchSelector)?.focus();
    }
  }, [target]);

  function showPreview(next: PreviewRequest | null) {
    setPreview(null); setPreviewError(""); setApplyError(""); setStale(false);
    setRevision(emptyImportSelection); setKey("");
    setTarget(next);
  }

  function retry() {
    showPreview(target);
    setAttempt((value) => value + 1);
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    const next = query.trim();
    const nextProvider = providerQuery.trim();
    if (next === search && nextProvider === provider && page === 1) void directory.reload();
    else { setSearch(next); setProvider(nextProvider); setPage(1); }
  }

  async function confirm(selected: ImportSelection) {
    if (inFlight.current || !preview || !target || stale || preview.resolution === "ambiguous") return;
    inFlight.current = true; setBusy(true); setApplyError("");
    try {
      if (mode === "add" && preview.model && preview.item.catalog_model_id === preview.model.id) {
        props.onSuccess(preview.model, publicReceipt.unchanged);
        return;
      }
      const result = await request<PublicApplyResult>(`${publicImportEndpoint}/apply`, json(applyRequest(preview, target, mode, selected)));
      props.onSuccess(result.model, publicReceipt[result.action]);
    } catch (caught) {
      const code = errorCode(caught);
      setStale(code === "stale_preview" || code === "identity_conflict" || code === "duplicate_model_key"
        || code === "source_unavailable" || code === "reference_unavailable" || code === "price_unavailable");
      setApplyError(errorText(caught, "操作失败，请重试"));
    } finally { inFlight.current = false; setBusy(false); }
  }

  const title = mode === "add" ? "从公开目录添加" : mode === "parameters" ? "从公开目录更新参数" : "从公开目录更新价格";
  const allowImport = mode !== "add" || preview?.resolution === "new";
  const parameters = preview ? parameterRows(preview.parameters).filter((row) => row.changed || row.manual) : [];
  const prices = preview ? priceRows(preview.pricing, preview.item.prices) : [];
  const issues = preview ? priceIssueText(preview.pricing.issues) : [];
  const defaults = preview ? newModelImportSelection(preview, mode) : emptyImportSelection;
  const parameterAvailable = mode === "add" ? defaults.parameters : !!preview?.parameters.available && parameters.some((row) => row.changed);
  const priceState = preview ? priceUpdateState(preview.pricing, prices, revision.allowPrices) : "unavailable";
  const priceAvailable = mode === "add" ? defaults.prices : priceState === "ready" || priceState === "protected";
  const priceUnavailable = priceState === "unavailable" || (mode === "add" && !priceAvailable);
  const hasContextTiers = prices.some((row) => row.tiers.length > 0);
  const parameterSelected = mode === "parameters" ? parameterAvailable : revision.parameters;
  const priceSelected = mode === "prices" ? priceAvailable : revision.prices;
  const selected = { ...revision, parameters: parameterSelected, prices: priceSelected };
  const switchParameterSelection = (checked: boolean) => setRevision((value) => ({ ...value, parameters: checked, allowParameters: false }));
  const switchPriceSelection = (checked: boolean) => setRevision((value) => ({ ...value, prices: checked, allowPrices: false }));
  const manualParameters = parameters.filter((row) => row.manual).map((row) => row.label).join("、");
  const manualPrices = prices.filter((row) => row.manual && row.changed).map((row) => row.label).join("、");
  const invalidConfirmation = busy || stale
    || (mode === "parameters" && (!parameterSelected || !parameters.some((row) => row.changed && (!row.manual || revision.allowParameters))
      || (Object.keys(preview?.parameters.issues ?? {}).length > 0 && !revision.allowParameters)))
    || (mode === "prices" && priceState !== "ready");

  return <Dialog title={title} wide busy={busy} onClose={props.onClose}
    restoreFocusSelector={props.restoreFocusSelector} initialFocusSelector={mode === "add" ? searchSelector : reviewSelector}>
    <div className="public-model-dialog" aria-busy={busy || Boolean(target && !preview && !previewError)}>
      {mode === "add" && !target && <>
        <form className="public-model-search" onSubmit={submitSearch}>
          <SearchInput label="搜索公开模型" placeholder="模型名称、ID 或供应商" value={query}
            data-public-model-search maxLength={200} onChange={(event) => setQuery(event.target.value)}
            onClear={() => { setQuery(""); setSearch(""); setPage(1); }} />
          <button type="submit" className="secondary">搜索</button>
          <div className="public-model-filters">
            <label className="unified-field">厂商
              <input value={providerQuery} maxLength={120} placeholder="厂商名称或 ID"
                onChange={(event) => setProviderQuery(event.target.value)} />
            </label>
            <label className="unified-field">能力
              <select value={capability} onChange={(event) => {
                setCapability(event.target.value as ModelCapability | "");
                setSearch(query.trim()); setProvider(providerQuery.trim()); setPage(1);
              }}>
                <option value="">全部能力</option>
                {MODEL_CAPABILITIES.map((value) => <option key={value} value={value}>{capabilityLabels[value]}</option>)}
              </select>
            </label>
          </div>
        </form>
        {directory.loading ? <p role="status">正在查询公开目录…</p>
          : directory.error ? <div className="admin-error" role="alert">
            <span>{directory.errorStatus === 403 ? "你没有查询公开模型的权限" : "无法获取公开目录，请重试"}</span>
            <button type="button" className="secondary" onClick={() => void directory.reload()}>重试</button>
          </div> : directory.data && <>
            {directory.data.source.stale && <p role="status">公开目录暂未更新，正在显示上次取得的结果。</p>}
            {directory.data.items.length ? <ul className="public-model-results" aria-label="公开模型搜索结果">
              {directory.data.items.map((item) => <li key={item.source_key}>
                <div><strong>{item.name}</strong><small>{item.provider_name} · {item.source_model_id}
                  {item.sources && item.sources.length > 1 ? ` · ${item.sources.length} 个来源` : ""}</small>
                  {item.capabilities && item.capabilities.length > 0 && <small>{item.capabilities.map((value) => capabilityLabels[value]).join("、")}</small>}
                </div>
                <button type="button" className="secondary" aria-label={`${item.catalog_model_id ? "查看已添加模型" : "选择模型"} ${item.name}（${item.provider_name}）`}
                  onClick={() => { setPublicSources(item.sources ?? []); showPreview({ source_key: item.source_key }); }}>
                  {item.catalog_model_id ? "已添加 · 查看" : "选择"}
                </button>
              </li>)}
            </ul> : <p role="status">没有找到符合条件的模型，可修改关键词或筛选条件。</p>}
            {directory.data.total > publicPageSize && <Pagination total={directory.data.total} page={page} pageSize={publicPageSize} change={setPage} />}
          </>}
        <div className="public-model-actions">
          {props.onManual && <button type="button" className="secondary" onClick={props.onManual}>手动添加</button>}
          <button type="button" className="secondary" onClick={props.onClose}>取消</button>
        </div>
      </>}

      {target && <>
        {mode === "add" && <button type="button" className="secondary public-model-back" disabled={busy}
          onClick={() => { returnToResults.current = true; showPreview(null); }}>返回搜索结果</button>}
        {mode === "add" && publicSources.length > 1 && <label className="unified-field">公开来源
          <select value={target.source_key} disabled={busy} onChange={(event) => showPreview({ source_key: event.target.value })}>
            {publicSources.map((source) => <option key={source.source_key} value={source.source_key}>
              {source.provider_name} · {source.source_model_id}
            </option>)}
          </select>
        </label>}
        {model && sources.length > 1 && <label className="unified-field">公开来源
          <select value={sourceKey} disabled={busy} onChange={(event) => {
            const source_key = event.target.value;
            setSourceKey(source_key);
            showPreview({ source_key, catalog_model_id: model.id, refresh: true });
          }}>{sources.map((source) => <option key={source.source_key}>{source.source_key}</option>)}</select>
        </label>}
        <h3 ref={review} tabIndex={-1} data-public-model-review>{preview?.item.name ?? "公开目录预览"}</h3>
        {!preview && !previewError && <p role="status">正在获取模型预览…</p>}
        {previewError && <div className="admin-error" role="alert"><span>{previewError}</span>
          <button type="button" className="secondary" onClick={retry}>重新预览</button></div>}
        {preview && <>
          <p>{preview.item.provider_name} · {preview.item.source_model_id}</p>
          {preview.source.stale && <p role="status">当前预览来自上次取得的目录数据。</p>}
          {preview.resolution === "ambiguous" ? <div className="public-model-choices">
            <p role="status">发现多个可能对应的标准模型。选择要沿用的模型，或用不同的模型 ID 添加。</p>
            {preview.candidates.map((candidate) => <button type="button" className="secondary" key={candidate.id}
              onClick={() => showPreview({ ...target, model_key: undefined, catalog_model_id: candidate.id })}>
              沿用 {candidate.name}（{candidate.model_key}）
            </button>)}
            <label className="unified-field">使用不同的模型 ID
              <input value={key} maxLength={200} onChange={(event) => setKey(event.target.value)} />
            </label>
            <button type="button" className="secondary" disabled={Boolean(modelKeyError(key.trim()))}
              onClick={() => showPreview({ ...target, catalog_model_id: undefined, model_key: key.trim() })}>预览新模型</button>
          </div> : <>
            <p>标准模型 ID：<strong>{preview.model?.model_key ?? target.model_key ?? preview.item.model_key}</strong></p>
            {mode === "add" && preview.resolution === "existing" && <p>
              将沿用「{preview.model?.name}」，不创建新模型，不改动已有参数或价格。</p>}
            {allowImport && mode !== "prices" && <section className="public-model-group" aria-label="公开参数">
              <h4>模型参数</h4>
              {mode === "add" && !!preview.item.capabilities?.length && <p>
                公开能力：{preview.item.capabilities.map((value) => capabilityLabels[value]).join("、")}</p>}
              {parameters.length > 0 && <Comparison rows={parameters} preserveManual={!revision.allowParameters} />}
              {Object.keys(preview.parameters.issues ?? {}).length > 0 && <p>公开参数与保留的手动上限不兼容。请核对差异，或手动调整后重试。</p>}
              {!parameterAvailable && <p>没有可更新的公开参数。</p>}
              {mode === "add" && <Choice checked={parameterSelected} disabled={busy || !parameterAvailable}
                onChange={switchParameterSelection}>同时写入公开参数</Choice>}
              {parameterSelected && manualParameters && <><p>默认保留手动设置。</p>
                <Choice checked={revision.allowParameters} disabled={busy}
                  onChange={(checked) => setRevision((value) => ({ ...value, allowParameters: checked }))}>
                  覆盖手动设置：{manualParameters}</Choice></>}
            </section>}
            {allowImport && mode !== "parameters" && <section className="public-model-group" aria-label="公开价格">
              <h4>基准售价</h4>
              {hasContextTiers && <p>按每次调用的实际输入 Token（含缓存）选择整次调用的档位；只有超过阈值才使用对应档价。</p>}
              <Comparison rows={prices} preserveManual={!revision.allowPrices} />
              {preview.reference && <p>按每元 {preview.reference.credits_per_cny} 积分折算，公开美元报价按 1:1 折算为人民币。</p>}
              {issues.length > 0 && <ul>{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>}
              {priceUnavailable ? <>
                <p>{issues.length === 0 ? "此来源没有可换算的输入和输出基准售价。" : ""}{priceImportNextStep(preview.pricing.issues,
                  (mode === "add" ? publicSources.length : sources.length) > 1)}</p>
                {preview.pricing.issues.reference === "reference_unavailable" && <div className="public-model-recovery">
                  <Link href="/admin/payments" target="_blank" rel="noopener noreferrer"
                    className="secondary public-model-next-step">去配置充值档位</Link>
                  {!stale && <button className="secondary" type="button" disabled={busy} onClick={retry}>重新预览</button>}
                </div>}
              </> : priceState === "unchanged" ? <p>当前基准售价和上下文分档与本次换算结果一致，无需更新。</p>
                : priceState === "protected" ? <p>本次差异仅涉及手动定价。勾选覆盖后才能更新这些价格。</p>
                  : <p>更新仅影响后续计费，不改历史账单、销售倍率和独立成本价。</p>}
              {mode === "add" && <Choice checked={priceSelected} disabled={busy || !priceAvailable}
                onChange={switchPriceSelection}>同时写入公开价格</Choice>}
              {priceSelected && manualPrices && <><p>默认保留手动定价。</p>
                <Choice checked={revision.allowPrices} disabled={busy}
                  onChange={(checked) => setRevision((value) => ({ ...value, allowPrices: checked }))}>
                  覆盖手动定价：{manualPrices}</Choice></>}
            </section>}
            {applyError && <div className="admin-error" role="alert"><span>{applyError}</span>
              {stale && <button type="button" className="secondary" onClick={retry}>重新预览</button>}
            </div>}
            <div className="public-model-actions">
              <button className="secondary" type="button" disabled={busy} onClick={props.onClose}>取消</button>
              <button className="primary" type="button" disabled={invalidConfirmation} onClick={() => void confirm(selected)}>
                {busy ? "正在保存…" : mode === "parameters" ? "更新参数" : mode === "prices" ? "更新价格"
                  : preview.resolution === "new" ? "确认添加" : "使用已有模型"}
              </button>
            </div>
          </>}
        </>}
      </>}
    </div>
  </Dialog>;
}

function Choice({ checked, disabled, children, onChange }: {
  checked: boolean; disabled: boolean; children: React.ReactNode; onChange: (checked: boolean) => void;
}) {
  return <label className="public-model-choice"><input type="checkbox" checked={checked} disabled={disabled}
    onChange={(event) => onChange(event.target.checked)} />{children}</label>;
}

type ContextTierRows = ReturnType<typeof priceRows>[number]["tiers"];

function Comparison({ rows, preserveManual }: {
  rows: { key: string; label: string; before: string; after: string; manual: boolean; sourcePrice?: string; tiers?: ContextTierRows }[];
  preserveManual: boolean;
}) {
  return <dl className="public-model-comparison">
    {rows.map((row) => {
      const protectedPrice = row.manual && preserveManual;
      return <div key={row.key}>
        <dt>{row.label}{row.manual && <small>手动维护</small>}</dt>
        <dd>
          {row.tiers && row.tiers.length > 0 && <strong>基础档</strong>}
          {row.sourcePrice && <span>公开美元报价：{row.sourcePrice}</span>}
          <span>当前：{row.before}</span><span>{protectedPrice ? "保留当前值（公开值："
            : row.sourcePrice ? "基准价预览：" : "公开目录预览："}
          {row.after}{protectedPrice ? "）" : ""}</span>
          {row.tiers && row.tiers.length > 0 && <dl className="public-model-context-tiers">
            {row.tiers.map((tier) => <div key={tier.threshold}>
              <dt>上下文超过 {tier.threshold.toLocaleString("zh-CN")} Token
                {tier.change && <small>{tier.change === "added" ? "新增档位" : tier.change === "removed" ? "移除档位" : "档价有变"}</small>}</dt>
              <dd><span>公开美元报价：{tier.sourcePrice}</span><span>当前：{tier.before}</span>
                <span>{protectedPrice && tier.change ? `保留当前档位（公开预览：${tier.after}）` : `基准价预览：${tier.after}`}</span>
              </dd>
            </div>)}
          </dl>}
        </dd>
      </div>;
    })}
  </dl>;
}

function errorCode(caught: unknown) {
  const detail = caught instanceof ApiError ? caught.detail : null;
  return detail && typeof detail === "object" && "code" in detail ? detail.code : null;
}

function errorText(caught: unknown, fallback: string) {
  switch (errorCode(caught)) {
    case "source_unavailable": return "公开目录暂不可用，请稍后重试。";
    case "source_not_found": return "公开目录已找不到这个模型，可换一个来源后重试。";
    case "stale_preview": return "模型或目录已发生变化，请重新预览后确认。";
    case "identity_conflict": return "模型归属已发生变化，请重新核对。";
    case "duplicate_model_key": return "这个模型 ID 已存在，请重新预览或选择其他模型 ID。";
    case "manual_parameters": return "该模型有手动设置的参数，确认覆盖后才能更新。";
    case "parameter_conflict": return "公开参数与现有上限不兼容。请核对预览或手动修改上限。";
    case "manual_pricing": return "该模型有手动设置的价格，确认覆盖后才能更新。";
    case "reference_unavailable": return "充值参考档位已不可用。请配置充值档位后重新预览。";
    case "price_unavailable": return "公开报价已无法应用，请重新预览以查看原因，或手动定价。";
    default: return caught instanceof ApiError && caught.status === 403 ? "你没有操作公开模型的权限。" : fallback;
  }
}
