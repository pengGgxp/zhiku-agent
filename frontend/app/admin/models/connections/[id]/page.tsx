import { redirect } from "next/navigation";
import { legacyConnectionHref, legacyConnectionTarget } from "../../../../../features/models/providers/supplier-types";

/**
 * 旧「供应商连接详情」路由的迁移桥。
 *
 * 基线 `/admin/models/connections/{id}`（`ConnectionDetail`）的默认页签是**上游模型列表**，
 * 只有显式 `tab=connection` 才切到连接设置；`add=1` 在模型页签内进入添加流程。
 * 因此按旧真实语义分别落地，不把三种入口一律送到连接设置：
 *
 * - `?tab=connection`                  → `/admin/model-connections/{id}`（连接设置）
 * - 无参数 / `?tab=models`              → `/admin/model-connections/{id}/models`（上游模型列表）
 * - `?add=1`（含 `?tab=models&add=1`）  → `/admin/model-connections/{id}/models?add=1`（列表并打开添加流程）
 *
 * 判定与拼路径集中在 `legacyConnectionTarget` / `legacyConnectionHref`，便于单测覆盖。
 * 旧 `models/{id}`（按线路/映射 ID 展示设置）由 `/admin/models/[id]` 的迁移桥处理；
 * 两条路由的 ID 语义不同（连接 ID vs 映射 ID），不能互相混用。
 */
export default async function LegacyConnectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  redirect(legacyConnectionHref(id, legacyConnectionTarget(query.tab, query.add)));
}
