"use client";

// 站点公告（task-100）：独立路由，预览、发布、撤回全流程。
//
// 职责：
// - 公告从站点设置中拆出，拥有独立路由 `/admin/announcements`，不再在站点设置页编辑；
// - 编辑草稿 → 预览（与用户实际看到的版本同构）→ 显式发布/撤回，未保存内容不生效；
// - 与站点设置共享同一设置资源：保存时回传完整对象并携带读取时的版本，
//   期间站点设置被他人保存会使版本失配，服务端返回 409，不会静默覆盖并发改动；
// - 普通用户只可见已发布版本，撤回后不可见。
//
// 未保存拦截由后台壳体的 `AdminChangesBoundary` 统一接管，本组件只上报状态。

import { useEffect, useState } from "react";
import { Check, Megaphone, Save, Loader2, Eye } from "lucide-react";
import { ApiError } from "../../lib/http/api";
import { useAdminChanges } from "../admin/admin-changes";
import { AdminHeading, AdminLoad, date, useAdminResource } from "../admin/admin-ui";
import { saveSiteSettings, type SiteSettings } from "../auth/users/api";
import "../auth/users/admin-people.css";

/** 公告草稿：不包含服务端维护的版本与时间字段。 */
type AnnouncementDraft = {
  title: string;
  body: string;
  published: boolean;
};

const emptyDraft: AnnouncementDraft = { title: "", body: "", published: false };

export function AdminAnnouncementsContent() {
  const resource = useAdminResource<SiteSettings>("/site/admin/settings");
  const [config, setConfig] = useState<SiteSettings | null>(null);
  const [original, setOriginal] = useState<AnnouncementDraft>(emptyDraft);
  const [form, setForm] = useState<AnnouncementDraft>(emptyDraft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflict, setConflict] = useState(false);

  const dirty =
    JSON.stringify(form) !== JSON.stringify(original);

  useAdminChanges(dirty, busy);

  function accept(value: SiteSettings) {
    const draft: AnnouncementDraft = {
      title: value.announcement_title,
      body: value.announcement_body,
      published: value.announcement_published,
    };
    setConfig(value);
    setForm(draft);
    setOriginal(draft);
  }

  useEffect(() => {
    if (resource.data) accept(resource.data);
  }, [resource.data]);

  /**
   * 保存公告：只改动本页拥有的公告字段，其余字段保持读取时的原值。
   *
   * 后端按整体版本校验；若期间站点设置（或公告）被其他入口保存过，版本失配，
   * 服务端返回 409，界面提示重新加载，不覆盖他人的改动。
   */
  async function save() {
    if (!config) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const updated = await saveSiteSettings({
        signup_credits: config.signup_credits,
        administrator_contact: config.administrator_contact,
        announcement_title: form.title,
        announcement_body: form.body,
        announcement_published: form.published,
        version: config.version,
      });
      accept(updated);
      setConflict(false);
      setNotice(form.published ? "公告已保存并发布，用户将看到最新内容" : "公告已保存，当前未发布");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存失败，请重试");
      setConflict(reason instanceof ApiError && reason.status === 409);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <AdminHeading title="公告" />
      <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
        {config && (
          <div className="announcement-board">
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

            <div className="announcement-status-row">
              <span className="admin-status" data-danger={!config.announcement_published}>
                {config.announcement_published ? "已发布" : "未发布（仅管理员可见）"}
              </span>
              {config.announcement_updated_at && (
                <small style={{ color: "var(--muted)" }}>
                  最近更新 {date(config.announcement_updated_at)}
                </small>
              )}
            </div>

            <form
              className="admin-policy-editor"
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <fieldset className="admin-policy-fieldset" disabled={busy}>
                <legend className="admin-policy-legend">公告内容</legend>
                <label className="announcement-field provider-form-wide">
                  公告标题
                  <input
                    aria-label="公告标题"
                    required={form.published}
                    maxLength={120}
                    value={form.title}
                    onChange={(event) => setForm({ ...form, title: event.target.value })}
                  />
                </label>
                <label className="announcement-field provider-form-wide">
                  公告正文
                  <textarea
                    aria-label="公告正文"
                    required={form.published}
                    maxLength={10000}
                    rows={8}
                    value={form.body}
                    onChange={(event) => setForm({ ...form, body: event.target.value })}
                  />
                </label>
                <label className="provider-enabled provider-form-wide">
                  <input
                    type="checkbox"
                    checked={form.published}
                    onChange={(event) => setForm({ ...form, published: event.target.checked })}
                  />
                  发布到工作台
                </label>
                <p className="admin-policy-hint">
                  {form.published
                    ? "保存后向所有已登录用户展示，用户关闭后不再提示，版本更新会重新提示。"
                    : "未发布，内容仅管理员可见，用户看不到。"}
                </p>
              </fieldset>

              <fieldset className="admin-policy-fieldset" disabled={busy}>
                <legend className="admin-policy-legend">预览</legend>
                <p className="admin-policy-hint">
                  以下内容与用户在工作台看到的公告条一致，正文按普通文本渲染，不执行 HTML。
                </p>
                <AnnouncementPreview draft={form} />
              </fieldset>

              <div className="announcement-actions">
                <span style={{ color: "var(--muted)", fontSize: "var(--form-label-size)" }}>
                  {dirty ? "有未保存的修改" : ""}
                </span>
                <button type="submit" className="primary" disabled={busy || !dirty || conflict}>
                  {busy ? (
                    <Loader2 size={16} className="spin" />
                  ) : (
                    <Save size={16} />
                  )}
                  {form.published ? "保存并发布" : "保存公告"}
                </button>
                {config.announcement_published && !form.published && (
                  <button
                    type="button"
                    className="danger-button"
                    disabled={busy}
                    onClick={() => {
                      setForm({ ...form, published: false });
                    }}
                  >
                    <Megaphone size={16} />撤回发布
                  </button>
                )}
              </div>
            </form>
          </div>
        )}
      </AdminLoad>
    </>
  );
}

/** 公告预览：与用户端公告条同构，纯文本渲染。 */
function AnnouncementPreview({ draft }: { draft: AnnouncementDraft }) {
  const hasContent = Boolean(draft.title.trim() || draft.body.trim());
  return (
    <div>
      <p className="announcement-preview-label">
        <Eye size={14} aria-hidden="true" />预览效果（{draft.published ? "发布后" : "未发布"}）
      </p>
      <div className="announcement-preview">
        {hasContent ? (
          <>
            <div className="announcement-preview-banner">
              <Megaphone size={16} aria-hidden="true" />
              <strong>{draft.title}</strong>
            </div>
            <div className="announcement-preview-body">{draft.body}</div>
          </>
        ) : (
          <p className="announcement-preview-empty">填写标题和正文后，这里显示用户将看到的公告。</p>
        )}
      </div>
    </div>
  );
}
