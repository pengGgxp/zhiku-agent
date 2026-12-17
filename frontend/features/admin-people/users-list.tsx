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
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { AdminHeading, AdminLoad, Pagination, type Page, useAdminResource } from "../../app/admin/admin-ui";
import { SearchInput } from "../../components/ui/search-input";
import type { AdminUserFilter } from "./api";
import "./admin-people.css";

export function AdminUsersListContent() {
  const params = useSearchParams();
  const router = useRouter();
  const filter: AdminUserFilter = {
    q: params.get("q") || undefined,
    verified: (params.get("verified") as AdminUserFilter["verified"]) || "all",
    status: (params.get("status") as AdminUserFilter["status"]) || "all",
    page: Number(params.get("page") || "1") || 1,
  };
  const resource = useAdminResource<Page<import("./api").AdminUser>>(
    `/site/admin/users?${new URLSearchParams(params.toString())}`,
  );
  const applyFilter = useCallback(
    (next: AdminUserFilter) => {
      const query = new URLSearchParams();
      if (next.q) query.set("q", next.q);
      if (next.verified && next.verified !== "all") query.set("verified", next.verified);
      if (next.status && next.status !== "all") query.set("status", next.status);
      router.push(`/admin/users?${query}`);
    },
    [router],
  );
  const changePage = useCallback(
    (page: number) => {
      const query = new URLSearchParams(params.toString());
      query.set("page", String(page));
      router.push(`/admin/users?${query}`);
    },
    [params, router],
  );
  const [search, setSearch] = useState(filter.q || "");
  // URL 变化（后退、前进、深链）后同步搜索框内容。
  useEffect(() => { setSearch(filter.q || ""); }, [filter.q]);

  return (
    <>
      <AdminHeading title="用户" />
      <form
        key={params.toString()}
        className="admin-filters"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          applyFilter({
            q: String(form.get("q") || "").trim() || undefined,
            verified: (String(form.get("verified") || "all") as AdminUserFilter["verified"]) || "all",
            status: (String(form.get("status") || "all") as AdminUserFilter["status"]) || "all",
          });
        }}
      >
        <div className="admin-people-field" role="group" aria-label="搜索用户">
          <span>搜索</span>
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
        <label>
          邮箱验证
          <select name="verified" defaultValue={filter.verified}>
            <option value="all">全部</option>
            <option value="yes">已验证</option>
            <option value="no">未验证</option>
          </select>
        </label>
        <label>
          账号状态
          <select name="status" defaultValue={filter.status}>
            <option value="all">全部</option>
            <option value="active">正常</option>
            <option value="suspended">已停用</option>
          </select>
        </label>
        <button className="secondary" type="submit">查询</button>
      </form>
      <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
        {resource.data && (
          <>
            <div className="admin-table-wrap">
              <table className="admin-table admin-people-table">
                <thead>
                  <tr>
                    <th>用户</th>
                    <th>邮箱</th>
                    <th>账号状态</th>
                    <th>余额</th>
                    <th>注册时间</th>
                  </tr>
                </thead>
                <tbody>
                  {resource.data.items.map((user) => (
                    <tr key={user.id}>
                      <td>
                        <div className="admin-user-primary">
                          <Link href={`/admin/users/${user.id}`}>{user.name}</Link>
                          <div className="admin-user-badges">
                            {user.is_site_admin && (
                              <span className="admin-user-badge admin-user-admin">站点管理员</span>
                            )}
                            <span className="admin-user-badge">{user.id}</span>
                          </div>
                        </div>
                      </td>
                      <td>
                        {user.email}
                        <small>{user.email_verified ? "已验证" : "未验证"}</small>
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
                      <td>
                        <time>{new Date(user.created_at).toLocaleString("zh-CN", { hour12: false })}</time>
                      </td>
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
    </>
  );
}
