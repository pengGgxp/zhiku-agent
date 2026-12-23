"use client";

// 供应商上游模型（#175）：发现同步、手动添加、映射编辑与能力诊断。
//
// 事实边界（与 backend/app/model_catalog 一致）：
// - 发现只读取上游模型列表，不调用任何模型；同步只应用管理员勾选的行。
// - 上游已下架的映射不会被自动删除，只能由管理员停用或移除。
// - 发现和手动添加只绑定已有标准模型；已绑定的身份不可改写。
// - 映射写入是整体覆盖，必须带回读到的连接版本、协议与图片/思考配置。
// - 能力测试会真实调用一次上游，可能产生费用；只在管理员显式确认后发出，
//   并固定 request_id 以避免重复计费。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Download, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { AdminHeading, AdminLoad, useAdminResource } from "../../admin/admin-ui";
import { useAdminChanges } from "../../admin/admin-changes";
import { listModels, type CatalogModel } from "../../../lib/unified-models";
import {
  capabilityLabel,
  costMultiplierText,
  mappingAvailabilityLabel,
  type SupplierConnection,
  type SupplierMapping,
} from "./supplier-types";
import { catalogBindingHref, SUPPLIER_PAGE as PAGE } from "./supplier-binding";
import { thinkingSummary } from "./supplier-thinking";
import { chatInputsText } from "./supplier-inputs";
import { RemovalDialog } from "./supplier-removal-dialog";
import { SyncDialog } from "./supplier-sync-dialog";
import { MappingDialog } from "./supplier-mapping-dialog";
import "./supplier-admin.css";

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
  const returnMode = location.get("binding");
  const returnUpstream = location.get("upstream_model") ?? "";
  const returnModelId = location.get("catalog_model_id") ?? "";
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
  useEffect(() => {
    void loadCatalog();
    return () => { catalogEpoch.current += 1; };
  }, [loadCatalog]);
  const catalogById = useMemo(() => new Map(catalog.map((model) => [model.id, model])), [catalog]);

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
    if (addConsumed || !connection.data || !mappings.data || !catalogDone) return;
    if (!wantsAdd && returnMode !== "discover" && returnMode !== "manual") return;
    setAddConsumed(true);
    if (returnMode === "manual") setEditing("new");
    else setSyncOpen(true);
  }, [wantsAdd, addConsumed, connection.data, mappings.data, catalogDone, returnMode]);
  useEffect(() => {
    if (!addConsumed || syncOpen || editing || (!wantsAdd && !returnMode)) return;
    router.replace(`${PAGE}/${encodeURIComponent(id)}/models${locateId ? `?mapping_id=${encodeURIComponent(locateId)}` : ""}`, { scroll: false });
  }, [addConsumed, syncOpen, editing, wantsAdd, returnMode, id, locateId, router]);

  /** 按连接内的映射名去重，避免同步时重复提交同一上游别名。 */
  const existingAliases = useMemo(() => new Set(own.map((mapping) => mapping.model.trim())), [own]);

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
          ? <p className="admin-empty">尚未绑定上游模型。可先发现候选，或手动添加已知的上游模型 ID。</p>
          : <div className="supplier-mappings" role="table" aria-label="上游模型列表">
              <div className="supplier-mapping-head" role="row">
                <span role="columnheader">上游模型 ID / 标准模型 ID</span>
                <span role="columnheader">能力</span>
                <span role="columnheader">优先级</span>
                <span role="columnheader">成本倍率</span>
                <span role="columnheader" className="sr-only">操作</span>
              </div>
              {own.map((mapping) => <MappingRow key={mapping.id} mapping={mapping} disabled={busy}
                standard={catalogById.get(mapping.model_id)}
                rowRef={(node) => { rowRefs.current.set(mapping.id, node); }}
                highlight={locateId === mapping.id}
                edit={() => { setEditing(mapping); setError(""); }}
                remove={() => setRemoving(mapping)} />)}
            </div>}
      </>}
    </AdminLoad>

    {syncOpen && connection.data && <SyncDialog connection={connection.data}
      catalog={catalogById} returnUpstream={returnMode === "discover" ? returnUpstream : ""}
      returnModelId={returnMode === "discover" ? returnModelId : ""}
      openCatalog={(upstream) => router.push(catalogBindingHref(id, "discover", upstream))}
      close={() => setSyncOpen(false)}
      done={async (result) => {
        setSyncOpen(false);
        setNotice(result);
        await Promise.all([mappings.reload(), connection.reload()]);
      }} />}

    {editing && connection.data && <MappingDialog connection={connection.data}
      mapping={editing === "new" ? null : editing}
      catalog={catalog}
      existingAliases={existingAliases}
      returnUpstream={returnMode === "manual" ? returnUpstream : ""}
      returnModelId={returnMode === "manual" ? returnModelId : ""}
      openCatalog={(upstream) => router.push(catalogBindingHref(id, "manual", upstream))}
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

/** 单个映射行。 */
function MappingRow({ mapping, standard, disabled, edit, remove, rowRef, highlight }: {
  mapping: SupplierMapping; disabled: boolean; edit: () => void; remove: () => void;
  standard: CatalogModel | undefined;
  rowRef?: (node: HTMLDivElement | null) => void; highlight?: boolean;
}) {
  const capabilities = mapping.effective_capabilities ?? [];
  return <div className="supplier-mapping-row" role="row"
    ref={rowRef} data-highlight={highlight ? "true" : undefined}
    aria-label={`${mapping.name}，${mapping.model}，标准模型 ${mapping.model_name}`}>
    <div className="supplier-mapping-name" role="cell">
      <strong>{mapping.name}</strong>
      <small>上游模型 ID：<code>{mapping.model}</code></small>
      <small>标准模型：{mapping.model_name}</small>
      <small>标准模型 ID：<code>{mapping.model_key || standard?.model_key || "未找到"}</code></small>
      {capabilities.includes("chat") && <small>
        实际对话输入：{chatInputsText(mapping.effective_technical_parameters?.input_modalities)}
      </small>}
      {capabilities.includes("chat") && <small>
        思考：{thinkingSummary(mapping.effective_thinking, mapping.thinking_source)}
      </small>}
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
