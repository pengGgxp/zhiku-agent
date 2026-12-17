// 站点设置页（task-100）：公告已拆分到独立路由，业务实现位于 features/admin-people。
// 本页只负责装配注册赠送与管理员联系方式。
import { AdminSiteSettingsContent } from "../../../features/admin-people/site-settings";

export default function AdminSiteSettingsPage() {
  return <AdminSiteSettingsContent />;
}
