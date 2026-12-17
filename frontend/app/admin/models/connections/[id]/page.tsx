import { redirect } from "next/navigation";
import type { Metadata } from "next";

/**
 * 旧「供应商连接详情」路由的迁移桥。
 *
 * 基线 `/admin/models/connections/{id}` 用 `tab=connection` / `tab=models` 与
 * `add=1` 区分连接设置、线路列表与添加流程。迁移后：
 * - 连接设置 → `/admin/model-connections/{id}`；
 * - 线路列表 / 添加模型 → `/admin/model-connections/{id}/models`。
 *
 * 旧 `models/{id}`（按线路/映射 ID 展示设置）由 `/admin/models/[id]` 的迁移桥处理，
 * 两条路由的 ID 语义不同（连接 ID vs 映射 ID），不能互相混用。
 */
export function generateMetadata({ params }: { params: Promise<{ id: string }> }): Metadata {
  return { title: "供应商连接" };
}

export default async function LegacyConnectionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  redirect(`/admin/model-connections/${encodeURIComponent(id)}`);
}
