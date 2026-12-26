"use client";

// 模型详情框架（task-96）：模型详情唯一的标题与五分区导航来源。
//
// 负责：
// - 顶部页面标题，取服务端返回的标准模型名称；取回前用骨架表达加载，不猜测名称；
// - 概览 / 价格与成本 / 供应线路 / 用量 / 设置 五个分区导航，选中态按最具体匹配归属；
// - 返回标准模型列表的链接。
//
// 不做的事：不新增全站顶栏或第二套定价入口（后台壳体侧栏已由
// `features/admin-shell/navigation.ts` 统一，`/admin/unified-models/{id}/**` 一律高亮「标准模型」）；
// 不在内容区重复铺页签，各子页也不重复标题与导航。

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useParams, useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getModel, type CatalogModel } from "../../../lib/unified-models";
import { MODEL_DETAIL_SECTIONS, detailSectionHref } from "./detail-sections";
import "./admin-models.css";

export function UnifiedModelDetailFrame({ children }: { children: ReactNode }) {
  const { id } = useParams<{ id: string }>();
  const pathname = usePathname();
  const list = useSearchParams().get("list");
  const back = list === null ? "/admin/unified-models"
    : `/admin/unified-models${list ? `?${new URLSearchParams(list)}` : ""}#model-${id}`;
  const [name, setName] = useState("");

  useEffect(() => {
    if (!id) return;
    let alive = true;
    setName("");
    void getModel(id).then((model: CatalogModel) => {
      if (alive) setName(model.name);
    }).catch(() => {});
    return () => { alive = false; };
  }, [id]);

  /**
   * 分区导航的方向键走查：在相邻分区之间移动焦点，不触发导航。
   *
   * 概览的 href 为空段，焦点落在它时方向键应能走到相邻分区；
   * Home/End 跳到首尾。与后台壳体侧栏的走查行为保持一致。
   *
   * Args:
   *   event: 导航上的键盘事件。
   */
  function onSectionKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
    const links = Array.from(
      event.currentTarget.querySelectorAll<HTMLAnchorElement>("a"),
    );
    if (!links.length) return;
    event.preventDefault();
    const current = links.findIndex((link) => link === document.activeElement);
    const next = event.key === "Home" ? 0
      : event.key === "End" ? links.length - 1
      : (current + (event.key === "ArrowLeft" ? -1 : 1) + links.length) % links.length;
    links[next]?.focus();
  }

  return <>
    <header className="admin-model-detail">
      <div className="admin-model-detail-head">
        <Link href={back} className="admin-back"><ArrowLeft size={15} />标准模型</Link>
        <h1 className="admin-model-title">
          {name ? name : <span className="admin-model-title-skeleton" aria-label="正在加载模型" />}
        </h1>
      </div>
      <nav className="admin-section-nav" aria-label="模型详情分区" onKeyDown={onSectionKeyDown}>
        {MODEL_DETAIL_SECTIONS.map((section) => {
          const href = detailSectionHref(id!, section);
          const Icon = section.icon;
          return <Link key={section.href} href={list === null ? href : `${href}?list=${encodeURIComponent(list)}`}
            aria-current={pathname === href ? "page" : undefined}>
            <Icon size={15} />
            {section.label}
          </Link>;
        })}
      </nav>
    </header>
    {children}
  </>;
}
