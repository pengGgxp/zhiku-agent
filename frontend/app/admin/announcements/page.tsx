// 公告页（task-100）：公告从站点设置拆出后的独立路由。
// 业务实现位于 features/admin-people，本页只负责装配。
import { AdminAnnouncementsContent } from "../../../features/admin-people/announcements";

export default function AdminAnnouncementsPage() {
  return <AdminAnnouncementsContent />;
}
