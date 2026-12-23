/** 文件存储连接管理（`/admin/storage` 的「存储连接」页签）内容组件。
 *
 * 管理员配置存储供应商（腾讯云 COS / 阿里云 OSS）的位置与凭据。凭据只显示掩码，
 * 清除凭据需确认；提交失败保留草稿、版本冲突提示重新加载，未保存不显示为已保存
 * （docs/admin-experience.md 第 5、7 节）。业务实现集中在此，页面只做装配。
 */

"use client";

import { useEffect, useState } from "react";
import { Check, HardDrive, Loader2, PlugZap, Save } from "lucide-react";import * as Tabs from "../../../components/ui/tabs";
import { AdminLoad, useAdminResource } from "../../admin/admin-ui";
import { useAdminChanges } from "../../admin/admin-changes";
import { fetchStorageConnections, saveStorageConnection, testStorageConnection } from "../../admin/resources/resources-api";
import { emptyFeedback, errorFeedback, isDirty, type Feedback } from "../../admin/resources/resources-form-state";
import type { StorageConnection, StorageConnections } from "../../admin/resources/resources-types";
import "../../billing/billing.css";

const initial = { bucket: "", region: "ap-guangzhou", secret_id: "", secret_key: "", clear_credentials: false };

/** 存储连接内容区；页面装配由 app/admin/storage/page.tsx 负责。
 *
 * Args:
 *   onState: 向页面上报当前草稿是否脏、是否提交中，供切换页签前做未保存拦截。
 */
export function StorageConnectionBoard({ onState }: { onState?: (state: { dirty: boolean; busy: boolean }) => void }) {
  const resource = useAdminResource<StorageConnections>("/site/admin/storage");
  const [provider, setProvider] = useState<"cos" | "oss">("cos");
  const [connections, setConnections] = useState<StorageConnection[]>([]);
  const [config, setConfig] = useState<StorageConnection | null>(null);
  const [form, setForm] = useState(initial);
  const [original, setOriginal] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(emptyFeedback());
  const dirty = isDirty(form, original);
  useAdminChanges(dirty, busy);
  useEffect(() => { onState?.({ dirty, busy }); }, [dirty, busy, onState]);

  function accept(value: StorageConnection) {
    setConfig(value);
    const next = { ...initial, bucket: value.bucket, region: value.region };
    setForm(next); setOriginal(next);
  }
  useEffect(() => {
    if (!resource.data) return;
    setConnections(resource.data.connections);
    const value = resource.data.connections.find(item => item.provider === provider);
    if (value) accept(value);
    // 冲突确认后显式重新加载会再次替换所选连接。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resource.data]);

  function selectProvider(value: "cos" | "oss") {
    const connection = connections.find(item => item.provider === value);
    if (!connection) return;
    setProvider(value); accept(connection); setFeedback(emptyFeedback());
  }

  async function act(test: boolean) {
    if (!config) return;
    setBusy(true); setFeedback(emptyFeedback());
    try {
      const result = await (test
        ? testStorageConnection(provider, config.version)
        : saveStorageConnection(provider, { ...form, version: config.version }));
      accept(result);
      setConnections(previous => previous.map(item => item.provider === provider ? result : item));
      if (test && (result as StorageConnection & { success?: boolean }).success === false) {
        setFeedback(errorFeedback(new Error(result.test_result || "连接测试失败"), "连接测试失败"));
      } else {
        setFeedback({ notice: test ? "连接成功" : "已保存", error: "", conflict: false });
      }
    } catch (reason) {
      setFeedback(errorFeedback(reason, "操作失败"));
    } finally { setBusy(false); }
  }

  const { notice, error, conflict } = feedback;
  return <>
    <Tabs.Root value={provider} onValueChange={value => { if (busy || dirty) return; selectProvider(value as "cos" | "oss"); }}>
      <Tabs.List className="model-detail-tabs" aria-label="存储供应商">
        <Tabs.Trigger value="cos">腾讯云 COS</Tabs.Trigger><Tabs.Trigger value="oss">阿里云 OSS</Tabs.Trigger>
      </Tabs.List>
    </Tabs.Root>
    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      {config && <>
        <p className="model-default"><HardDrive size={15} />{config.active ? "当前主存储" : "未启用"}{config.tested ? " · 连接已验证" : ""}</p>
        {notice && <p className="billing-notice" role="status"><Check size={16} />{notice}</p>}
        {error && <div className="admin-error" role="alert">{error}</div>}
        {conflict && <p className="admin-inline-confirm"><span>配置可能已更新。重新加载会放弃本页修改。</span>
          <button className="secondary" disabled={busy} onClick={() => { setFeedback(emptyFeedback()); void resource.reload(); }}>重新加载</button></p>}
        <form className="provider-form model-detail-form" onSubmit={e => { e.preventDefault(); void act(false); }}>
          <fieldset className="provider-form-fields" disabled={busy}>
            <section className="model-form-section"><h2>存储位置</h2>
              <div className="provider-form-grid">
                <label>存储桶名称<input required disabled={config.active} value={form.bucket} onChange={e => setForm({ ...form, bucket: e.target.value })} /></label>
                <label>地域<input required disabled={config.active} value={form.region} onChange={e => setForm({ ...form, region: e.target.value })} /></label>
              </div>
            </section>
            <section className="model-form-section"><h2>访问凭据</h2>
              <div className="provider-form-grid">
                <label><span className="provider-key-label">{provider === "oss" ? "AccessKey ID" : "SecretId"}<small>{config.secret_id_masked || "尚未配置"}</small></span>
                  <input type="password" autoComplete="new-password" disabled={form.clear_credentials} value={form.secret_id} onChange={e => setForm({ ...form, secret_id: e.target.value })} placeholder={config.has_secret_id ? "留空保留" : "输入专用凭据"} /></label>
                <label><span className="provider-key-label">{provider === "oss" ? "AccessKey Secret" : "SecretKey"}<small>{config.has_secret_key ? "已加密保存" : "尚未配置"}</small></span>
                  <input type="password" autoComplete="new-password" disabled={form.clear_credentials} value={form.secret_key} onChange={e => setForm({ ...form, secret_key: e.target.value })} placeholder={config.has_secret_key ? "留空保留" : "输入专用凭据"} /></label>
                {!config.active && <label className="provider-enabled provider-form-wide"><input type="checkbox" checked={form.clear_credentials} onChange={e => setForm({ ...form, clear_credentials: e.target.checked })} />清除已保存的凭据</label>}
              </div>
            </section>
            <div className="pricing-footer"><span>{dirty ? "有未保存的修改" : ""}</span>
              <div className="admin-actions"><button className="secondary" type="button" disabled={busy || dirty || !config.has_secret_key} onClick={() => void act(true)}><PlugZap size={16} />测试连接</button>
                <button className="primary" disabled={busy || !dirty}>{busy ? <Loader2 size={16} className="spin" /> : <Save size={16} />}保存配置</button></div>
            </div>
          </fieldset>
        </form>
      </>}
    </AdminLoad>
  </>;
}
