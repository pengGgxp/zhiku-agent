/**
 * 用户与运营（用户、反馈、公告）的后端契约与请求封装。
 *
 * 与 `lib/unified-models` 一致：金额、倍率等数值以服务端返回的原始形态使用，
 * 界面只负责呈现与校验。写操作统一携带读到的版本号，服务端拒绝陈旧版本，
 * 避免并发覆盖。
 */
import { request } from "../../app/api";

/** 用户列表与详情共用的用户对象。 */
export type AdminUser = {
  id: string;
  email: string;
  name: string;
  email_verified: boolean;
  email_verified_at: string | null;
  is_suspended: boolean;
  is_site_admin: boolean;
  created_at: string;
  active_sessions: number;
  login_methods: { password: boolean; wechat: boolean; other_oauth: boolean };
  credits: { balance: number; lifetime_granted: number; lifetime_spent: number };
  model_policy: {
    available_models: string[];
    default_model: string | null;
    billing_multiplier_percent: number;
    version: number;
  };
};

/** 用户列表分页结构。 */
export type AdminUserPage = {
  items: AdminUser[];
  total: number;
  page: number;
  page_size: number;
};

/** 用户列表筛选参数。空值表示不筛选。 */
export type AdminUserFilter = {
  q?: string;
  verified?: "all" | "yes" | "no";
  status?: "all" | "active" | "suspended";
  page?: number;
};

/** 用户可用的线路（`SiteModelProvider` 读模型）的精简形态。 */
export type AdminPolicyLine = {
  id: string;
  name: string;
  model_id: string;
  model_name: string;
  connection_name: string;
  enabled: boolean;
  supports_chat: boolean;
  effective_multiplier: string | null;
  published: boolean;
  version: number;
};

/** 用户模型策略保存载荷，字段与 `UserModelPolicyUpdate` 一致。 */
export type AdminModelPolicyWrite = {
  available_models: string[];
  default_model: string | null;
  billing_multiplier_percent: number;
  version: number;
};

/** 站点设置读对象（含公告字段，供公告页读取与版本保护）。 */
export type SiteSettings = {
  version: number;
  signup_credits: number;
  administrator_contact: string;
  announcement_title: string;
  announcement_body: string;
  announcement_published: boolean;
  announcement_revision: number;
  announcement_updated_at: string | null;
};

/** 公告状态（与站点设置中的公告字段同源）。 */
export type Announcement = {
  title: string;
  body: string;
  published: boolean;
  /** 公告修订号；每次公告字段变化都会递增，用于并发保护。 */
  revision: number;
  updated_at: string | null;
};

/** 公告保存载荷：只携带本页拥有的字段，服务端按整体版本校验。 */
export type AnnouncementWrite = {
  announcement_title: string;
  announcement_body: string;
  announcement_published: boolean;
  version: number;
};

/** 意见反馈条目。 */
export type AdminFeedback = {
  id: string;
  category: string;
  summary: string;
  content: string;
  status: string;
  version: number;
  user_name: string;
  created_at: string;
  handled_at: string | null;
  handled_by: string | null;
};

export type AdminFeedbackPage = {
  items: AdminFeedback[];
  total: number;
  page: number;
  page_size: number;
};

export type AdminFeedbackFilter = {
  q?: string;
  category?: string;
  status?: string;
  page?: number;
};

/** 反馈状态：与后端一致。 */
export const FEEDBACK_STATUSES: { value: string; label: string }[] = [
  { value: "pending", label: "待处理" },
  { value: "processing", label: "处理中" },
  { value: "resolved", label: "已处理" },
];

/** 反馈类型：与后端一致。 */
export const FEEDBACK_CATEGORIES: { value: string; label: string }[] = [
  { value: "feature", label: "功能建议" },
  { value: "problem", label: "使用问题" },
  { value: "other", label: "其他" },
];

/** 公告状态文案。 */
export const ANNOUNCEMENT_STATES = {
  published: "已发布",
  draft: "未发布（仅管理员可见）",
} as const;

function json(body: unknown, method = "PUT") {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function query(filter: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) {
    if (value) params.set(key, value);
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** 读取用户列表（筛选在服务端分页前执行）。 */
export function listUsers(filter: AdminUserFilter = {}) {
  return request<AdminUserPage>(
    `/site/admin/users${query({
      q: filter.q,
      verified: filter.verified,
      status: filter.status,
      page: filter.page ? String(filter.page) : undefined,
    })}`,
  );
}

/** 读取单个用户。 */
export function getUser(id: string) {
  return request<AdminUser>(`/site/admin/users/${encodeURIComponent(id)}`);
}

/** 保存用户模型策略；携带读到的版本，陈旧版本由服务端拒绝。 */
export function saveUserModelPolicy(id: string, payload: AdminModelPolicyWrite) {
  return request<AdminUser>(
    `/site/admin/users/${encodeURIComponent(id)}/model-policy`,
    json(payload),
  );
}

/** 更新用户账号状态（停用/恢复）。 */
export function updateUserStatus(
  id: string,
  payload: { suspended: boolean; reason_code: string },
) {
  return request<AdminUser>(
    `/site/admin/users/${encodeURIComponent(id)}/status`,
    json(payload),
  );
}

/** 撤销用户全部有效会话。 */
export function revokeUserSessions(id: string) {
  return request<{ revoked: number }>(
    `/site/admin/users/${encodeURIComponent(id)}/revoke-sessions`,
    { method: "POST" },
  );
}

/** 重发邮箱验证邮件（可能真实发送邮件，由管理员确认后调用）。 */
export function resendUserVerification(id: string) {
  return request<{ message: string }>(
    `/site/admin/users/${encodeURIComponent(id)}/resend-verification`,
    { method: "POST" },
  );
}

/** 读取站点设置（含公告字段，供公告页读取与版本保护）。 */
export function getSiteSettings() {
  return request<SiteSettings>("/site/admin/settings");
}

/**
 * 站点设置写载荷：字段与后端 `SettingsInput` 一致。
 *
 * 公告字段与站点设置字段共享同一资源和整体版本号。各页保存时都回传它读到的
 * 完整对象（未拥有的字段保持原值不变），版本号则是它读取时的版本；只要期间
 * 另一页保存过，版本就不匹配，服务端返回 409，从而避免用旧版本静默覆盖并发改动。
 */
export type SiteSettingsWrite = {
  signup_credits: number;
  administrator_contact: string;
  announcement_title: string;
  announcement_body: string;
  announcement_published: boolean;
  version: number;
};

export function saveSiteSettings(payload: SiteSettingsWrite) {
  return request<SiteSettings>("/site/admin/settings", json(payload));
}

/** 读取反馈列表。 */
export function listFeedback(filter: AdminFeedbackFilter = {}) {
  return request<AdminFeedbackPage>(
    `/site/admin/suggestions${query({
      q: filter.q,
      category: filter.category,
      status: filter.status,
      page: filter.page ? String(filter.page) : undefined,
    })}`,
  );
}

/** 读取单条反馈。 */
export function getFeedback(id: string) {
  return request<AdminFeedback>(`/site/admin/suggestions/${encodeURIComponent(id)}`);
}

/** 保存反馈处理状态；携带版本，防止并发覆盖。 */
export function saveFeedback(id: string, payload: { status: string; version: number }) {
  return request<AdminFeedback>(
    `/site/admin/suggestions/${encodeURIComponent(id)}`,
    json(payload),
  );
}
