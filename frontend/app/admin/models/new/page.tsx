import { redirect } from "next/navigation";

/**
 * 旧「新建供应商」路由的迁移桥。
 *
 * 基线 `/admin/models/new` 用于创建供应商连接，现统一到供应商新建入口，
 * 本路由只跳转，不保留第二套创建表单。
 */
export default function LegacyNewModelPage() {
  redirect("/admin/model-connections/new");
}
