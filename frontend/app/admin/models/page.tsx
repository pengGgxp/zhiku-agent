import { redirect } from "next/navigation";

/**
 * 旧「模型管理」列表的迁移桥。
 *
 * 基线 `/admin/models` 实际列出供应商，现已统一到供应商入口，
 * 本路由只跳转，不保留第二套可编辑列表。
 */
export default function LegacyModelsPage() {
  redirect("/admin/model-connections");
}
