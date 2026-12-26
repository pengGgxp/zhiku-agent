"use client";

// 用户列表（task-100）：筛选、分页与列表呈现，业务实现位于 features/admin-people。
//
// 职责：
// - 搜索、邮箱验证与账号状态筛选写入 URL，刷新与后退可恢复；
// - 列表按任务书保留用户、邮箱、账号状态、余额、注册时间，并给出站点管理员标识；
// - 行内只提供进入详情的入口，停用/恢复等破坏性操作一律在详情内确认后执行。
//
// 复用：后台壳体的 `AdminHeading`、`AdminLoad`、`Pagination`、`useAdminResource`，
// 以及 `components/ui/search-input` 的搜索控件（桌面 40px、窄屏 44px、清除回焦）。

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { FilterMenu } from "../../../components/ui/filter-menu";
import { useAdminNavigate } from "../../admin/admin-changes";
import { AdminUserDetailContent } from "./user-detail";
import { useCallback, useEffect, useState } from "react";
import { AdminHeading, AdminLoad, Pagination, type Page, useAdminResource } from "../../admin/admin-ui";
import { SearchInput } from "../../../components/ui/search-input";
import type { AdminUserFilter } from "./api";
import "./admin-people.css";

export function AdminUsersListContent() {
  const params = useSearchParams();
  const navigate = useAdminNavigate();
  const query = new URLSearchParams(params);
  query.delete("user");
  const listPath = `/admin/users?${query}`;
  const filter: AdminUserFilter = {
    q: params.get("q") || undefined,
    verified: (params.get("verified") as AdminUserFilter["verified"]) || "all",
    status: (params.get("status") as AdminUserFilter["status"]) || "all",
    page: Number(params.get("page") || "1") || 1,
  };
  const resource = useAdminResource<Page<import("./api").AdminUser>>(
    `/site/admin/users?${query}`,
  );
  const selected = params.get("user");
  const active = resource.data?.items.find(item => item.id === selected) ?? resource.data?.items[0];
  const applyFilter = useCallback(
    (next: AdminUserFilter) => {
      const query = new URLSearchParams();
      if (next.q) query.set("q", next.q);
      if (next.verified && next.verified !== "all") query.set("verified", next.verified);
      if (next.status && next.status !== "all") query.set("status", next.status);
      navigate(`/admin/users?${query}`);
    },
    [navigate],
  );
  const changePage = useCallback(
    (page: number) => {
      const query = new URLSearchParams(params.toString());
      query.set("page", String(page));
      query.delete("user");
      navigate(`/admin/users?${query}`);
    },
    [params, navigate],
  );
  const [search, setSearch] = useState(filter.q || "");
  // URL 变化（后退、前进、深链）后同步搜索框内容。
  useEffect(() => { setSearch(filter.q || ""); }, [filter.q]);

  return (
    <>
      <AdminHeading title="用户"><span>{resource.data && `${resource.data.total} 个账号`}</span></AdminHeading>
      <div className="people-desk" data-open={!!selected && active?.id === selected}>
      <div className="people-roster">
      <form
        key={params.toString()}
        className="admin-filters"
        onSubmit={(event) => {
          event.preventDefault();
          applyFilter({ ...filter, q: search.trim() });
        }}
      >
        <div className="admin-people-field" role="group" aria-label="搜索用户">
          <SearchInput
            label="搜索用户"
            name="q"
            placeholder="邮箱、姓名或用户 ID"
            maxLength={200}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onClear={() => { setSearch(""); applyFilter({ ...filter, q: undefined }); }}
          />
        </div>
        <FilterMenu label="邮箱验证" value={filter.verified || "all"} options={[{value:"all",label:"全部邮箱"},{value:"yes",label:"已验证"},{value:"no",label:"未验证"}]}
          onChange={verified => applyFilter({...filter, q:search.trim(), verified:verified as AdminUserFilter["verified"]})} />
        <FilterMenu label="账号状态" value={filter.status || "all"} options={[{value:"all",label:"全部状态"},{value:"active",label:"正常"},{value:"suspended",label:"已停用"}]}
          onChange={status => applyFilter({...filter, q:search.trim(), status:status as AdminUserFilter["status"]})} />
        <button className="secondary" type="submit">查询</button>
      </form>
      <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
        {resource.data && (
          <>
            <div className="admin-table-wrap">
              <table className="admin-table people-index">
                <thead>
                  <tr>
                    <th>用户</th>
                    <th>账号状态</th>
                    <th>余额</th>
                  </tr>
                </thead>
                <tbody>
                  {resource.data.items.map((user) => (
                    <tr key={user.id} data-current={user.id === active?.id}>
                      <td>
                        <div className="admin-user-primary">
                          <Link scroll={false} aria-current={user.id === active?.id || undefined} href={`${listPath}&user=${user.id}`}>{user.name || user.email}</Link>
                          <small>{user.email}{!user.email_verified && " · 未验证"}</small>
                          <div className="admin-user-badges">
                            {user.is_site_admin && (
                              <span className="admin-user-badge admin-user-admin">站点管理员</span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td>
                        <span
                          className="admin-status"
                          data-danger={user.is_suspended}
                        >
                          {user.is_suspended ? "已停用" : "正常"}
                        </span>
                      </td>
                      <td>{user.credits.balance}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!resource.data.items.length && (
              <p className="admin-empty">没有符合条件的用户</p>
            )}
            <Pagination
              total={resource.data.total}
              page={resource.data.page}
              pageSize={resource.data.page_size}
              change={changePage}
            />
          </>
        )}
      </AdminLoad>
      </div>
      {active && <article className="people-inspector">
        <Link href={listPath} className="admin-back">返回名单</Link>
        <AdminUserDetailContent key={`${params}:${active.id}`} selectedId={active.id} refreshList={resource.reload} />
      </article>}
      </div>
    </>
  );
}
