/** 技能管理列表（`/admin/skills`）内容组件。
 *
 * 管理员维护站点 Skill：按名称搜索、按市场状态筛选、分页浏览，进入详情编辑或新建。
 * 列表展示上架状态与注册时自动安装标记，空结果、加载、失败各有明确表达
 * （docs/ui-ux-spec.md）。业务实现集中在此，页面只做装配。
 */

"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { FilterMenu } from "../../../components/ui/filter-menu";
import { useRouter, useSearchParams } from "next/navigation";
import { Plus, Search } from "lucide-react";
import { AdminHeading, AdminLoad, date, Pagination } from "../../admin/admin-ui";
import { fetchSkills } from "../../admin/resources/resources-api";
import type { SkillPage } from "../../admin/resources/resources-types";
import "../../admin/platform-content.css";

/** 挂载 Skill 列表查询；筛选变化时重新读取。 */
function useSkills(query: string) {
  const [state, setState] = useState<{ data: SkillPage | null; error: string; loading: boolean }>({
    data: null, error: "", loading: true,
  });
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let alive = true;
    setState((prev) => ({ ...prev, loading: true, error: "" }));
    fetchSkills(query)
      .then((result) => { if (alive) setState({ data: result, error: "", loading: false }); })
      .catch((caught: unknown) => {
        if (!alive) return;
        setState({ data: null, error: caught instanceof Error ? caught.message : "加载失败", loading: false });
      });
    return () => { alive = false; };
  }, [query, reloadKey]);
  const reload = useCallback(() => setReloadKey((key) => key + 1), []);
  return { data: state.data, error: state.error, loading: state.loading, reload };
}

/** 技能列表内容区；页面装配由 app/admin/skills/page.tsx 负责。 */
export function SkillsBoard() {
  const params = useSearchParams();
  const router = useRouter();
  const resource = useSkills(`?${params}`);

  function applyFilters(next: URLSearchParams) {
    router.push(`/admin/skills?${next}`);
  }

  function changePage(page: number) {
    const next = new URLSearchParams(params);
    next.set("page", String(page));
    router.push(`/admin/skills?${next}`);
  }

  return <>
    <AdminHeading title="Skill 管理">
      <Link className="primary" href="/admin/skills/new"><Plus size={16} />新建 Skill</Link>
    </AdminHeading>
    <form key={params.toString()} className="admin-filters" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const next = new URLSearchParams();
      for (const [key, value] of data) if (value !== "" && value !== "all") next.set(key, String(value));
      applyFilters(next);
    }}>
      <label>搜索<input name="q" aria-label="搜索 Skill" placeholder="名称" maxLength={200} defaultValue={params.get("q") ?? ""} /></label>
      <input type="hidden" name="published" value={params.get("published") ?? "all"} />
      <FilterMenu label="市场状态" value={params.get("published") ?? "all"} options={[{value:"all",label:"全部状态"},{value:"true",label:"已上架"},{value:"false",label:"未上架"}]}
        onChange={value => {
          const next = new URLSearchParams(params);
          next.delete("page");
          if (value === "all") next.delete("published"); else next.set("published",value);
          applyFilters(next);
        }} />
      <button className="secondary" type="submit"><Search size={16} />查询</button>
    </form>
    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      <div className="managed-list" aria-label="Skill 列表">
        {resource.data?.items.map(skill => <Link className="managed-row" href={`/admin/skills/${skill.id}`} key={skill.id}>
          <div className="managed-main"><strong>{skill.name}</strong><p>{skill.description}</p></div>
          <span className="admin-status">{skill.published ? "已上架" : "未上架"}{skill.auto_install_on_signup && " · 注册时自动安装"}</span>
          <time>{date(skill.updated_at)}</time>
        </Link>)}
      </div>
      {resource.data && !resource.data.items.length && <p className="admin-empty">暂无符合条件的 Skill</p>}
      {resource.data && <Pagination total={resource.data.total} page={resource.data.page} pageSize={resource.data.page_size} change={changePage} />}
    </AdminLoad>
  </>;
}
