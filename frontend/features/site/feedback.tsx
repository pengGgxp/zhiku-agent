"use client";

// 意见反馈管理（task-100）：筛选、列表、详情与状态处理的完整流程。
//
// 职责：
// - 搜索、类型与状态筛选写入 URL，刷新与后退可恢复，筛选在分页前执行；
// - 列表与反馈原文并排核查，窄屏按选中项进入详情；
// - 详情内处理状态保存携带版本号，409 时保留草稿并给出重新加载入口；
// - 详情内展示站点管理员联系方式（来自站点设置），供管理员处理时参考。
//
// 切换反馈与筛选时统一由后台未保存守卫保护草稿。

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useAdminChanges, useAdminNavigate } from "../admin/admin-changes";
import { FilterMenu } from "../../components/ui/filter-menu";
import { ApiError } from "../../lib/http/api";
import { AdminHeading, AdminLoad, date, Pagination, useAdminResource } from "../admin/admin-ui";
import { SearchInput } from "../../components/ui/search-input";
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_STATUSES,
  saveFeedback,
  type AdminFeedback,
} from "../auth/users/api";
import {
  buildFeedbackQuery,
  normalizeFeedbackFilter,
  readFeedbackFilter,
  type FeedbackFilter,
} from "./feedback-filters";
import "../auth/users/admin-people.css";
import "../admin/platform-content.css";

const categoryLabel = (value: string) =>
  FEEDBACK_CATEGORIES.find((item) => item.value === value)?.label ?? value;
const statusLabel = (value: string) =>
  FEEDBACK_STATUSES.find((item) => item.value === value)?.label ?? value;

export function AdminFeedbackContent() {
  const params = useSearchParams();
  const navigate = useAdminNavigate();
  // 规范化筛选：剔除 "all"、空值与旧链接中的非法值，只保留后端接受的有效参数。
  const filter = readFeedbackFilter(params.toString());
  const resource = useAdminResource<import("../auth/users/api").AdminFeedbackPage>(
    `/site/admin/suggestions?${buildFeedbackQuery(filter)}`,
  );
  const selected = resource.data?.items.find(item => item.id === params.get("item"))?.id;
  const current = selected ?? resource.data?.items[0]?.id;
  const [search, setSearch] = useState(filter.q || "");
  // URL 变化（后退、前进、深链）后同步搜索框内容。
  useEffect(() => { setSearch(filter.q || ""); }, [filter.q]);

  function applyFilter(next: FeedbackFilter) {
    navigate(`/admin/feedback?${buildFeedbackQuery(normalizeFeedbackFilter(next))}`);
  }

  return (
    <>
      <AdminHeading title="意见反馈" />
      <form
        key={params.toString()}
        className="admin-filters"
        onSubmit={(event) => {
          event.preventDefault();
          applyFilter({...filter, q:search, page:1});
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
        <FilterMenu label="类型" value={filter.category || "all"} options={[{value:"all",label:"全部类型"},...FEEDBACK_CATEGORIES]}
          onChange={category => applyFilter({...filter,category,q:search,page:1})} />
        <FilterMenu label="状态" value={filter.status || "all"} options={[{value:"all",label:"全部状态"},...FEEDBACK_STATUSES]}
          onChange={status => applyFilter({...filter,status,q:search,page:1})} />
        <button className="secondary" type="submit">查询</button>
      </form>
      <div className="people-desk" data-open={!!selected}>
      <div className="people-roster">
      <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
        <div className="managed-list" aria-label="意见反馈列表">
          {resource.data?.items.map((item) => (
            <button
              type="button"
              className="managed-row suggestion-row"
              key={item.id}
              data-feedback-id={item.id}
              aria-pressed={item.id === current}
              onClick={() => navigate(`/admin/feedback?${buildFeedbackQuery(filter)}&item=${item.id}`)}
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
              // 分页只改变页码，保留当前有效筛选；不回传 "all" 或非法值。
              navigate(
                `/admin/feedback?${buildFeedbackQuery({ ...filter, page })}`,
              );
            }}
          />
        )}
      </AdminLoad>
      </div>
      {current && (
        <FeedbackDetail
          key={`${params}:${current}`}
          id={current}
          onClose={() => navigate(`/admin/feedback?${buildFeedbackQuery(filter)}`)}
          onSaved={() => void resource.reload()}
        />
      )}
      </div>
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
  const [saved, setSaved] = useState<AdminFeedback | null>(null);
  const value = saved ?? resource.data;
  const dirty = !!status && status !== value?.status;

  useAdminChanges(dirty,busy);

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
    <article className="people-inspector">
      <button type="button" className="admin-back secondary" onClick={onClose}>返回反馈列表</button>
      <h2>反馈详情</h2>
      <div>
        <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
          {value && (
            <>
              <div className="suggestion-meta">
                <span>{categoryLabel(value.category)}</span>
                <Link className="admin-back" href={`/admin/users/${value.user_id}`}>{value.user_name}</Link>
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
                <div className="desk-tabs" role="group" aria-label="处理状态">
                  {FEEDBACK_STATUSES.map(item => <button type="button" disabled={busy}
                    key={item.value} aria-pressed={(status || value.status) === item.value}
                    onClick={() => setStatus(item.value)}>{item.label}</button>)}
                </div>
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
                <div className="managed-actions">
                  {dirty && <button className="secondary" type="button" disabled={busy} onClick={() => setStatus("")}>放弃修改</button>}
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
    </article>
  );
}
