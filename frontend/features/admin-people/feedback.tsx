"use client";

// 意见反馈管理（task-100）：筛选、列表、详情与状态处理的完整流程。
//
// 职责：
// - 搜索、类型与状态筛选写入 URL，刷新与后退可恢复，筛选在分页前执行；
// - 列表按用户实际提交的内容摘要呈现，点击进入详情弹窗；
// - 详情内处理状态保存携带版本号，409 时保留草稿并给出重新加载入口；
// - 详情内展示站点管理员联系方式（来自站点设置），供管理员处理时参考。
//
// 未保存拦截：详情弹窗内的草稿在关闭时提示，不静默丢弃。

import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ApiError } from "../../app/api";
import { Dialog } from "../../components/ui/dialog";
import { AdminHeading, AdminLoad, date, Pagination, useAdminResource } from "../../app/admin/admin-ui";
import { SearchInput } from "../../components/ui/search-input";
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_STATUSES,
  saveFeedback,
  type AdminFeedback,
  type AdminFeedbackFilter,
} from "./api";
import "./admin-people.css";

const categoryLabel = (value: string) =>
  FEEDBACK_CATEGORIES.find((item) => item.value === value)?.label ?? value;
const statusLabel = (value: string) =>
  FEEDBACK_STATUSES.find((item) => item.value === value)?.label ?? value;

export function AdminFeedbackContent() {
  const params = useSearchParams();
  const router = useRouter();
  const filter: AdminFeedbackFilter = {
    q: params.get("q") || undefined,
    category: params.get("category") || undefined,
    status: params.get("status") || undefined,
    page: Number(params.get("page") || "1") || 1,
  };
  const resource = useAdminResource<import("./api").AdminFeedbackPage>(
    `/site/admin/suggestions?${new URLSearchParams(params.toString())}`,
  );
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState(filter.q || "");
  // URL 变化（后退、前进、深链）后同步搜索框内容。
  useEffect(() => { setSearch(filter.q || ""); }, [filter.q]);

  function applyFilter(next: AdminFeedbackFilter) {
    const query = new URLSearchParams();
    if (next.q) query.set("q", next.q);
    if (next.category) query.set("category", next.category);
    if (next.status) query.set("status", next.status);
    router.push(`/admin/feedback?${query}`);
  }

  return (
    <>
      <AdminHeading title="意见反馈" />
      <form
        key={params.toString()}
        className="admin-filters"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          applyFilter({
            q: String(form.get("q") || "").trim() || undefined,
            category: String(form.get("category") || "") || undefined,
            status: String(form.get("status") || "") || undefined,
          });
        }}
      >
        <div className="admin-people-field" role="group" aria-label="搜索反馈">
          <span>搜索</span>
          <SearchInput
            label="搜索反馈"
            name="q"
            placeholder="反馈内容"
            maxLength={200}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onClear={() => { setSearch(""); applyFilter({ ...filter, q: undefined }); }}
          />
        </div>
        <label>
          类型
          <select name="category" defaultValue={filter.category || "all"}>
            <option value="all">全部类型</option>
            {FEEDBACK_CATEGORIES.map((item) => (
              <option key={item.value} value={item.value}>{item.label}</option>
            ))}
          </select>
        </label>
        <label>
          状态
          <select name="status" defaultValue={filter.status || "all"}>
            <option value="all">全部状态</option>
            {FEEDBACK_STATUSES.map((item) => (
              <option key={item.value} value={item.value}>{item.label}</option>
            ))}
          </select>
        </label>
        <button className="secondary" type="submit">查询</button>
      </form>
      <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
        <div className="managed-list" aria-label="意见反馈列表">
          {resource.data?.items.map((item) => (
            <button
              type="button"
              className="managed-row suggestion-row"
              key={item.id}
              data-feedback-id={item.id}
              onClick={() => setSelected(item.id)}
            >
              <div className="managed-main">
                <strong>{categoryLabel(item.category)}</strong>
                <p>{item.summary}</p>
                <small>{item.user_name}</small>
              </div>
              <span className="admin-status">{statusLabel(item.status)}</span>
              <time>{date(item.created_at)}</time>
            </button>
          ))}
        </div>
        {resource.data && !resource.data.items.length && (
          <p className="admin-empty">暂无符合条件的反馈</p>
        )}
        {resource.data && (
          <Pagination
            total={resource.data.total}
            page={resource.data.page}
            pageSize={resource.data.page_size}
            change={(page) => {
              const next = new URLSearchParams(params.toString());
              next.set("page", String(page));
              router.push(`/admin/feedback?${next}`);
            }}
          />
        )}
      </AdminLoad>
      {selected && (
        <FeedbackDetail
          key={selected}
          id={selected}
          onClose={() => setSelected(null)}
          onSaved={() => void resource.reload()}
        />
      )}
    </>
  );
}

function FeedbackDetail({
  id,
  onClose,
  onSaved,
}: {
  id: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const resource = useAdminResource<AdminFeedback>(`/site/admin/suggestions/${encodeURIComponent(id)}`);
  const contact = useAdminResource<{ administrator_contact: string }>("/site/contact");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [saved, setSaved] = useState<AdminFeedback | null>(null);
  const value = saved ?? resource.data;
  const dirty = !!status && status !== value?.status;

  function askClose() {
    if (dirty) setDiscard(true);
    else onClose();
  }

  async function submit() {
    if (!value || busy || conflict) return;
    setBusy(true);
    setError("");
    try {
      const updated = await saveFeedback(id, {
        status: status || value.status,
        version: value.version,
      });
      setSaved(updated);
      setStatus("");
      onSaved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存失败，请重试");
      setConflict(reason instanceof ApiError && reason.status === 409);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title="反馈详情"
      busy={busy}
      onClose={askClose}
      restoreFocusSelector={`[data-feedback-id="${id}"]`}
    >
      <div className="managed-dialog-body">
        <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
          {value && (
            <>
              <div className="suggestion-meta">
                <span>{categoryLabel(value.category)}</span>
                <span>{value.user_name}</span>
                <time>{date(value.created_at)}</time>
              </div>
              <div className="suggestion-body">{value.content}</div>
              <form
                className="suggestion-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
              >
                <label>
                  处理状态
                  <select
                    disabled={busy}
                    value={status || value.status}
                    onChange={(event) => setStatus(event.target.value)}
                  >
                    {FEEDBACK_STATUSES.map((item) => (
                      <option key={item.value} value={item.value}>{item.label}</option>
                    ))}
                  </select>
                </label>
                {value.handled_at && (
                  <small>最近由 {value.handled_by || "管理员"} 处理于 {date(value.handled_at)}</small>
                )}
                {error && <p className="form-error" role="alert">{error}</p>}
                {conflict && (
                  <button
                    className="secondary"
                    type="button"
                    onClick={() => {
                      setSaved(null);
                      setStatus("");
                      setConflict(false);
                      setError("");
                      void resource.reload();
                    }}
                  >
                    放弃修改并重新加载
                  </button>
                )}
                {discard && (
                  <div className="admin-inline-confirm confirm-inline" role="alert">
                    <span>放弃尚未保存的状态修改？</span>
                    <button className="secondary" type="button" onClick={() => setDiscard(false)}>
                      继续处理
                    </button>
                    <button className="danger" type="button" onClick={onClose}>
                      放弃修改
                    </button>
                  </div>
                )}
                <div className="managed-actions">
                  <button
                    className="primary"
                    type="submit"
                    disabled={busy || conflict || !dirty}
                  >
                    {busy ? "正在保存" : "保存状态"}
                  </button>
                </div>
              </form>
              {contact.data?.administrator_contact && (
                <div className="feedback-contact-note">
                  <h3>管理员联系方式</h3>
                  <p>{contact.data.administrator_contact}</p>
                </div>
              )}
            </>
          )}
        </AdminLoad>
      </div>
    </Dialog>
  );
}
