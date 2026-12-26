"use client";

// 站点设置（task-100）：注册赠送与管理员联系方式。
//
// 职责：
// - 公告已拆分到独立路由 `/admin/announcements`，本页只维护注册赠送与管理员联系方式；
// - 保存时回传读取到的完整对象（公告字段保持原值）并携带读取版本；
//   期间公告页保存过会使版本失配，服务端返回 409，不会静默覆盖公告的并发改动；
// - 未保存拦截由后台壳体的 `AdminChangesBoundary` 统一接管。

import { useEffect, useState } from "react";
import { Check, Gift, Loader2, MessageSquare, Save } from "lucide-react";
import { ApiError } from "../../lib/http/api";
import { useAdminChanges } from "../admin/admin-changes";
import { AdminHeading, AdminLoad, useAdminResource } from "../admin/admin-ui";
import { saveSiteSettings, type SiteSettings } from "../auth/users/api";
import "../auth/users/admin-people.css";

/** 站点设置草稿：赠送积分以字符串承载用户输入，保存时转为数字。 */
type SettingsDraft = {
  signupCredits: string;
  administratorContact: string;
};

const emptyDraft: SettingsDraft = { signupCredits: "1000", administratorContact: "" };

export function AdminSiteSettingsContent() {
  const resource = useAdminResource<SiteSettings>("/site/admin/settings");
  const [config, setConfig] = useState<SiteSettings | null>(null);
  const [form, setForm] = useState<SettingsDraft>(emptyDraft);
  const [original, setOriginal] = useState<SettingsDraft>(emptyDraft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflict, setConflict] = useState(false);

  const dirty =
    JSON.stringify(form) !== JSON.stringify(original);

  useAdminChanges(dirty, busy);

  function accept(value: SiteSettings) {
    const draft: SettingsDraft = {
      signupCredits: String(value.signup_credits),
      administratorContact: value.administrator_contact,
    };
    setConfig(value);
    setForm(draft);
    setOriginal(draft);
  }

  useEffect(() => {
    if (resource.data) accept(resource.data);
  }, [resource.data]);

  const signupValid =
    /^\d+$/.test(form.signupCredits) &&
    Number(form.signupCredits) >= 0 &&
    Number(form.signupCredits) <= 1_000_000;

  async function save() {
    if (!config) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      // 回传完整对象：公告字段保持读取时的原值，只改动本页拥有的字段。
      const updated = await saveSiteSettings({
        signup_credits: Number(form.signupCredits),
        administrator_contact: form.administratorContact,
        announcement_title: config.announcement_title,
        announcement_body: config.announcement_body,
        announcement_published: config.announcement_published,
        version: config.version,
      });
      accept(updated);
      setConflict(false);
      setNotice("站点设置已保存");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存失败，请重试");
      setConflict(reason instanceof ApiError && reason.status === 409);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <AdminHeading title="站点设置" />
      <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
        {config && (
          <div className="site-settings-board">
            {notice && (
              <p className="billing-notice" role="status">
                <Check size={16} />{notice}
              </p>
            )}
            {error && <div className="admin-error" role="alert">{error}</div>}
            {conflict && (
              <p className="admin-inline-confirm confirm-inline">
                <span>站点设置或公告已被更新，重新加载会放弃本页修改。</span>
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    setConflict(false);
                    setError("");
                    void resource.reload();
                  }}
                >
                  放弃修改并重新加载
                </button>
              </p>
            )}

            <form
              className="site-settings-form review-pair"
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <fieldset className="admin-policy-fieldset" disabled={busy}>
                <section className="model-form-section">
                  <h2><Gift size={17} />注册赠送</h2>
                  <div className="provider-form-grid">
                    <label className="site-settings-field">
                      赠送积分
                      <span className="policy-input">
                        <input
                          aria-label="赠送积分"
                          required
                          type="number"
                          min={0}
                          max={1000000}
                          step={1}
                          value={form.signupCredits}
                          onChange={(event) =>
                            setForm({ ...form, signupCredits: event.target.value })
                          }
                        />
                        <span aria-hidden="true">积分</span>
                      </span>
                    </label>
                  </div>
                  <p className="site-settings-note">
                    仅赠送给新注册账号，已有余额不变。设为 0 则不赠送。
                  </p>
                </section>

                <section className="model-form-section">
                  <h2><MessageSquare size={17} />管理员联系方式</h2>
                  <label className="site-settings-field">
                    联系方式
                    <textarea
                      aria-label="管理员联系方式"
                      maxLength={1000}
                      rows={4}
                      value={form.administratorContact}
                      onChange={(event) =>
                        setForm({ ...form, administratorContact: event.target.value })
                      }
                      placeholder="例如：微信：xxx\n邮箱：support@example.com"
                    />
                  </label>
                  <p className="site-settings-note">
                    显示在意见反馈内容下方，留空则不显示。
                  </p>
                </section>

                <div className="site-settings-footer">
                  <span>{dirty ? "有未保存的修改" : ""}</span>
                  <button
                    type="submit"
                    className="primary"
                    disabled={busy || !dirty || !signupValid || conflict}
                  >
                    {busy ? <Loader2 size={16} className="spin" /> : <Save size={16} />}
                    保存设置
                  </button>
                </div>
              </fieldset>
              <aside>
                <h2>新账号</h2>
                <dl className="admin-metrics"><div><dt>注册赠送</dt><dd>{signupValid ? `${Number(form.signupCredits)} 积分` : "待填写"}</dd></div></dl>
                <h2>意见反馈</h2>
                <p style={{whiteSpace:"pre-wrap"}}>{form.administratorContact.trim() || "不显示联系方式"}</p>
              </aside>
            </form>
          </div>
        )}
      </AdminLoad>
    </>
  );
}
