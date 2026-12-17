import { redirect } from "next/navigation";

/**
 * 旧「检索默认模型」路由的迁移桥。
 *
 * 默认模型已统一到 `/admin/default-models`；本路由只跳转到该页的检索区，
 * 不再暴露第二套可编辑页面，也不承载任何写操作。
 */
export default function SearchDefaultsLegacyPage() {
  redirect("/admin/default-models?section=search");
}
