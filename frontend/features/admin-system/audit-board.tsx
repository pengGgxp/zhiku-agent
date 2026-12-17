/** 站点审计内容组件（`/admin/audit`）。
 *
 * 依据 docs/admin-experience.md 第 3、7、8 节：只读列表，筛选值与 URL 双向同步
 * （刷新/前进后退恢复筛选，提交写回，变化后回到第一页），空态与分页沿用后台统一控件。
 * 页面装配由 app/admin/audit/page.tsx 负责，本组件只负责内容区。
 */

"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Search } from "lucide-react";
import {
  AdminHeading,
  AdminLoad,
  Pagination,
  date,
  type Page,
  useAdminResource,
} from "../../app/admin/admin-ui";
import { useUrlSystemFilters } from "./system-filter-hook";
import { hasAnySystemFilter } from "./system-filters";

type AuditEvent = {
  id: string;
  actor_user_id: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  result: string;
  details: Record<string, unknown>;
  created_at: string;
};

/** 已知动作的中文说明，未收录的动作原样展示。 */
const ACTIONS: Record<string, string> = {
  "search.updated": "更新联网搜索配置",
  "search.tested": "测试联网搜索",
  "auth.login": "登录成功",
  "auth.login_failed": "密码登录失败",
  "auth.login_blocked_suspended": "停用账号登录被阻止",
  "auth.register": "账号注册",
  "auth.logout": "退出登录",
  "auth.password_changed": "修改密码",
  "auth.password_reset": "重置密码",
  "auth.email_verified": "邮箱验证成功",
  "auth.email_verification_failed": "邮箱验证失败",
  "auth.email_delivery_failed": "验证邮件发送失败",
  "auth.oauth_linked": "关联第三方账号",
  "auth.oauth_failed": "第三方授权失败",
  "auth.site_admin_grant": "服务器授予站点权限",
  "auth.site_admin_revoke": "服务器撤销站点权限",
  "auth.wechat_failed": "微信授权失败",
  "auth.wechat_linked": "绑定微信",
  "auth.wechat_unlinked": "解除微信绑定",
  "auth.settings_updated": "更新认证配置",
  "auth.email_test": "测试邮件",
  "user.suspended": "停用用户",
  "user.reactivated": "恢复用户",
  "user.sessions_revoked": "撤销用户会话",
  "user.verification_resent": "重发验证邮件",
  "storage.updated": "更新文件存储配置",
  "storage.tested": "测试文件存储",
  "storage.migrated": "迁移原始文件",
  "storage.quotas_updated": "更新存储额度",
  "storage.granted": "增加存储额度",
  "site.settings_updated": "更新站点设置",
  "site.skill_created": "创建技能",
  "site.skill_updated": "更新技能",
  "site.skill_deleted": "删除技能",
  "user.credits_adjusted": "调整账号积分",
  "user.model_policy_changed": "更新账号模型策略",
  "workspace.credits_adjusted": "调整工作区积分",
  "image_task.resolved": "图片任务核对",
  "image_models.updated": "更新图片模型设置",
  "cloud_computer.settings_updated": "更新云电脑配置",
  "billing.template_updated": "更新平台计费模板",
  "payment.settings_updated": "更新支付渠道设置",
  "payment.recharge_settings_updated": "更新充值设置",
  "models.unified_model_created": "创建标准模型",
  "models.unified_model_updated": "更新标准模型",
  "models.unified_prices_updated": "更新标准模型价格",
  "models.search_default_updated": "更新检索默认模型",
  "models.base_prices_updated": "更新基准价格",
  "models.default_multiplier_updated": "更新供应商默认倍率",
  "models.multiplier_override_updated": "更新线路覆盖倍率",
  "model_connections.created": "创建供应商连接",
  "model_connections.updated": "更新供应商连接",
  "model_connections.deleted": "删除供应商连接",
  "model_connections.discovered": "发现上游模型",
  "model_connections.tested": "测试供应商连接",
  "models.probe_started": "开始模型探测",
  "models.probe_finished": "完成模型探测",
};

/** 结果的中文说明。 */
const RESULTS: Record<string, string> = {
  success: "成功",
  failed: "失败",
  blocked: "已阻止",
  pending: "进行中",
};

/** 对象的中文标签。 */
const TARGET_LABELS: Record<string, string> = {
  user: "用户",
  workspace: "工作区",
  auth_settings: "认证配置",
  site_settings: "站点设置",
  storage: "文件存储",
  search_settings: "联网搜索",
  cloud_computer_settings: "云电脑",
  image_task: "图片任务",
  image_model_settings: "图片模型设置",
  pricing: "计费",
  pricing_template: "平台计费模板",
  payment_config: "支付渠道",
  recharge_config: "充值设置",
  catalog_model: "标准模型",
  model_connection: "供应商连接",
  model_provider: "模型供应商",
  model_probe: "模型探测",
  search_model_settings: "检索默认模型",
  site_skill: "技能",
  suggestion: "建议",
};

/** 动作筛选项。 */
const ACTION_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "全部动作" },
  ...Object.entries(ACTIONS).map(([value, label]) => ({ value, label })),
];

/** 对象筛选项。 */
const TARGET_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "全部" },
  ...Object.entries(TARGET_LABELS).map(([value, label]) => ({ value, label })),
];

/** 结果筛选项。 */
const RESULT_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "全部" },
  { value: "success", label: "成功" },
  { value: "failed", label: "失败" },
  { value: "blocked", label: "已阻止" },
];

/** 把后端的 `target_type` 渲染成可读对象：可定位的给链接，其余给标签。 */
function targetCell(targetType: string, targetId: string | null) {
  const label = TARGET_LABELS[targetType] ?? targetType;
  if (targetType === "user" && targetId) {
    return <Link href={`/admin/users/${targetId}`}>{targetId}</Link>;
  }
  if (targetType === "site_settings") return <Link href="/admin/settings">站点设置</Link>;
  return label;
}

/** 站点审计内容区：标题、筛选、列表、空态与分页。 */
export function AuditBoard() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { values, setFilter, submit, reset, dirty } = useUrlSystemFilters(searchParams);

  // 只读已写回 URL 的筛选（提交/分页后变化），编辑草稿不触发请求，空值不冒充参数。
  const filterQuery = new URLSearchParams();
  for (const key of ["actor_id", "action", "target_type", "result", "from_date", "to_date", "page", "page_size"] as const) {
    const value = searchParams.get(key);
    if (value) filterQuery.set(key, value);
  }
  const { data, loading, error, reload } = useAdminResource<Page<AuditEvent>>(
    filterQuery.size ? `/site/admin/audit?${filterQuery}` : "/site/admin/audit",
  );

  return (
    <>
      <AdminHeading title="站点审计">
        <span>保留最近一年记录</span>
      </AdminHeading>
      <form
        className="admin-filters"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <label>
          操作者 ID
          <input
            name="actor_id"
            placeholder="用户 ID"
            value={values.actor_id}
            onChange={(event) => setFilter("actor_id", event.target.value)}
          />
        </label>
        <label>
          动作
          <select name="action" value={values.action} onChange={(event) => setFilter("action", event.target.value)}>
            {ACTION_OPTIONS.map((option) => (
              <option value={option.value} key={option.value || "all"}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          对象
          <select
            name="target_type"
            value={values.target_type}
            onChange={(event) => setFilter("target_type", event.target.value)}
          >
            {TARGET_OPTIONS.map((option) => (
              <option value={option.value} key={option.value || "all"}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          结果
          <select name="result" value={values.result} onChange={(event) => setFilter("result", event.target.value)}>
            {RESULT_OPTIONS.map((option) => (
              <option value={option.value} key={option.value || "all"}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          开始日期
          <input
            name="from_date"
            type="date"
            value={values.from_date.slice(0, 10)}
            onChange={(event) =>
              setFilter("from_date", event.target.value ? `${event.target.value}T00:00:00` : "")
            }
          />
        </label>
        <label>
          结束日期（不含）
          <input
            name="to_date"
            type="date"
            value={values.to_date.slice(0, 10)}
            onChange={(event) =>
              setFilter("to_date", event.target.value ? `${event.target.value}T00:00:00` : "")
            }
          />
        </label>
        <button type="submit" className="secondary">
          <Search size={16} />
          查询
        </button>
        <button
          type="button"
          className="secondary"
          onClick={reset}
          disabled={!hasAnySystemFilter(values) && !dirty}
        >
          重置
        </button>
      </form>
      <AdminLoad loading={loading} error={error} retry={reload}>
        {data && (
          <>
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th scope="col">时间</th>
                    <th scope="col">动作</th>
                    <th scope="col">操作者</th>
                    <th scope="col">目标</th>
                    <th scope="col">结果</th>
                    <th scope="col">摘要</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((event) => (
                    <tr key={event.id}>
                      <td>
                        <time dateTime={event.created_at}>{date(event.created_at)}</time>
                      </td>
                      <td>{ACTIONS[event.action] || event.action}</td>
                      <td>
                        {event.actor_user_id ? (
                          <Link href={`/admin/users/${event.actor_user_id}`}>{event.actor_user_id}</Link>
                        ) : (
                          "未认证"
                        )}
                      </td>
                      <td>{targetCell(event.target_type, event.target_id)}</td>
                      <td>
                        <span className="admin-status" data-danger={event.result !== "success"}>
                          {RESULTS[event.result] || event.result}
                        </span>
                      </td>
                      <td className="admin-audit-details">
                        {Object.keys(event.details).length ? (
                          <details>
                            <summary>查看摘要</summary>
                            <pre>{JSON.stringify(event.details, null, 2)}</pre>
                          </details>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!data.items.length && <p className="admin-empty">没有符合条件的审计记录</p>}
            <Pagination
              total={data.total}
              page={data.page}
              pageSize={data.page_size}
              change={(page) => {
                const next = new URLSearchParams(filterQuery);
                next.set("page", String(page));
                router.push(`/admin/audit?${next}`);
              }}
            />
          </>
        )}
      </AdminLoad>
    </>
  );
}
