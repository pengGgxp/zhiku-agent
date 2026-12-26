/** 联网搜索管理（`/admin/search`）内容组件。
 *
 * 管理员维护联网搜索的服务配置与工具基准价，测试搜索前明确告知会按账号价格扣费。
 * 未保存的草稿不显示为已保存，保存失败保留草稿，版本冲突提示重新加载
 * （docs/ui-ux-spec.md）。业务实现集中在此，页面只做装配。
 */

"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Globe, Loader2, Save } from "lucide-react";
import { AdminHeading, AdminLoad, useAdminResource } from "../admin/admin-ui";
import { useAdminChanges } from "../admin/admin-changes";
import { PolicyTable } from "../billing/policy-table";
import { RateTrial } from "../billing/rate-trial";
import { Dialog } from "../../components/ui/dialog";
import { formatCredits } from "../../lib/credit-format";
import { testSearch, fetchSearchSettings, saveSearchSettings } from "../admin/resources/resources-api";
import { emptyFeedback, errorFeedback, isDirty, type Feedback } from "../admin/resources/resources-form-state";
import type { SearchSettings } from "../admin/resources/resources-types";
import "../billing/billing.css";

/** 联网搜索内容区；页面装配由 app/admin/search/page.tsx 负责。 */
export function SearchBoard() {
  const resource = useAdminResource<SearchSettings>("/site/admin/search");
  const [form, setForm] = useState<SearchSettings | null>(null);
  const [original, setOriginal] = useState<SearchSettings | null>(null);
  const [key, setKey] = useState("");
  const [clear, setClear] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmTest, setConfirmTest] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(emptyFeedback());
  const testId = useRef<string | null>(null);
  const dirty = isDirty(form, original) || !!key || clear;
  useAdminChanges(dirty, busy);

  // 读取到配置后进入草稿；清空密钥与请求标识在换版本时重置。
  function accept(value: SearchSettings) {
    setForm(value); setOriginal(value); setKey(""); setClear(false); testId.current = null;
  }
  useEffect(() => { if (resource.data) accept(resource.data); }, [resource.data]);

  async function save() {
    if (!form) return;
    setBusy(true); setFeedback(emptyFeedback());
    try {
      const { has_api_key: _omitted, ...settings } = form;
      const saved = await saveSearchSettings(settings, key, clear);
      accept(saved);
      setFeedback({ notice: "联网搜索设置已保存", error: "", conflict: false });
    } catch (reason) {
      setFeedback(errorFeedback(reason, "保存失败，请重试"));
    } finally { setBusy(false); }
  }

  async function test() {
    if (!form) return;
    setBusy(true); setFeedback(emptyFeedback());
    testId.current ??= crypto.randomUUID();
    try {
      const result = await testSearch(form.version, testId.current);
      const notice = result.completed
        ? `搜索成功 · 本次消费 ${formatCredits(result.credits)} 积分`
        : result.error || "未找到结果，本次不收取工具费用";
      setFeedback({ notice, error: "", conflict: false });
      testId.current = null;
    } catch (reason) {
      setFeedback(errorFeedback(reason, "测试失败，请重试"));
    } finally { setBusy(false); setConfirmTest(false); }
  }

  const { notice, error, conflict } = feedback;
  return <>
    <AdminHeading title="联网搜索" />
    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      {form && <>
        {notice && <p className="billing-notice" role="status"><Check size={16} />{notice}</p>}
        {error && <div className="admin-error" role="alert">{error}</div>}
        {conflict && <p className="admin-inline-confirm"><span>重新加载会放弃本页修改。</span>
          <button className="secondary" disabled={busy} onClick={() => { setFeedback(emptyFeedback()); void resource.reload(); }}>放弃修改并重新加载</button></p>}
        <form className="provider-form model-detail-form search-settings-form" onSubmit={event => { event.preventDefault(); void save(); }}>
          <fieldset className="provider-form-fields" disabled={busy}>
            <div className="review-pair">
            <section className="model-form-section"><h2>服务配置</h2>
              <div className="provider-form-grid">
                <label className="provider-enabled provider-form-wide"><input type="checkbox" checked={form.enabled} onChange={e => setForm({ ...form, enabled: e.target.checked })} />启用联网搜索</label>
                <label className="provider-form-wide">DeepSeek API Key
                  <input type="password" autoComplete="new-password" value={key} disabled={clear}
                    placeholder={clear ? "保存后清除" : form.has_api_key ? "已配置，留空保留" : "填写独立搜索密钥"} onChange={e => setKey(e.target.value)} /></label>
                {form.has_api_key && <div className="provider-form-wide"><button type="button" className="secondary" onClick={() => clear ? setClear(false) : setConfirmClear(true)}>{clear ? "撤销清除" : "清除密钥"}</button></div>}
                {([["timeout_seconds", "超时（秒）", 5, 60], ["result_count", "每次搜索结果数", 1, 10]] as const).map(([field, label, min, max]) =>
                  <label key={field}>{label}<input required type="number" min={min} max={max} step={1} value={form[field]} onChange={e => setForm({ ...form, [field]: Number(e.target.value) })} /></label>)}
              </div>
            </section>
            <aside><h2>调用试算</h2>
              <RateTrial rates={form.policies} />
              <p className="site-setting-note">仅有效搜索和读取正文计费，按用户倍率计算。保存后的价格用于新请求。</p>
            </aside>
            </div>
            <section className="model-form-section"><h2>工具基准价</h2>
              <PolicyTable name="联网工具" policies={form.policies} busy={busy} requirePrices={form.enabled}
                update={(policy, patch) => setForm({ ...form, policies: form.policies.map(item => item.capability === policy.capability ? { ...item, ...patch } : item) })} />
            </section>
            <div className="pricing-footer"><span>{dirty ? "有未保存的修改" : ""}</span>
              <button type="button" className="secondary" disabled={busy || dirty || !form.enabled || conflict} onClick={() => setConfirmTest(true)}><Globe size={16} />测试搜索</button>
              <button className="primary" disabled={busy || !dirty || conflict}>{busy ? <Loader2 size={16} className="spin" /> : <Save size={16} />}保存设置</button>
            </div>
          </fieldset>
        </form>
      </>}
    </AdminLoad>
    {confirmClear && <Dialog title="清除搜索密钥" onClose={() => setConfirmClear(false)}>
      <p>保存后将清除密钥并停用联网搜索。</p>
      <div className="modal-actions"><button className="secondary" onClick={() => setConfirmClear(false)}>取消</button>
        <button className="primary" onClick={() => { setClear(true); setKey(""); if (form) setForm({ ...form, enabled: false }); setConfirmClear(false); }}>确认清除</button></div>
    </Dialog>}
    {confirmTest && <Dialog title="测试联网搜索" busy={busy} onClose={() => setConfirmTest(false)}>
      <p>使用已保存配置搜索一次，不自动读取网页。成功后按你的账号价格和倍率扣除积分。</p>
      <div className="modal-actions"><button className="secondary" disabled={busy} onClick={() => setConfirmTest(false)}>取消</button>
        <button className="primary" disabled={busy} onClick={() => void test()}>{busy && <Loader2 size={16} className="spin" />}确认测试</button></div>
    </Dialog>}
  </>;
}
