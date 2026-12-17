// 模型详情的五个分区（task-96）。
//
// 这里定义模型详情页内分区的唯一事实来源：概览 / 价格与成本 / 供应线路 / 用量 / 设置。
// 布局（`app/admin/unified-models/[id]/layout.tsx`）渲染这份导航；各子页不再重复标题
// 与导航，只渲染自己的内容区。
//
// 注意：这是**页内分区导航**，与后台壳体侧栏（`features/admin-shell/navigation.ts`）
// 是两套职责——壳体管全站入口与唯一选中态，本文件只管一个模型详情内部的分区。

import type { LucideIcon } from "lucide-react";
import { FileBarChart, Coins, Network, Activity, Settings2 } from "lucide-react";

/** 单个分区；`href` 是相对模型详情的路径段（`""` 表示概览本身）。 */
export type DetailSection = {
  href: string;
  label: string;
  icon: LucideIcon;
};

/** 模型详情的五个分区，顺序即导航顺序。 */
export const MODEL_DETAIL_SECTIONS: DetailSection[] = [
  { href: "", label: "概览", icon: FileBarChart },
  { href: "/pricing", label: "价格与成本", icon: Coins },
  { href: "/lines", label: "供应线路", icon: Network },
  { href: "/usage", label: "用量", icon: Activity },
  { href: "/settings", label: "设置", icon: Settings2 },
];

/**
 * 拼接模型详情某个分区的完整路由。
 *
 * Args:
 *   modelId: 标准模型 ID（标准模型 UUID）。
 *   section: 目标分区。
 */
export function detailSectionHref(modelId: string, section: DetailSection) {
  return `/admin/unified-models/${encodeURIComponent(modelId)}${section.href}`;
}

/**
 * 拼接模型详情某个分区的完整路由（按路径段直拼）。
 *
 * 供业务组件在需要指向某个分区时使用，避免各组件各自拼装路由。
 *
 * Args:
 *   modelId: 标准模型 ID。
 *   href: 相对路径段，空串表示概览本身。
 */
export function detailPath(modelId: string, href: string) {
  return `/admin/unified-models/${encodeURIComponent(modelId)}${href}`;
}
