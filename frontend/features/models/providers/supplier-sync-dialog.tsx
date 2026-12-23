import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Loader2 } from "lucide-react";
import { AdminLoad } from "../../admin/admin-ui";
import { Dialog } from "../../../components/ui/dialog";
import {
  applySupplierModels,
  isVersionConflict,
  previewSupplierModels,
  type CatalogModel,
  type SupplierCandidate,
  type SupplierSyncApplyResult,
  type SupplierSyncPreview,
} from "../../../lib/unified-models";
import { conflictLabel, matchSourceLabel, type SupplierConnection } from "./supplier-types";
import {
  actionOptions,
  buildSyncPlan,
  initialRows,
  multiplierField,
  planSummary,
  previewCounts,
  restoreSyncSelection,
  type SyncRow,
} from "./supplier-sync-plan";
import { chatInputsText, lineChatProtocol, previewChatInputs } from "./supplier-inputs";
import type { ChatProtocol } from "../model-types";
import { StandardModelSelect } from "./standard-model-select";

/**
 * 发现并同步上游模型。
 *
 * 预览是只读的，令牌绑定当时的候选与连接版本；提交时必须带回同一令牌，
 * 否则说明上游列表或映射已变化，需要重新预览后再决定。
 */
export function SyncDialog({ connection, catalog, returnUpstream, returnModelId, openCatalog, close, done }: {
  connection: SupplierConnection;
  catalog: ReadonlyMap<string, CatalogModel>;
  returnUpstream: string;
  returnModelId: string;
  openCatalog: (upstream: string) => void;
  close: () => void;
  done: (message: string) => Promise<void>;
}) {
  const [preview, setPreview] = useState<SupplierSyncPreview | null>(null);
  const [rows, setRows] = useState<SyncRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [result, setResult] = useState<SupplierSyncApplyResult | null>(null);
  const [rowErrors, setRowErrors] = useState<{ upstream_model: string; message: string }[]>([]);
  const [epoch, setEpoch] = useState(0);
  const modelIds = useMemo(() => new Set(catalog.keys()), [catalog]);
  const candidateById = useMemo(() => new Map(preview?.candidates.map((candidate) => [candidate.upstream_model, candidate])), [preview]);

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(""); setConflict(false); setPreview(null); setRows([]); setResult(null); setRowErrors([]);
    previewSupplierModels(connection.id, connection.version)
      .then((data) => {
        if (!alive) return;
        setPreview(data);
        setRows(restoreSyncSelection(initialRows(data), returnUpstream, returnModelId, modelIds));
      })
      .catch((caught: unknown) => {
        if (!alive) return;
        setError(caught instanceof Error ? caught.message : "未能获取上游模型列表");
        setConflict(isVersionConflict(caught));
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [connection.id, connection.version, epoch, returnUpstream, returnModelId, modelIds]);

  const summary = planSummary(rows);
  const counts = preview ? previewCounts(preview) : null;

  function patch(index: number, values: Partial<SyncRow>) {
    setRows((current) => current.map((row, i) => i === index ? { ...row, ...values } : row));
    setRowErrors([]);
  }

  async function apply() {
    if (!preview) return;
    const plan = buildSyncPlan(rows, modelIds);
    if (plan.errors.length) { setRowErrors(plan.errors); return; }
    setBusy(true); setError(""); setConflict(false);
    try {
      const applied = await applySupplierModels(connection.id, {
        version: preview.connection_version,
        preview_token: preview.preview_token,
        selections: plan.selections,
      });
      setResult(applied);
      const parts = [
        applied.created.length ? `新建 ${applied.created.length} 个映射` : "",
        applied.updated.length ? `更新 ${applied.updated.length} 个映射` : "",
        applied.ignored.length ? `忽略 ${applied.ignored.length} 个` : "",
        applied.conflicts.length ? `${applied.conflicts.length} 项未应用` : "",
      ].filter(Boolean);
      if (!applied.conflicts.length) await done(`同步完成：${parts.join("，") || "无变化"}`);
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "同步失败，请重试");
      setConflict(isVersionConflict(caught));
    } finally { setBusy(false); }
  }

  return <Dialog title="发现并同步上游模型" wide busy={busy} onClose={close}>
    <div className="supplier-dialog">
      <ol className="supplier-steps" aria-label="同步步骤">
        <li aria-current="step">1 发现上游模型</li>
        <li>2 逐项确认处理方式</li>
        <li>3 应用选择</li>
      </ol>

      {error && <div className="admin-error" role="alert"><span>{error}</span>
        {conflict && <button type="button" className="secondary" disabled={busy}
          onClick={() => setEpoch((value) => value + 1)}>重新预览</button>}</div>}
      {busy && <p className="billing-muted" role="status"><Loader2 size={15} className="spin" />正在应用选择</p>}
      {rowErrors.length > 0 && <ul className="supplier-error-list" role="alert">
        {rowErrors.map((item, index) => <li key={`${item.upstream_model}-${index}`}>
          {item.upstream_model ? `${item.upstream_model}：` : ""}{item.message}
        </li>)}
      </ul>}

      <AdminLoad loading={loading} error="" retry={() => setEpoch((value) => value + 1)}>
        {result ? <SyncResult result={result}
          close={() => void done(`同步完成：新建 ${result.created.length} 个映射，更新 ${result.updated.length} 个映射，${result.conflicts.length} 项未应用`)} /> : preview && <>
          <div className="supplier-sync-summary">
            <span><strong>{counts!.match}</strong> 有精确匹配</span>
            <span><strong>{counts!.ambiguous}</strong> 需要人工确认</span>
            <span><strong>{counts!.unmatched}</strong> 未匹配</span>
            <span><strong>{counts!.existing}</strong> 已绑定</span>
            <span><strong>{counts!.removals}</strong> 上游已移除</span>
          </div>
          <p className="billing-muted">
            仅应用明确选择的处理。上游已移除的映射只能停用或暂不处理。
            新建的映射默认停用，需要单独启用。
          </p>
          {returnModelId && !rows.some((row) => row.upstream_model === returnUpstream && row.kind === "unbound")
            && <p className="billing-muted" role="status">返回后未找到可绑定的上游模型 ID「{returnUpstream}」。如供应商仍支持它，可关闭后手动添加。</p>}

          {rows.length === 0 && <p className="admin-empty">上游没有返回任何模型，可关闭后手动添加。</p>}
          {rows.length > 0 && <div className="supplier-sync-list">
            {rows.map((row, index) => {
              const candidate = candidateById.get(row.upstream_model);
              return <SyncRowEditor key={`${row.upstream_model}-${index}`} row={row} candidate={candidate}
                catalog={catalog} protocol={lineChatProtocol(connection.api_protocol)}
                openCatalog={() => openCatalog(row.upstream_model)} disabled={busy}
                change={(values) => patch(index, values)} />;
            })}
          </div>}

          <div className="supplier-dialog-footer">
            <span className="billing-muted" style={{ marginRight: "auto" }}>
              已选择 {summary.total} 项：绑定 {summary.bind}、更新 {summary.update}、停用 {summary.disable}
            </span>
            <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
            <button type="button" className="primary" disabled={busy || summary.total === 0} onClick={() => void apply()}>
              {busy ? <Loader2 size={16} className="spin" /> : <ArrowRight size={16} />}应用选择
            </button>
          </div>
        </>}
      </AdminLoad>
    </div>
  </Dialog>;
}

/** 单条候选的确认控件：处理方式、标准模型、优先级与成本倍率。 */
function SyncRowEditor({ row, candidate, catalog, protocol, openCatalog, disabled, change }: {
  row: SyncRow; candidate: SupplierCandidate | undefined;
  catalog: ReadonlyMap<string, CatalogModel>; openCatalog: () => void;
  protocol: ChatProtocol;
  disabled: boolean; change: (values: Partial<SyncRow>) => void;
}) {
  const options = actionOptions(row.kind);
  const active = row.action !== "skip";
  const selected = catalog.get(row.model_id);
  return <div className="supplier-sync-row" data-active={active ? "true" : "false"}>
    <div className="supplier-sync-identity">
      <strong>上游模型 ID：{row.upstream_model}</strong>
      {row.kind === "removed"
        ? <small>上游已不再返回此模型；可直接停用以避免继续被路由选中。</small>
        : <small>
            {candidate?.action === "ambiguous"
              ? `存在 ${candidate.matches.length} 个候选标准模型，必须人工指定，系统不会按同名猜测。`
              : candidate?.action === "existing"
                ? `已绑定标准模型「${candidate.matches.find((match) => match.match === "confirmed_alias")?.name ?? ""}」。`
                : candidate?.action === "match"
                  ? "找到精确匹配，请确认要绑定的标准模型。"
                  : "未匹配，可选择已有的标准模型。"}
          </small>}
      {candidate && candidate.matches.length > 0 && <div className="supplier-chips">
        {candidate.matches.map((match) => <span className="supplier-chip" data-tone="muted" key={`${match.model_id}-${match.match}`}>
          {match.name}（{catalog.get(match.model_id)?.model_key ?? "未找到标准模型 ID"}） · {matchSourceLabel(match.match)}
        </span>)}
      </div>}
      {row.kind === "unbound" && !selected && (candidate?.action === "unmatched" || row.action === "bind")
        && <div className="supplier-footer-actions">
          <button type="button" className="secondary" disabled={disabled} onClick={openCatalog}>去添加标准模型</button>
        </div>}
    </div>

    <div className="supplier-sync-controls">
      <label className="supplier-field">处理方式
        <select value={row.action} disabled={disabled}
          onChange={(event) => change({ action: event.target.value as SyncRow["action"] })}>
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      {row.action === "bind" && <StandardModelSelect models={catalog.values()} value={selected?.id ?? ""}
        suggested={candidate?.matches.map((match) => match.model_id)} disabled={disabled}
        change={(model_id) => change({ model_id })} />}
      {row.action === "bind" && selected?.capabilities.includes("chat") && <small className="supplier-field-hint">
        保存后预计支持的对话输入：{chatInputsText(previewChatInputs({ standard: selected.technical_parameters ?? {},
          line: {}, protocol, canonicalModelId: selected.canonical_model_id }))}。可在配置中收窄。
      </small>}
    </div>

    <div className="supplier-sync-controls">
      {(row.action === "bind" || row.action === "update") && <>
        <label className="supplier-field">优先级
          <input inputMode="numeric" value={row.priority} disabled={disabled} placeholder="保持当前（默认 100）"
            onChange={(event) => change({ priority: event.target.value })} />
        </label>
        <label className="supplier-field">成本倍率
          <select value={row.multiplierMode} disabled={disabled}
            onChange={(event) => change({ multiplierMode: event.target.value as SyncRow["multiplierMode"] })}>
            <option value="keep">保持当前</option>
            <option value="inherit">继承连接默认</option>
            <option value="custom">自定义</option>
          </select>
        </label>
        {row.multiplierMode === "custom" && <label className="supplier-field"
          data-invalid={Boolean(multiplierField(row).error)}>倍率数值
          <input inputMode="decimal" maxLength={12} value={row.multiplier} disabled={disabled}
            placeholder="例如 0.8" onChange={(event) => change({ multiplier: event.target.value })} />
          {multiplierField(row).error && <span className="supplier-field-hint" style={{ color: "var(--danger)" }}>
            {multiplierField(row).error}
          </span>}
        </label>}
        <label className="supplier-field">启用状态
          <select value={row.enableMode} disabled={disabled}
            onChange={(event) => change({ enableMode: event.target.value as SyncRow["enableMode"] })}>
            <option value="keep">{row.action === "bind" ? "默认停用" : "保持当前"}</option>
            <option value="on">启用</option>
            <option value="off">停用</option>
          </select>
        </label>
      </>}
    </div>

  </div>;
}

/** 同步结果回执：逐类列出新建、更新、忽略与未应用原因。 */
function SyncResult({ result, close }: { result: SupplierSyncApplyResult; close: () => void }) {
  return <>
    <div className="supplier-confirm">
      <strong>同步已应用</strong>
      <ul>
        <li>新建 {result.created.length} 个映射{result.created.length ? `：${result.created.map((item) => item.upstream_model).join("、")}` : ""}</li>
        <li>更新 {result.updated.length} 个映射{result.updated.length ? `：${result.updated.map((item) => item.upstream_model).join("、")}` : ""}</li>
        <li>忽略 {result.ignored.length} 个{result.ignored.length ? `：${result.ignored.join("、")}` : ""}</li>
      </ul>
    </div>
    {result.conflicts.length > 0 && <>
      <p className="billing-muted">以下项目没有应用，需要你处理后重新预览：</p>
      <ul className="supplier-error-list">
        {result.conflicts.map((item) => <li key={item.upstream_model}>
          {item.upstream_model}：{conflictLabel(item.reason)}
        </li>)}
      </ul>
    </>}
    <div className="supplier-dialog-footer">
      <button type="button" className="primary" onClick={close}>完成</button>
    </div>
  </>;
}
