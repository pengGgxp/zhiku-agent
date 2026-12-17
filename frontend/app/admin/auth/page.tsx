// 认证与登录页：仅装配内容组件，业务实现位于 features/admin-system。
import { SiteAuthConsole } from "../../../features/admin-system/site-auth-console";

export default function SiteAuthenticationPage() {
  return <SiteAuthConsole />;
}
