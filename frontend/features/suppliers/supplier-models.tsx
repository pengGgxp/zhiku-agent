"use client";

// 供应商上游模型（#175）：发现同步、手动添加、映射编辑与能力诊断。
//
// 事实边界（与 backend/app/model_catalog 一致）：
// - 发现只读取上游模型列表，不调用任何模型；同步只应用管理员勾选的行。
// - 上游已下架的映射不会被自动删除，只能由管理员停用或移除。
// - 歧义候选必须人工指定标准模型，不按同名推测。
// - 映射写入是整体覆盖，必须带回读到的连接版本、协议与图片/思考配置。
// - 能力测试会真实调用一次上游，可能产生费用；只在管理员显式确认后发出，
//   并固定 request_id 以避免重复计费。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, ArrowRight, Download, Loader2, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { ApiError } from "../../app/api";
import { AdminHeading, AdminLoad, useAdminResource } from "../../app/admin/admin-ui";
import { useAdminChanges } from "../../app/admin/admin-changes";
import { Dialog } from "../../components/ui/dialog";
import {
  applySupplierModels,
  createMapping,
  isVersionConflict,
  listMappings,
  listModels,
  previewSupplierModels,
  testMapping,
  updateMapping,
  type CatalogModel,
  type MappingTestResult,
  type SupplierCandidate,
  type SupplierSyncApplyResult,
  type SupplierSyncPreview,
} from "../../lib/unified-models";
import {
  capabilityLabel,
  conflictLabel,
  costMultiplierText,
  mappingAvailabilityLabel,
  matchSourceLabel,
  protocolLabel,
  trimDecimal,
  type SupplierConnection,
  type SupplierMapping,
} from "./supplier-types";
import {
  blockerAction,
  blockerLabel,
  createRequestOwner,
  impactEffect,
  impactLabel,
  removalReadiness,
  type RemovalPreview,
  type RequestOwner,
} from "./supplier-removal";
import { deleteMappingWithToken, previewMappingRemoval } from "./supplier-removal-api";
import { MODEL_CAPABILITIES } from "../models/unified-types";
import {
  actionOptions,
  buildSyncPlan,
  initialRows,
  multiplierField,
  planSummary,
  previewCounts,
  type SyncRow,
} from "./supplier-sync-plan";
import {
  draftError,
  draftOf,
  effectiveCapabilities,
  mappingPayload,
  probeBlockedReason,
  readbackOf,
  type MappingDraft,
} from "./supplier-mapping";
import { emptyImageConfig } from "../../app/model-types";
import { SupplierImageConfig } from "./supplier-image-config";
import "./supplier-admin.css";

const PAGE = "/admin/model-connections";
const API = "/site/admin";

export function SupplierModels({ id }: { id: string }) {
  const router = useRouter();
  // UI 路由与 API 路径刻意分开命名，避免把页面路径当作接口前缀。
  const connection = useAdminResource<SupplierConnection>(`${API}/model-connections/${encodeURIComponent(id)}`);
  const mappings = useAdminResource<SupplierMapping[]>(`${API}/model-mappings`);
  // 从模型详情反向定位：模型详情的供应线路区点击某条线路时，
  // 带 `?mapping_id=...` 跳到这里，命中后高亮并滚动定位该行，不自动打开编辑。
  const location = useSearchParams();
  const locateId = location.get("mapping_id");
  // 旧 `?add=1` 会直接把管理员带进「添加模型」流程；新页对应的真实流程是
  // 「发现并同步上游模型」（只读上游列表，不调用模型、不产生费用）。
  const wantsAdd = location.get("add") === "1";
  const [locateNotice, setLocateNotice] = useState("");
  const rowRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  // 标准模型可能超过单页 200 条：这里按页追加以覆盖全部可绑定项。
  const [catalog, setCatalog] = useState<CatalogModel[]>([]);
  const [catalogDone, setCatalogDone] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  // 每次加载有独立代号：重试或重挂载时使旧循环失效，避免两个循环交替追加、串页。
  const catalogEpoch = useRef(0);
  const catalogOffset = useRef(0);
  /** 按页加载全部标准模型；目录超过 200 条时逐页追加。 */
  const loadCatalog = useCallback(async () => {
    const epoch = ++catalogEpoch.current;
    setCatalog([]); setCatalogDone(false); setCatalogError(""); catalogOffset.current = 0;
    while (catalogEpoch.current === epoch) {
      try {
        const page = await listModels({ limit: 200, offset: catalogOffset.current });
        if (catalogEpoch.current !== epoch) return;
        setCatalog((current) => [...current, ...page.items]);
        catalogOffset.current += page.items.length;
        if (catalogOffset.current >= page.total || page.items.length === 0) {
          setCatalogDone(true);
          return;
        }
      } catch (caught: unknown) {
        if (catalogEpoch.current === epoch) {
          setCatalogError(caught instanceof Error ? caught.message : "标准模型加载失败");
        }
        return;
      }
    }
  }, []);
  useEffect(() => { void loadCatalog(); }, [loadCatalog]);

  const own = useMemo(
    () => (mappings.data ?? []).filter((mapping) => mapping.connection_id === id),
    [mappings.data, id],
  );

  // 命中定位目标时滚动到该行并给出弱提示；目标不在当前连接或已失效时静默不处理，
  // 不报错、不假装定位成功。
  // 列表行要等连接与标准模型目录加载完才挂载，effect 可能先于行存在触发；
  // 这里按帧重试直到目标行真的在文档里，保证非首屏的线路也能被滚动定位到。
  useEffect(() => {
    if (!locateId) return;
    setLocateNotice("");
    const target = own.find((mapping) => mapping.id === locateId);
    if (!target) return;
    let cancelled = false;
    let attempts = 0;
    let timer = 0;
    const reveal = () => {
      if (cancelled) return;
      const node = rowRefs.current.get(target.id);
      if (node?.isConnected) {
        // 尊重减少动效设置：开启后直接跳到目标行，不做平滑滚动。
        const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        node.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
        setLocateNotice(`已从模型详情定位到线路「${target.name}」`);
        return;
      }
      // 行尚未挂载：有限次重试，避免目标确实不存在时无限轮询。
      // 上限按约 4 秒留量，覆盖标准模型目录分页加载完成、列表行才挂载的真实竞态。
      attempts += 1;
      if (attempts < 240) timer = window.requestAnimationFrame(reveal);
    };
    timer = window.requestAnimationFrame(reveal);
    return () => { cancelled = true; window.cancelAnimationFrame(timer); };
  }, [locateId, own]);

  const [syncOpen, setSyncOpen] = useState(false);
  const [editing, setEditing] = useState<SupplierMapping | "new" | null>(null);
  const [removing, setRemoving] = useState<SupplierMapping | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  useAdminChanges(false, busy || syncOpen || editing !== null || removing !== null);

  // 旧 `?add=1` 直接把管理员带进添加流程，这里对应打开「发现并同步上游模型」。
  // 只在连接就绪后自动打开一次；流程关闭后清掉该瞬时参数，避免刷新时反复弹窗。
  const [addConsumed, setAddConsumed] = useState(false);
  useEffect(() => {
    if (!wantsAdd || addConsumed || !connection.data) return;
    setAddConsumed(true);
    setSyncOpen(true);
  }, [wantsAdd, addConsumed, connection.data]);
  useEffect(() => {
    if (!addConsumed || syncOpen || !location.has("add")) return;
    router.replace(`${PAGE}/${encodeURIComponent(id)}/models${locateId ? `?mapping_id=${encodeURIComponent(locateId)}` : ""}`, { scroll: false });
  }, [addConsumed, syncOpen, location, id, locateId, router]);

  /** 按连接内的映射名去重，避免同步时重复提交同一上游别名。 */
  const existingAliases = useMemo(() => new Set(own.map((mapping) => mapping.model)), [own]);

  if (connection.error) {
    return <>
      <Link href={PAGE} className="admin-back"><ArrowLeft size={15} />供应商</Link>
      <AdminLoad loading={connection.loading} error={connection.error} retry={connection.reload}>{null}</AdminLoad>
    </>;
  }

  return <>
    <Link href={PAGE} className="admin-back"><ArrowLeft size={15} />供应商</Link>
    <AdminHeading title={connection.data ? `${connection.data.name} · 上游模型` : "上游模型"}>
      {connection.data && <>
        <Link className="secondary" href={`${PAGE}/${connection.data.id}`}>连接设置</Link>
      </>}
    </AdminHeading>

    {notice && <p className="billing-notice" role="status">{notice}</p>}
    {locateNotice && <p className="billing-notice" role="status">{locateNotice}</p>}
    {error && <div className="admin-error" role="alert"><span>{error}</span></div>}

    <p className="supplier-description">
      上游模型是供应商侧的模型标识，绑定到「标准模型」后才能被用户选择。
      发现只读取模型列表，不调用模型、不产生费用；是否启用、能力和成本倍率由你逐项决定。
    </p>

    <AdminLoad loading={connection.loading || mappings.loading || (!catalogDone && !catalogError)}
      error={mappings.error || catalogError}
      retry={() => { void mappings.reload(); void loadCatalog(); }}>
      {connection.data && <>
        <div className="supplier-footer-actions" style={{ marginBottom: "var(--form-section-gap)" }}>
          <button type="button" className="primary" disabled={busy}
            onClick={() => { setSyncOpen(true); setError(""); }}>
            <Download size={16} />发现并同步上游模型
          </button>
          <button type="button" className="secondary" disabled={busy}
            onClick={() => { setEditing("new"); setError(""); }}>
            <Plus size={16} />手动添加
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={() => void mappings.reload()}>
            <RefreshCw size={15} />刷新
          </button>
        </div>

        {!connection.data.enabled && <div className="supplier-confirm" style={{ marginBottom: "var(--form-section-gap)" }}>
          <strong>此供应商已停用</strong>
          <span>停用期间所有上游模型都不会开始新调用；仍可维护映射与成本倍率。</span>
        </div>}

        {own.length === 0
          ? <p className="admin-empty">尚未绑定上游模型。可先发现候选，或手动添加已知的模型名。</p>
          : <div className="supplier-mappings" role="table" aria-label="上游模型列表">
              <div className="supplier-mapping-head" role="row">
                <span role="columnheader">上游模型 / 标准模型</span>
                <span role="columnheader">能力</span>
                <span role="columnheader">优先级</span>
                <span role="columnheader">成本倍率</span>
                <span role="columnheader" className="sr-only">操作</span>
              </div>
              {own.map((mapping) => <MappingRow key={mapping.id} mapping={mapping} disabled={busy}
                rowRef={(node) => { rowRefs.current.set(mapping.id, node); }}
                highlight={locateId === mapping.id}
                edit={() => { setEditing(mapping); setError(""); }}
                remove={() => setRemoving(mapping)} />)}
            </div>}
      </>}
    </AdminLoad>

    {syncOpen && connection.data && <SyncDialog connection={connection.data}
      existingAliases={existingAliases}
      close={() => setSyncOpen(false)}
      done={async (result) => {
        setSyncOpen(false);
        setNotice(result);
        await Promise.all([mappings.reload(), connection.reload()]);
      }} />}

    {editing && connection.data && <MappingDialog connection={connection.data}
      mapping={editing === "new" ? null : editing}
      catalog={catalog}
      close={() => setEditing(null)}
      done={async (message) => { setEditing(null); setNotice(message); await mappings.reload(); }} />}

    {/* 按映射 id 重建实例：换线路时不沿用上一条的预览、确认勾选与错误。 */}
    {removing && <RemovalDialog key={removing.id} mapping={removing}
      close={() => setRemoving(null)}
      done={async (message) => {
        setRemoving(null);
        setNotice(message);
        await Promise.all([mappings.reload(), connection.reload()]);
      }}
      stale={async () => { setRemoving(null); await mappings.reload(); }} />}
  </>;
}

/**
 * 移除确认（#183）：先预览真实影响与阻断，确认后才带令牌删除。
 *
 * 规则来自后端契约：
 * - 有阻断时 preview_token 为 null，界面不提供任何移除或绕过入口；
 *   令牌还绑定操作者与全部影响身份，等阻断消失后必须重新预览。
 * - 有可解除影响时必须显式勾选确认，且 DELETE 带回令牌。
 * - 任何 409 都不能沿用旧预览：重新预览；若版本已被别处改动则回列表刷新。
 */
function RemovalDialog({ mapping, close, done, stale }: {
  mapping: SupplierMapping;
  close: () => void;
  done: (message: string) => void | Promise<void>;
  stale: () => void | Promise<void>;
}) {
  const [preview, setPreview] = useState<RemovalPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [staleVersion, setStaleVersion] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  // 旧响应不得落地：关闭弹窗、重新预览后，先前发出的请求结果一律丢弃。
  const ownerRef = useRef<RequestOwner | undefined>(undefined);
  if (!ownerRef.current) ownerRef.current = createRequestOwner();
  const owner = ownerRef.current;
  useEffect(() => () => owner.dispose(), [owner]);
  // 版本用 ref 而不是 state：预览返回的版本只作为下次请求的输入，
  // 放进依赖会让每次预览成功后再触发一次预览。
  const versionRef = useRef(mapping.version);

  const load = useCallback(async () => {
    const started = owner.begin();
    setLoading(true); setError(""); setStaleVersion(false); setPreview(null); setConfirmed(false);
    try {
      const result = await previewMappingRemoval(mapping.id, versionRef.current);
      if (!owner.owns(started)) return;
      setPreview(result);
      versionRef.current = result.version;
    } catch (caught: unknown) {
      if (!owner.owns(started)) return;
      setError(caught instanceof Error ? caught.message : "无法完成移除预览，请稍后重试");
      setStaleVersion(isVersionConflict(caught));
    } finally {
      if (owner.owns(started)) setLoading(false);
    }
  }, [mapping.id, owner]);
  useEffect(() => { void load(); }, [load]);

  async function remove() {
    if (!preview) return;
    const started = owner.begin();
    setBusy(true); setError(""); setStaleVersion(false);
    try {
      await deleteMappingWithToken(mapping.id, preview.version, preview.preview_token);
      if (!owner.owns(started)) return;
      await done(`已移除上游模型 ${mapping.model}`);
    } catch (caught: unknown) {
      if (!owner.owns(started)) return;
      setError(caught instanceof Error ? caught.message : "移除失败，请稍后重试");
      setStaleVersion(isVersionConflict(caught));
      setPreview(null);
    } finally {
      if (owner.owns(started)) setBusy(false);
    }
  }

  const readiness = preview ? removalReadiness(preview) : null;
  // 预览失效后必须重新预览才能继续，不给沿用旧结果的入口。
  const needsRepreview = preview === null && !loading && !staleVersion;
  const canDelete = Boolean(preview && readiness && !readiness.blocked
    && (!readiness.needsConfirm || confirmed) && !busy && !loading);

  return <Dialog title="移除上游模型" busy={busy || loading} onClose={close}>
    <div className="supplier-dialog">
      {error && <div className="admin-error" role="alert">
        <span>{error}</span>
        {staleVersion
          ? <button type="button" className="secondary" disabled={busy} onClick={() => void stale()}>重新加载</button>
          : <button type="button" className="secondary" disabled={busy} onClick={() => void load()}>重新预览</button>}
      </div>}

      <AdminLoad loading={loading} error="" retry={() => void load()}>
        {preview && readiness && <>
          <div className="supplier-confirm">
            <strong>将移除「{mapping.name}」（{mapping.model}）</strong>
            <ul>
              <li>移除后需要重新添加才能继续使用。</li>
              <li>标准模型、定价与历史账单不变，已有用量记录保留。</li>
              <li>若该标准模型没有其他可用线路，用户将暂时无法选择它。</li>
            </ul>
          </div>

          {readiness.blocked && <div className="supplier-dialog-section">
            <h3>暂时无法移除（{readiness.blockerTotal} 项在用）</h3>
            <ul className="supplier-removal-list">
              {preview.blockers.map((item) => <li key={item.code}>
                <span className="supplier-removal-count">{item.count}</span>
                <div>
                  <strong>{blockerLabel(item.code)}</strong>
                  <p>{blockerAction(item.code)}。</p>
                  {/* 后端给的是完整计数与你自己可见的知识库编号，可能不止几个，
                      因此默认折叠，需要时再展开定位。 */}
                  {item.library_ids?.length ? <details className="supplier-removal-clues">
                    <summary>涉及 {item.library_ids.length} 个知识库</summary>
                    <ul>
                      {item.library_ids.map((libraryId) => <li key={libraryId} className="supplier-mono">
                        {libraryId}
                      </li>)}
                    </ul>
                  </details> : null}
                </div>
              </li>)}
            </ul>
            <p className="billing-muted">处理完这些在用依赖后重新预览；本次无法直接移除。</p>
          </div>}

          {/* 有阻断时也照样列出可解除影响：管理员需要知道处理完依赖后
              这次移除究竟会动到哪些配置，而不是只看到“不能删”。 */}
          {readiness.impactTotal > 0 && <div className="supplier-dialog-section">
            {/* 用「处理」而不是「解除」：待确认历史售价只保留不动，不能说被解除。 */}
            <h3>{readiness.blocked
              ? `解除阻断后还会一并处理（${readiness.impactTotal} 项）`
              : `移除会一并处理（${readiness.impactTotal} 项）`}</h3>
            <ul className="supplier-removal-list">
              {preview.impacts.map((item) => <li key={item.code}>
                <span className="supplier-removal-count">{item.count}</span>
                <div>
                  <strong>{impactLabel(item.code)}</strong>
                  <p>{impactEffect(item.code)}。</p>
                </div>
              </li>)}
            </ul>
            {readiness.accounts > 0 && <p className="billing-muted">涉及 {readiness.accounts} 个账户的设置。</p>}
          </div>}

          {!readiness.blocked && readiness.impactTotal === 0
            && <p className="billing-muted">该线路当前没有被任何配置引用，移除不影响其它模型。</p>}

          {readiness.needsConfirm && <label className="supplier-check">
            <input type="checkbox" checked={confirmed} disabled={busy}
              onChange={(event) => setConfirmed(event.target.checked)} />
            我确认移除该线路，并接受以上处理
          </label>}
        </>}

        {needsRepreview && <p className="supplier-state">预览已失效，需要重新预览后才能继续。</p>}
      </AdminLoad>

      <div className="supplier-dialog-footer">
        <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
        {/* 预览失效时由上方错误区给出唯一的重新预览入口，避免同一弹窗出现两个同名按钮。 */}
        {preview && <button type="button" className="secondary" disabled={busy || loading}
          onClick={() => void load()}>重新预览</button>}
        {preview && !readiness?.blocked && <button type="button" className="danger" disabled={!canDelete}
          onClick={() => void remove()}>
          {busy ? <Loader2 size={16} className="spin" /> : <Trash2 size={16} />}确认移除
        </button>}
      </div>
    </div>
  </Dialog>;
}

/** 单个映射行。 */
function MappingRow({ mapping, disabled, edit, remove, rowRef, highlight }: {
  mapping: SupplierMapping; disabled: boolean; edit: () => void; remove: () => void;
  rowRef?: (node: HTMLDivElement | null) => void; highlight?: boolean;
}) {
  const capabilities = mapping.effective_capabilities ?? [];
  return <div className="supplier-mapping-row" role="row"
    ref={rowRef} data-highlight={highlight ? "true" : undefined}
    aria-label={`${mapping.name}，${mapping.model}，标准模型 ${mapping.model_name}`}>
    <div className="supplier-mapping-name" role="cell">
      <strong>{mapping.name}</strong>
      <code>{mapping.model}</code>
      <small>标准模型：{mapping.model_name}</small>
      {!mapping.available && <span className="supplier-state" data-warning="true">
        不可用：{mappingAvailabilityLabel(mapping.unavailable_reason)}
      </span>}
    </div>
    <div role="cell">
      <span className="supplier-cell-label">能力</span>
      <div className="supplier-chips">
        {capabilities.length
          ? capabilities.map((capability) => <span className="supplier-chip" key={capability}>
              {capabilityLabel(capability)}
            </span>)
          : <span className="supplier-chip" data-tone="muted">未配置</span>}
        {mapping.capabilities === null && <span className="supplier-chip" data-tone="muted">继承标准模型</span>}
        {mapping.enabled
          ? <span className="supplier-chip" data-tone="brand">已启用</span>
          : <span className="supplier-chip" data-tone="warning">已停用</span>}
      </div>
    </div>
    <div role="cell" className="supplier-cell">
      <span className="supplier-cell-label">优先级</span>
      <span className="supplier-mono">{mapping.priority}</span>
    </div>
    <div role="cell" className="supplier-cell">
      <span className="supplier-cell-label">成本倍率</span>
      <span className="supplier-mono">
        {costMultiplierText(mapping.multiplier_override, mapping.effective_multiplier)}
      </span>
    </div>
    <div role="cell" className="supplier-mapping-actions">
      <button type="button" className="icon-button" aria-label={`配置 ${mapping.name}`} title="配置" disabled={disabled}
        onClick={edit}><Pencil size={16} /></button>
      <button type="button" className="icon-button danger" aria-label={`移除 ${mapping.name}`} title="移除" disabled={disabled}
        onClick={remove}><Trash2 size={16} /></button>
    </div>
  </div>;
}

/**
 * 发现并同步上游模型。
 *
 * 预览是只读的，令牌绑定当时的候选与连接版本；提交时必须带回同一令牌，
 * 否则说明上游列表或映射已变化，需要重新预览后再决定。
 */
function SyncDialog({ connection, existingAliases, close, done }: {
  connection: SupplierConnection;
  existingAliases: Set<string>;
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

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(""); setConflict(false); setPreview(null); setRows([]); setResult(null);
    previewSupplierModels(connection.id, connection.version)
      .then((data) => {
        if (!alive) return;
        setPreview(data);
        setRows(initialRows(data));
      })
      .catch((caught: unknown) => {
        if (!alive) return;
        setError(caught instanceof Error ? caught.message : "未能获取上游模型列表");
        setConflict(isVersionConflict(caught));
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [connection.id, connection.version, epoch]);

  const summary = planSummary(rows);
  const counts = preview ? previewCounts(preview) : null;

  function patch(index: number, values: Partial<SyncRow>) {
    setRows((current) => current.map((row, i) => i === index ? { ...row, ...values } : row));
    setRowErrors([]);
  }

  async function apply() {
    if (!preview) return;
    const plan = buildSyncPlan(rows);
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
        {result ? <SyncResult result={result} close={close} /> : preview && <>
          <div className="supplier-sync-summary">
            <span><strong>{counts!.add}</strong> 可精确匹配</span>
            <span><strong>{counts!.ambiguous}</strong> 需要人工确认</span>
            <span><strong>{counts!.unmatched}</strong> 未匹配</span>
            <span><strong>{counts!.existing}</strong> 已绑定</span>
            <span><strong>{counts!.removals}</strong> 上游已移除</span>
          </div>
          <p className="billing-muted">
            只应用你勾选的行。上游已移除的映射不会被自动删除，只能停用或暂不处理。
            新建的映射默认停用，需要单独启用。
          </p>

          {rows.length === 0 && <p className="admin-empty">上游没有返回任何模型，可关闭后手动添加。</p>}
          {rows.length > 0 && <div className="supplier-sync-list">
            {rows.map((row, index) => {
              const candidate = preview.candidates.find((item) => item.upstream_model === row.upstream_model);
              return <SyncRowEditor key={`${row.upstream_model}-${index}`} row={row} candidate={candidate}
                alreadyBound={existingAliases.has(row.upstream_model)} disabled={busy}
                change={(values) => patch(index, values)} />;
            })}
          </div>}

          <div className="supplier-dialog-footer">
            <span className="billing-muted" style={{ marginRight: "auto" }}>
              已选择 {summary.total} 项：绑定 {summary.bind}、新建 {summary.create}、停用 {summary.disable}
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

/** 单条候选的确认控件：处理方式、标准模型、能力、优先级与成本倍率。 */
function SyncRowEditor({ row, candidate, alreadyBound, disabled, change }: {
  row: SyncRow; candidate: SupplierCandidate | undefined; alreadyBound: boolean;
  disabled: boolean; change: (values: Partial<SyncRow>) => void;
}) {
  const options = actionOptions(candidate, row.removal);
  const active = row.action !== "skip";
  return <div className="supplier-sync-row" data-active={active ? "true" : "false"}>
    <div className="supplier-sync-identity">
      <strong>{row.upstream_model}</strong>
      {row.removal
        ? <small>上游已不再返回此模型；可直接停用以避免继续被路由选中。</small>
        : <small>
            {candidate?.action === "ambiguous"
              ? `存在 ${candidate.matches.length} 个候选标准模型，必须人工指定，系统不会按同名猜测。`
              : candidate?.action === "existing"
                ? `已绑定标准模型「${candidate.matches.find((match) => match.match === "confirmed_alias")?.name ?? ""}」。`
                : candidate?.action === "add"
                  ? "名称与标准模型精确匹配，可直接绑定。"
                  : "未找到匹配的标准模型；可新建标准模型，或暂不处理。"}
          </small>}
      {candidate && candidate.matches.length > 0 && <div className="supplier-chips">
        {candidate.matches.map((match) => <span className="supplier-chip" data-tone="muted" key={`${match.model_id}-${match.match}`}>
          {match.name} · {matchSourceLabel(match.match)}
        </span>)}
      </div>}
      {alreadyBound && !row.removal && <span className="supplier-chip" data-tone="warning">此连接已有同名映射</span>}
    </div>

    <div className="supplier-sync-controls">
      <label className="supplier-field">处理方式
        <select value={row.action} disabled={disabled}
          onChange={(event) => change({ action: event.target.value as SyncRow["action"] })}>
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      {row.action === "bind" && candidate?.action !== "existing" && <label className="supplier-field">绑定标准模型
        <select value={row.model_id} disabled={disabled}
          onChange={(event) => change({ model_id: event.target.value })}>
          <option value="">请选择标准模型</option>
          {candidate?.matches.map((match) => <option key={match.model_id} value={match.model_id}>
            {match.name}
          </option>)}
        </select>
      </label>}
      {row.action === "create" && <label className="supplier-field">新标准模型名称
        <input required maxLength={120} value={row.name} disabled={disabled}
          placeholder="用户可见的名称" onChange={(event) => change({ name: event.target.value })} />
      </label>}
    </div>

    <div className="supplier-sync-controls">
      {(row.action === "bind" || row.action === "create") && <>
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
            <option value="keep">{row.action === "create" ? "保存为停用" : "保持当前"}</option>
            <option value="on">启用</option>
            <option value="off">停用</option>
          </select>
        </label>
      </>}
    </div>

    {row.action === "create" && <div className="supplier-sync-extra">
        <div className="supplier-field">新标准模型能力
          <div className="supplier-capability-picker">
          {MODEL_CAPABILITIES.map((capability) =>
            <label key={capability}>
              <input type="checkbox" disabled={disabled} checked={row.capabilities.includes(capability)}
                onChange={(event) => change({
                  capabilities: event.target.checked
                    ? [...row.capabilities, capability]
                    : row.capabilities.filter((item) => item !== capability),
                })} />
              {capabilityLabel(capability)}
            </label>)}
        </div>
        <span className="supplier-field-hint">
          能力决定用户可用场景；新标准模型的售价需到「模型定价」配置后才可对用户开放。
        </span>
      </div>
    </div>}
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

/**
 * 单个上游模型的配置弹窗。
 *
 * 写入是整体覆盖，因此必须带回读到的连接版本、协议、图片与思考配置；
 * 付费能力测试只在管理员勾选确认后发出，且 request_id 固定，
 * 重复点击同一个“测试”不会产生第二次上游调用。
 */
function MappingDialog({ connection, mapping, catalog, close, done }: {
  connection: SupplierConnection;
  mapping: SupplierMapping | null;
  catalog: CatalogModel[];
  close: () => void;
  done: (message: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<MappingDraft>(
    mapping ? draftOf(mapping) : {
      name: "", model: "", enabled: false, published: true, priority: "100", multiplier: "",
      capabilities: [], context_capacity: "", max_output_tokens: "",
      image_config: emptyImageConfig, embedding_revision: "", embedding_dimension: "",
    });
  const [modelId, setModelId] = useState(mapping?.model_id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflict, setConflict] = useState(false);

  const catalogModel = catalog.find((item) => item.id === modelId);
  const catalogCapabilities = catalogModel?.capabilities ?? [];
  const blocked = probeBlockedReason(mapping ?? undefined);
  /** 最终生效能力：留空继承标准模型。 */
  const effective = effectiveCapabilities(draft, catalogCapabilities);
  const needsImage = effective.some((capability) => capability.startsWith("image_"));
  const needsEmbedding = effective.includes("embedding");

  async function save() {
    const issue = draftError(draft, catalogCapabilities);
    if (issue) { setError(issue); return; }
    if (!mapping && !modelId) { setError("请选择要绑定的标准模型"); return; }
    setBusy(true); setError(""); setNotice(""); setConflict(false);
    try {
      const readback = readbackOf(mapping ?? {
        // 新建时读回字段取连接与协议默认值，其余由标准模型继承。
        id: "", connection_id: connection.id, connection_version: connection.version,
        connection_name: connection.name, model_id: modelId, model_name: catalogModel?.name ?? "",
        name: "", model: "", enabled: false, published: true, priority: 100,
        multiplier_override: null, effective_multiplier: null, capabilities: null,
        effective_capabilities: [], embedding_revision: null, embedding_dimension: null,
        available: false, unavailable_reason: null, version: 0,
      });
      if (mapping) {
        await updateMapping(mapping.id, mappingPayload(draft, readback, mapping.version) as Parameters<typeof updateMapping>[1]);
        await done("上游模型已更新");
      } else {
        const payload = { ...mappingPayload(draft, { ...readback, model_id: modelId }, 0), version: undefined };
        await createMapping(payload as Parameters<typeof createMapping>[0]);
        await done("已添加上游模型");
      }
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "保存失败，请重试");
      setConflict(isVersionConflict(caught));
    } finally { setBusy(false); }
  }

  return <Dialog title={mapping ? `配置 ${mapping.name}` : "添加上游模型"} wide busy={busy} onClose={close}>
    <div className="supplier-dialog">
      {connection.enabled ? null : <div className="supplier-confirm">
        <strong>此供应商已停用</strong>
        <span>可以保存映射配置，但在供应商启用前不会开始新调用。</span>
      </div>}
      {error && <div className="admin-error" role="alert"><span>{error}</span></div>}
      {notice && <p className="billing-notice" role="status">{notice}</p>}

      <fieldset className="provider-form-fields" disabled={busy}>
        <div className="supplier-dialog-section">
          <h3>标识与绑定</h3>
          <div className="supplier-grid">
            {!mapping && <label className="supplier-field supplier-field-wide">标准模型
              <select required value={modelId} onChange={(event) => setModelId(event.target.value)}>
                <option value="">请选择标准模型</option>
                {catalog.map((item) => <option key={item.id} value={item.id}>
                  {item.name}{item.capabilities.length ? `（${item.capabilities.map(capabilityLabel).join("、")}）` : ""}
                </option>)}
              </select>
              <span className="supplier-field-hint">
                多个供应商可绑定同一标准模型以共用基准价；用户只看到标准模型名称。
              </span>
            </label>}
            <label className="supplier-field">显示名称
              <input required maxLength={120} value={draft.name}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </label>
            <label className="supplier-field">上游模型名
              <input required maxLength={200} value={draft.model} placeholder="接口中的完整模型名"
                onChange={(event) => setDraft({ ...draft, model: event.target.value })} />
            </label>
            <label className="supplier-field">优先级
              <input inputMode="numeric" value={draft.priority}
                onChange={(event) => setDraft({ ...draft, priority: event.target.value })} />
              <span className="supplier-field-hint">数值越大越优先；同优先级按估算成本升序。</span>
            </label>
            <label className="supplier-field">成本倍率
              <input inputMode="decimal" maxLength={12} value={draft.multiplier}
                placeholder="留空继承连接默认"
                onChange={(event) => setDraft({ ...draft, multiplier: event.target.value })} />
              <span className="supplier-field-hint">
                覆盖连接默认倍率，只影响内部成本；填写 0 表示零成本，留空表示继承。
              </span>
            </label>
          </div>
        </div>

        <div className="supplier-dialog-section">
          <h3>能力</h3>
          <p>留空继承标准模型的能力；勾选则只对该映射收窄可用能力。</p>
          <div className="supplier-capability-picker">
            {catalogCapabilities.map((capability) => <label key={capability}>
              <input type="checkbox" checked={draft.capabilities.includes(capability)}
                onChange={(event) => setDraft({
                  ...draft,
                  capabilities: event.target.checked
                    ? [...draft.capabilities, capability]
                    : draft.capabilities.filter((item) => item !== capability),
                })} />
              {capabilityLabel(capability)}
            </label>)}
          </div>
          {catalogCapabilities.length === 0 && <p className="supplier-field-hint">
            所选标准模型还没有能力，请先在「标准模型」中配置。
          </p>}
        </div>

        <div className="supplier-dialog-section">
          <h3>路由与启停</h3>
          <label className="supplier-check">
            <input type="checkbox" checked={draft.enabled}
              onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />
            启用此上游模型
          </label>
          <p>
            启用前要求连接可用、至少一项能力已配置，且标准模型有对应价格。
            保存失败时已填写内容会保留。
          </p>
        </div>

        <div className="supplier-dialog-section">
          <h3>上下文容量</h3>
          <p>用于截断超长请求；两项需同时填写，最大输出须小于容量减去 5% 余量。</p>
          <div className="supplier-grid">
            <label className="supplier-field">上下文容量（Token）
              <input inputMode="numeric" value={draft.context_capacity} placeholder="未设置"
                onChange={(event) => setDraft({ ...draft, context_capacity: event.target.value })} />
            </label>
            <label className="supplier-field">最大输出（Token）
              <input inputMode="numeric" value={draft.max_output_tokens} placeholder="未设置"
                onChange={(event) => setDraft({ ...draft, max_output_tokens: event.target.value })} />
            </label>
          </div>
        </div>
      </fieldset>

      {needsImage && <fieldset className="provider-form-fields" disabled={busy}>
        <div className="supplier-dialog-section">
          <h3>图片能力</h3>
          <p>
            图片调用的协议与默认规格必须在这里确定；按张或按规格的价格在「模型定价」中维护。
            这里只决定“能否调用”，不重复录入售价。
          </p>
          <SupplierImageConfig value={draft.image_config} disabled={busy}
            change={(image_config) => setDraft({ ...draft, image_config })} />
        </div>
      </fieldset>}

      {needsEmbedding && <fieldset className="provider-form-fields" disabled={busy}>
        <div className="supplier-dialog-section">
          <h3>向量空间</h3>
          <p>
            向量化的空间版本与维度决定已入库向量能否复用。版本变化必须走显式重建，
            不要把同一模型的不同空间混用。
          </p>
          <div className="supplier-grid">
            <label className="supplier-field">空间版本
              <input required maxLength={120} value={draft.embedding_revision}
                placeholder="例如 2026-11-space-v1"
                onChange={(event) => setDraft({ ...draft, embedding_revision: event.target.value })} />
              <span className="supplier-field-hint">同一上游模型的不同向量空间必须使用不同版本标识。</span>
            </label>
            <label className="supplier-field">向量维度
              <input required inputMode="numeric" value={draft.embedding_dimension}
                placeholder="例如 1024"
                onChange={(event) => setDraft({ ...draft, embedding_dimension: event.target.value })} />
              <span className="supplier-field-hint">必须与上游实际返回的向量维度一致。</span>
            </label>
          </div>
        </div>
      </fieldset>}

      {mapping && <CapabilityDiagnostic mapping={mapping} disabled={busy} blocked={blocked} />}

      <div className="supplier-dialog-footer">
        <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
        <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
          {busy ? <Loader2 size={16} className="spin" /> : null}{mapping ? "保存配置" : "添加上游模型"}
        </button>
      </div>
    </div>
  </Dialog>;
}

/**
 * 能力的真实调用诊断。
 *
 * 会发送一次固定、低用量的上游请求，可能产生费用；因此必须先勾选确认，
 * 并且同一配置使用同一 request_id，避免重复点击造成重复计费。
 */
function CapabilityDiagnostic({ mapping, disabled, blocked }: {
  mapping: SupplierMapping; disabled: boolean; blocked: string;
}) {
  const capabilities = mapping.effective_capabilities ?? [];
  const [capability, setCapability] = useState(capabilities[0] ?? "chat");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<MappingTestResult | null>(null);
  const [error, setError] = useState("");
  const requestId = useRef<string>("");

  useEffect(() => {
    // 每个映射单独一个稳定请求标识，切换映射时重置。
    requestId.current = crypto.randomUUID();
    setResult(null); setError(""); setConfirmed(false);
  }, [mapping.id, mapping.version]);

  async function run() {
    if (!confirmed) return;
    setBusy(true); setError("");
    try {
      setResult(await testMapping(mapping.id, {
        version: mapping.version,
        connection_version: mapping.connection_version,
        capability: capability as Parameters<typeof testMapping>[1]["capability"],
        request_id: requestId.current,
        confirm_paid: true,
      }));
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "测试未能完成，请稍后重试");
    } finally { setBusy(false); }
  }

  return <div className="supplier-dialog-section">
    <h3>能力测试</h3>
    <p>
      会向该上游模型发送一次最小请求，验证能力配置是否可用。
      此操作可能产生供应商费用，且同一请求标识只计费一次。
    </p>
    {blocked && <p className="supplier-field-hint">{blocked}。保存并启用后可测试。</p>}
    <div className="supplier-grid">
      <label className="supplier-field">测试能力
        <select value={capability} disabled={disabled || busy || Boolean(blocked)}
          onChange={(event) => setCapability(event.target.value as typeof capability)}>
          {capabilities.length === 0 && <option value="">无可用能力</option>}
          {capabilities.map((item) => <option key={item} value={item}>{capabilityLabel(item)}</option>)}
        </select>
      </label>
      <div className="supplier-field">
        费用确认
        <label className="supplier-check">
          <input type="checkbox" checked={confirmed} disabled={disabled || busy || Boolean(blocked)}
            onChange={(event) => setConfirmed(event.target.checked)} />
          我知道这次测试可能产生上游费用
        </label>
      </div>
    </div>
    <div className="supplier-footer-actions">
      <button type="button" className="secondary"
        disabled={disabled || busy || !confirmed || Boolean(blocked) || !capabilities.length}
        onClick={() => void run()}>
        {busy ? <Loader2 size={16} className="spin" /> : null}{busy ? "正在测试" : "开始测试"}
      </button>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    {result && <div className="supplier-diagnostic" data-ok={result.ok ? "true" : "false"} role="status">
      <strong>{result.ok ? "能力测试通过" : "能力测试未通过"}</strong>
      <dl>
        <div><dt>能力</dt><dd>{capabilityLabel(result.capability)}</dd></div>
        <div><dt>耗时</dt><dd>{result.latency_ms} ms</dd></div>
      </dl>
      {result.error_message && <span>{result.error_message}</span>}
    </div>}
  </div>;
}
