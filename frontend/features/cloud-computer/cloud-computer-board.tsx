/** 云电脑管理（`/admin/cloud-computer`）内容组件。
 *
 * 管理员配置阿里云 Agent Sandbox 的地域、模板、规格、计费与访问限制，检查连接不启动
 * 收费环境。清除密钥需确认并会停用新环境开放；保存失败保留草稿、版本冲突提示重新加载
 * （docs/ui-ux-spec.md，docs/cloud-computer.md）。业务实现集中在此，页面只做装配。
 */

"use client";
import { RateTrial } from "../billing/rate-trial";

import { useEffect, useState } from "react";
import { Check, Loader2, Plug, Save } from "lucide-react";
import { AdminHeading, AdminLoad, useAdminResource } from "../admin/admin-ui";
import { useAdminChanges } from "../admin/admin-changes";
import { Dialog } from "../../components/ui/dialog";
import { checkCloudComputer, fetchCloudComputerSettings, saveCloudComputerSettings } from "../admin/resources/resources-api";
import { emptyFeedback, errorFeedback, isDirty, type Feedback } from "../admin/resources/resources-form-state";
import type { CloudComputerSettings } from "../admin/resources/resources-types";
import "../billing/billing.css";

/** 云电脑内容区；页面装配由 app/admin/cloud-computer/page.tsx 负责。 */
export function CloudComputerBoard() {
  const resource = useAdminResource<CloudComputerSettings>("/site/admin/cloud-computer");
  const [form, setForm] = useState<CloudComputerSettings | null>(null);
  const [original, setOriginal] = useState<CloudComputerSettings | null>(null);
  const [key, setKey] = useState("");
  const [clear, setClear] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(emptyFeedback());
  const dirty = isDirty(form, original) || !!key || clear;
  useAdminChanges(dirty, busy);

  function accept(value: CloudComputerSettings) { setForm(value); setOriginal(value); setKey(""); setClear(false); }
  useEffect(() => { if (resource.data) accept(resource.data); }, [resource.data]);

  async function save() {
    if (!form) return;
    setBusy(true); setFeedback(emptyFeedback());
    const { has_api_key: _omitted, ...settings } = form;
    try {
      const saved = await saveCloudComputerSettings(settings, key, clear);
      accept(saved);
      setFeedback({ notice: "云电脑设置已保存", error: "", conflict: false });
    } catch (cause) {
      setFeedback(errorFeedback(cause, "保存失败，请重试"));
    } finally { setBusy(false); }
  }

  async function check() {
    setBusy(true); setFeedback(emptyFeedback());
    try {
      await checkCloudComputer();
      setFeedback({ notice: "连接成功，未启动收费环境；模板仍需实际验证", error: "", conflict: false });
    } catch (cause) {
      setFeedback(errorFeedback(cause, "连接检查失败"));
    } finally { setBusy(false); }
  }

  const { notice, error, conflict } = feedback;
  return <>
    <AdminHeading title="云电脑" />
    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      {form && <>
        {notice && <p className="billing-notice" role="status"><Check size={16} />{notice}</p>}
        {error && <div className="admin-error" role="alert">{error}</div>}
        {conflict && <div className="admin-inline-confirm"><span>保留了本页修改，重新加载将放弃修改。</span>
          <button className="secondary" disabled={busy} onClick={() => { setFeedback(emptyFeedback()); void resource.reload(); }}>重新加载</button></div>}
        <form className="provider-form model-detail-form" onSubmit={event => { event.preventDefault(); void save(); }}>
          <fieldset className="provider-form-fields" disabled={busy}>
            <div className="review-pair">
            <section className="model-form-section"><h2>阿里云 Agent Sandbox</h2>
              <a href="https://sandbox.console.aliyun.com/" target="_blank" rel="noopener noreferrer">前往阿里云控制台</a>
              <div className="provider-form-grid">
                <label className="provider-enabled provider-form-wide"><input type="checkbox" checked={form.enabled} onChange={event => setForm({ ...form, enabled: event.target.checked })} />启用云电脑</label>
                <label>地域<input required={form.enabled} value={form.region} placeholder="如 cn-hangzhou" onChange={event => setForm({ ...form, region: event.target.value })} /></label>
                <label>模板 ID<input required={form.enabled} value={form.template} onChange={event => setForm({ ...form, template: event.target.value })} /></label>
                <label className="provider-form-wide">模板规格<input required={form.enabled} value={form.specification} placeholder="填写模板实际 CPU 和内存规格" onChange={event => setForm({ ...form, specification: event.target.value })} /></label>
                <label className="provider-form-wide">OSS 挂载角色 ARN<input value={form.oss_role_arn || ""} placeholder="acs:ram::账号ID:role/角色名称" onChange={event => setForm({ ...form, oss_role_arn: event.target.value })} /></label>
                <label className="provider-form-wide">API Key<input type="password" autoComplete="new-password" value={key} disabled={clear} placeholder={clear ? "保存后清除" : form.has_api_key ? "已配置，留空保留" : "尚未配置"} onChange={event => setKey(event.target.value)} /></label>
                {form.has_api_key && <div className="provider-form-wide"><button type="button" data-cloud-clear className="secondary" onClick={() => clear ? setClear(false) : setConfirmClear(true)}>{clear ? "撤销清除" : "清除密钥"}</button></div>}
                <label className="provider-form-wide">禁止访问的业务域名或 IP<textarea rows={3} value={form.blocked_hosts.join("\n")} onChange={event => setForm({ ...form, blocked_hosts: event.target.value.split("\n") })} /></label>
              </div>
            </section>
            <section className="model-form-section"><h2>计费与运行</h2>
              <RateTrial rates={[{capability:"cloud_computer",unit:"minutes",unit_size:1,credits_per_unit:form.credits_per_minute,enabled:form.enabled}]} />
              <div className="provider-form-grid">
              <label>每分钟积分<input type="number" min={0} max={2147483647} step="0.0001" required={form.enabled} value={form.credits_per_minute ?? ""} onChange={event => setForm({ ...form, credits_per_minute: event.target.value === "" ? null : Number(event.target.value) })} /></label>
              {([["idle_seconds", "闲置结束时间（秒）", 60, 1800], ["max_seconds", "最长运行时间（秒）", 300, 3600]] as const).map(([field, label, min, max]) =>
                <label key={field}>{label}<input type="number" required min={min} max={max} step={1} value={form[field]} onChange={event => setForm({ ...form, [field]: Number(event.target.value) })} /></label>)}
            </div><p className="site-setting-note">按存续秒数计费，等待期间计费。新价格用于新启动的云电脑。</p></section>
            </div>
            <div className="pricing-footer"><span>{dirty ? "有未保存的修改" : ""}</span>
              <button type="button" className="secondary" disabled={busy || dirty || !form.has_api_key} onClick={() => void check()}><Plug size={16} />检查连接</button>
              <button className="primary" disabled={busy || !dirty || conflict}>{busy ? <Loader2 className="spin" size={16} /> : <Save size={16} />}保存设置</button>
            </div>
          </fieldset>
        </form>
      </>}
    </AdminLoad>
    {confirmClear && <Dialog title="清除云电脑密钥" restoreFocusSelector="[data-cloud-clear]" onClose={() => setConfirmClear(false)}>
      <p>保存后停止开放新环境。已启动的云电脑继续按原配置运行和结束。</p>
      <div className="modal-actions"><button className="secondary" onClick={() => setConfirmClear(false)}>取消</button>
        <button className="primary" onClick={() => { setClear(true); setKey(""); if (form) setForm({ ...form, enabled: false }); setConfirmClear(false); }}>确认清除</button></div>
    </Dialog>}
  </>;
}
