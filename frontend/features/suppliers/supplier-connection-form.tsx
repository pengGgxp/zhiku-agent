"use client";

// 供应商连接表单（#175）：创建与连接设置。
//
// 事实边界：
// - 密钥只写不读；已保存时留空保留，界面从不回显。
// - 连通性测试只读取上游模型列表，不发起任何推理，因此不产生上游费用。
// - 删除只在没有任何上游模型映射时可用；有映射时只能停用，避免误删计费来源。

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Check, Loader2, PlugZap, Save, Trash2 } from "lucide-react";
import { ApiError } from "../../app/api";
import { AdminHeading, AdminLoad, useAdminResource } from "../../app/admin/admin-ui";
import { useAdminChanges } from "../../app/admin/admin-changes";
import { Dialog } from "../../components/ui/dialog";
import {
  createConnection,
  deleteConnection,
  isVersionConflict,
  testConnection,
  updateConnection,
  type ConnectionTestResult,
} from "../../lib/unified-models";
import { compactDecimal, validMultiplier } from "../models/unified-types";
import {
  platformLabel,
  protocolLabel,
  protocolOptions,
  protocolGroups,
  type SupplierConnection,
} from "./supplier-types";
import "./supplier-admin.css";

type Platform = { id: string; name: string; base_url: string; adapter: string };

const blank = {
  name: "", website_url: "", platform: "custom", api_protocol: "", base_url: "",
  api_key: "", timeout_seconds: 60, enabled: true, default_multiplier: "1",
};

type Draft = typeof blank;

/** 由服务端连接生成草稿；密钥始终为空，表示“保留现有”。 */
function draftOf(connection: SupplierConnection): Draft {
  return {
    name: connection.name,
    website_url: connection.website_url ?? "",
    platform: connection.platform,
    api_protocol: connection.api_protocol,
    base_url: connection.base_url,
    api_key: "",
    timeout_seconds: connection.timeout_seconds,
    enabled: connection.enabled,
    default_multiplier: connection.default_multiplier ?? "1",
  };
}

export function SupplierConnectionEditor({ id }: { id: string }) {
  const isNew = id === "new";
  const router = useRouter();
  const resource = useAdminResource<SupplierConnection>(isNew ? null : `/site/admin/model-connections/${encodeURIComponent(id)}`);
  const platforms = useAdminResource<Platform[]>("/site/admin/model-connections/platforms");

  const [form, setForm] = useState<Draft>(blank);
  const [connection, setConnection] = useState<SupplierConnection | null>(null);
  const [original, setOriginal] = useState(JSON.stringify(blank));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflict, setConflict] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // 删除失败只在确认框内呈现：弹窗遮挡页面顶部，页面级提示此时不可见。
  const [deleteError, setDeleteError] = useState("");
  const [deleteConflict, setDeleteConflict] = useState(false);

  useEffect(() => {
    setConnection(null); setForm(blank); setOriginal(JSON.stringify(blank));
    setError(""); setNotice(""); setConflict(false); setTestResult(null); setConfirmDelete(false);
    setDeleteError(""); setDeleteConflict(false);
  }, [id]);

  useEffect(() => {
    if (!resource.data) return;
    accept(resource.data);
  }, [resource.data]);

  function accept(next: SupplierConnection) {
    const draft = draftOf(next);
    setConnection(next); setForm(draft); setOriginal(JSON.stringify(draft));
  }

  const multiplierInvalid = !validMultiplier(form.default_multiplier.trim());
  const dirty = JSON.stringify(form) !== original;
  useAdminChanges(dirty || confirmDelete, busy || testing);

  const invalid = useMemo(() => {
    if (!form.name.trim()) return "请填写供应商名称";
    if (!form.api_protocol) return "请选择调用类型";
    if (!form.base_url.trim()) return "请填写接口地址";
    if (multiplierInvalid) return "成本倍率须为 0–1000，最多四位小数";
    if (form.enabled && !form.api_key && !connection?.has_api_key) return "启用前请填写供应商密钥";
    return "";
  }, [form, connection, multiplierInvalid]);

  /** 选择平台时只在地址仍是平台默认值或为空时替换，避免覆盖已填写地址。 */
  function choosePlatform(next: string) {
    const preset = platforms.data?.find((item) => item.id === next);
    const previous = platforms.data?.find((item) => item.id === form.platform);
    setForm((current) => ({
      ...current,
      platform: next,
      name: current.name || preset?.name || "",
      base_url: !current.base_url || current.base_url === previous?.base_url ? preset?.base_url ?? "" : current.base_url,
    }));
  }

  async function save() {
    if (invalid) { setError(invalid); return; }
    setBusy(true); setError(""); setNotice(""); setConflict(false);
    const body = {
      name: form.name.trim(),
      website_url: form.website_url.trim(),
      platform: form.platform,
      api_protocol: form.api_protocol,
      base_url: form.base_url.trim(),
      timeout_seconds: form.timeout_seconds,
      enabled: form.enabled,
      default_multiplier: form.default_multiplier.trim(),
      ...(form.api_key ? { api_key: form.api_key } : {}),
    };
    try {
      if (isNew) {
        const created = await createConnection(body as Parameters<typeof createConnection>[0]);
        accept(created);
        router.replace(`/admin/model-connections/${created.id}`);
        return;
      }
      const saved = await updateConnection(id, { ...body, version: connection!.version } as Parameters<typeof updateConnection>[1]);
      accept(saved);
      setNotice("供应商连接已保存");
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "保存失败，请重试");
      setConflict(isVersionConflict(caught));
    } finally { setBusy(false); }
  }

  /** 只读模型列表的连通性检查；失败原因直接转为管理员可执行的下一步。 */
  async function runTest() {
    if (!connection) return;
    setTesting(true); setError(""); setNotice(""); setTestResult(null); setConflict(false);
    try {
      setTestResult(await testConnection(connection.id, connection.version));
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "连通性检查失败，请稍后重试");
      setConflict(isVersionConflict(caught));
    } finally { setTesting(false); }
  }

  async function remove() {
    if (!connection) return;
    setBusy(true); setDeleteError(""); setDeleteConflict(false);
    try {
      await deleteConnection(connection.id, connection.version);
      router.replace("/admin/model-connections");
    } catch (caught: unknown) {
      // 保留确认框并把后端的实际拒绝原因就地显示：
      // 页面顶部的提示会被弹窗遮挡，且此时视口停在页面底部，管理员看不到任何反馈。
      setDeleteError(caught instanceof Error ? caught.message : "删除失败，请稍后重试");
      setDeleteConflict(isVersionConflict(caught));
    } finally { setBusy(false); }
  }

  return <>
    <Link href="/admin/model-connections" className="admin-back"><ArrowLeft size={15} />供应商</Link>
    <AdminHeading title={isNew ? "添加供应商" : connection?.name ?? "供应商"}>
      {!isNew && connection && <Link className="secondary" href={`/admin/model-connections/${connection.id}/models`}>
        <PlugZap size={16} />上游模型
      </Link>}
    </AdminHeading>

    {notice && <p className="billing-notice" role="status"><Check size={16} />{notice}</p>}
    {error && <div className="admin-error" role="alert">
      <span>{error}</span>
      {conflict && <button className="secondary" onClick={() => void resource.reload()}>重新加载</button>}
    </div>}

    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      <form className="supplier-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <fieldset className="provider-form-fields" disabled={busy}>
          <section className="supplier-section">
            <div className="supplier-section-heading">
              <h2>接入方式</h2>
              <p>调用类型决定上游接口的请求格式；图片与向量能力需要选择对应协议。</p>
            </div>
            <label className="supplier-field supplier-field-wide">调用类型
              <select required value={form.api_protocol} disabled={busy}
                onChange={(event) => setForm({ ...form, api_protocol: event.target.value })}>
                <option value="" disabled>请选择调用类型</option>
                {protocolGroups.map((group) => <optgroup key={group} label={group}>
                  {protocolOptions.filter((item) => item.group === group).map((item) =>
                    <option key={item.value} value={item.value}>{item.label}</option>)}
                </optgroup>)}
              </select>
            </label>
          </section>

          <section className="supplier-section">
            <div className="supplier-section-heading">
              <h2>平台与名称</h2>
              <p>平台只用于识别接入来源与预填接口地址，不影响调用方式。</p>
            </div>
            <AdminLoad loading={platforms.loading} error={platforms.error} retry={platforms.reload}>
              <div className="supplier-platforms" role="group" aria-label="平台">
                {platforms.data?.map((item) => <button type="button" key={item.id} className="secondary"
                  aria-pressed={form.platform === item.id} disabled={busy}
                  onClick={() => choosePlatform(item.id)}>{item.name}</button>)}
              </div>
            </AdminLoad>
            <div className="supplier-grid">
              <label className="supplier-field">供应商名称
                <input required maxLength={120} value={form.name} disabled={busy}
                  placeholder="例如：主线路" onChange={(event) => setForm({ ...form, name: event.target.value })} />
              </label>
              <label className="supplier-field">官网地址（可选）
                <input type="url" maxLength={1000} value={form.website_url} disabled={busy}
                  placeholder="https://example.com" onChange={(event) => setForm({ ...form, website_url: event.target.value })} />
              </label>
            </div>
          </section>

          <section className="supplier-section">
            <div className="supplier-section-heading">
              <h2>连接凭据</h2>
              <p>密钥仅用于服务端调用上游，保存后不再显示。</p>
            </div>
            <div className="supplier-grid">
              <label className="supplier-field supplier-field-wide">接口地址
                <input type="url" required maxLength={1000} value={form.base_url} disabled={busy}
                  placeholder="https://api.example.com/v1"
                  onChange={(event) => setForm({ ...form, base_url: event.target.value })} />
                <span className="supplier-field-hint">不要包含账号密码或查询参数。</span>
              </label>
              <label className="supplier-field supplier-field-wide">
                <span className="supplier-key-label">API Key
                  <small>{connection?.has_api_key ? "已保存，留空表示不修改" : "尚未保存"}</small>
                </span>
                <input type="password" autoComplete="new-password" value={form.api_key} disabled={busy}
                  placeholder={connection?.has_api_key ? "留空保留现有密钥" : "填写供应商密钥"}
                  onChange={(event) => setForm({ ...form, api_key: event.target.value })} />
              </label>
              <label className="supplier-field">超时（秒）
                <input type="number" min={1} max={600} required value={form.timeout_seconds} disabled={busy}
                  onChange={(event) => setForm({ ...form, timeout_seconds: Number(event.target.value) })} />
                <span className="supplier-field-hint">上游单次调用的等待上限。</span>
              </label>
            </div>
          </section>

          <section className="supplier-section">
            <div className="supplier-section-heading">
              <h2>成本倍率与启用</h2>
              <p>成本倍率只影响内部成本核算，不改变用户售价。单个上游模型可单独覆盖。</p>
            </div>
            <div className="supplier-grid">
              <label className="supplier-field" data-invalid={multiplierInvalid ? "true" : "false"}>
                默认成本倍率
                <input inputMode="decimal" maxLength={12} value={form.default_multiplier} disabled={busy}
                  onChange={(event) => setForm({ ...form, default_multiplier: event.target.value })} />
                <span className="supplier-field-hint">
                  0–1000，最多四位小数；未单独覆盖的上游模型都按此倍率核算成本。
                  {!multiplierInvalid && ` 当前 ${compactDecimal(form.default_multiplier)}×。`}
                </span>
              </label>
              <div className="supplier-field">
                状态
                <label className="supplier-check">
                  <input type="checkbox" checked={form.enabled} disabled={busy}
                    onChange={(event) => setForm({ ...form, enabled: event.target.checked })} />
                  启用此供应商
                </label>
                {!form.enabled && <span className="supplier-field-hint">停用后，该供应商下所有上游模型暂停新调用。</span>}
              </div>
            </div>
          </section>

          <div className="supplier-footer">
            <span>{dirty ? "有未保存的修改" : isNew ? "" : "已保存"}</span>
            <div className="supplier-footer-actions">
              <Link className="secondary" href="/admin/model-connections">取消</Link>
              <button className="primary" type="submit" disabled={busy || (!isNew && !dirty)}>
                {busy ? <Loader2 size={16} className="spin" /> : <Save size={16} />}
                {isNew ? "保存并继续" : "保存连接"}
              </button>
            </div>
          </div>
        </fieldset>
      </form>

      {!isNew && connection && <section className="supplier-section" style={{ marginTop: "var(--form-section-gap)" }}>
        <div className="supplier-section-heading">
          <h2>连通性检查</h2>
          <p>读取上游模型列表以确认地址与密钥可用。这不调用任何模型，不产生上游费用。</p>
        </div>
        <div className="supplier-footer-actions">
          <button type="button" className="secondary" disabled={busy || testing || dirty}
            onClick={() => void runTest()}>
            {testing ? <Loader2 size={16} className="spin" /> : <PlugZap size={16} />}
            {testing ? "正在检查" : "检查连通性"}
          </button>
        </div>
        {dirty && <p className="supplier-field-hint">请先保存连接，再检查连通性。</p>}
        {testResult && <div className="supplier-diagnostic" data-ok={testResult.ok ? "true" : "false"} role="status">
          <strong>{testResult.ok ? "连接可用" : "连接不可用"}</strong>
          <dl>
            <div><dt>调用类型</dt><dd>{protocolLabel(testResult.protocol)}</dd></div>
            <div><dt>耗时</dt><dd>{testResult.latency_ms} ms</dd></div>
            {typeof testResult.model_count === "number" && <div><dt>上游模型</dt><dd>{testResult.model_count} 个</dd></div>}
          </dl>
          {testResult.error_message && <span>{testResult.error_message}</span>}
        </div>}
      </section>}

      {!isNew && connection && <section className="supplier-section" style={{ marginTop: "var(--form-section-gap)" }}>
        <div className="supplier-section-heading">
          <h2>删除供应商</h2>
          <p>
            删除会永久移除该供应商保存的密钥与地址。
            只要还有上游模型映射挂在它下面，删除就会被拒绝；停用不能代替删除。
          </p>
        </div>
        <div className="supplier-footer-actions">
          <button type="button" className="secondary" disabled={busy || (connection.model_count ?? 0) > 0}
            onClick={() => { setConfirmDelete(true); setDeleteError(""); setDeleteConflict(false); }}>
            <Trash2 size={16} />删除供应商
          </button>
        </div>
        {(connection.model_count ?? 0) > 0 && <>
          <p className="supplier-field-hint">
            该供应商还有 {connection.model_count} 个上游模型映射，必须先在
            <Link href={`/admin/model-connections/${connection.id}/models`}>上游模型</Link>
            页逐个移除后才能删除供应商；仍被历史任务引用的线路只能停用，
            此时供应商只能保持停用，不能删除。
          </p>
          {connection.enabled
            ? <p className="supplier-field-hint">
                若只是想暂停调用，请在上方取消勾选「启用此供应商」并保存；
                停用后映射仍然保留，随时可以重新启用，这不等于移除。
              </p>
            : <p className="supplier-field-hint">
                该供应商当前已是停用状态，本来就不会承接调用；
                删除会连密钥与地址一起移除，与停用不是同一回事。
              </p>}
        </>}
      </section>}
    </AdminLoad>

    {confirmDelete && connection && <Dialog title="删除供应商" busy={busy} onClose={() => setConfirmDelete(false)}>
      <div className="supplier-dialog">
        {deleteError && <div className="admin-error" role="alert">
          <span>{deleteError}</span>
          {deleteConflict && <button type="button" className="secondary" disabled={busy}
            onClick={() => { setConfirmDelete(false); setDeleteError(""); setDeleteConflict(false); void resource.reload(); }}>
            重新加载
          </button>}
          {!deleteConflict && !dirty && <button type="button" className="secondary" disabled={busy}
            onClick={() => {
              // 表单已保存时才直接跳转；有未保存修改时留在本页，
              // 由页面自身的「上游模型」入口走离开确认，避免静默丢弃编辑。
              setConfirmDelete(false); setDeleteError("");
              router.push(`/admin/model-connections/${connection.id}/models`);
            }}>
            去移除上游模型
          </button>}
        </div>}
        <div className="supplier-confirm">
          <strong>将删除「{connection.name}」</strong>
          <ul>
            <li>删除后该连接保存的密钥与地址一并移除，无法恢复。</li>
            <li>此操作只影响供应商接入，不删除标准模型或历史账单。</li>
            <li>其它供应商的模型不受影响。</li>
          </ul>
        </div>
        <div className="supplier-dialog-footer">
          <button type="button" className="secondary" disabled={busy}
            onClick={() => { setConfirmDelete(false); setDeleteError(""); setDeleteConflict(false); }}>取消</button>
          <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
            {busy ? <Loader2 size={16} className="spin" /> : <Trash2 size={16} />}确认删除
          </button>
        </div>
      </div>
    </Dialog>}
  </>;
}

/** 列表页与同步页共用的连接标题文本。 */
export function connectionHeading(connection: SupplierConnection) {
  return `${connection.name}（${platformLabel(connection.platform)}）`;
}

/** 版本冲突时统一提示。 */
export function conflictHint(error: unknown) {
  return error instanceof ApiError && isVersionConflict(error) ? "此供应商已在别处更新，请重新加载后重试。" : "";
}
