/** 后台概览内容组件（`/admin`）。
 *
 * 依据 docs/admin-experience.md 第 3 节与 docs/admin-operations-api.md：
 * 首屏优先给可扫读的今日指标、账号状态、站点就绪、可执行待办与服务状态；
 * 只读，不做写操作。口径说明紧跟数字，避免管理员误读。
 * 页面装配由 app/admin/page.tsx 负责，本组件只负责内容区。
 */

"use client";

import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { AdminHeading, AdminLoad, number, useAdminResource } from "../../app/admin/admin-ui";
import type { ConfigurationStatus, ModelUsageSummary, OverviewData, OverviewTodo } from "./operations-types";
import "./operations.css";

/** 待办标题，按后端 key 映射为管理员任务语义。 */
const TODO_LABELS: Record<OverviewTodo["key"], string> = {
  pending_feedback: "待处理反馈",
  image_review: "图片任务需核对",
  pending_settlements: "待扣记录",
  blocked_models: "未就绪模型",
};

/** 待办直达目标：后端给出基础 href，图片核对补上核对区深链。
 *
 * 后端 `image_review` 的 href 指向默认模型页；图片核对区在该页的
 * `?section=image-review` 深链，前端按确认的格式补全，与供应商侧实现一致。
 */
const TODO_HREFS: Partial<Record<OverviewTodo["key"], string>> = {
  image_review: "/admin/default-models?section=image-review",
};

/** 待办描述，说明每类待办的实际含义。 */
const TODO_HINTS: Record<OverviewTodo["key"], string> = {
  pending_feedback: "用户提交的反馈，等待管理员处理",
  image_review: "结果不确定或保存失败的图片任务，需要人工核对",
  // 待扣记录按待扣用量请求统计；目标页只提供同口径的待扣用量汇总，
  // 不逐笔展示待扣请求明细，避免与列表页的逐笔用法混为一谈。
  pending_settlements: "已产生但尚未完成扣减的用量；目标页只给出待扣用量汇总",
  blocked_models: "部分就绪与未就绪的标准模型，需要补齐配置",
};

/** 配置状态文案，不表达运行健康。 */
const CONFIG_LABELS: Record<ConfigurationStatus, string> = {
  configured: "已配置",
  disabled: "未启用",
  incomplete: "配置不完整",
  unknown: "状态未知",
};

/** 配置状态的语义标识，仅配合文字与图标，不单独承载含义。 */
const CONFIG_SEMANTIC: Record<ConfigurationStatus, string> = {
  configured: "success",
  disabled: "neutral",
  incomplete: "warning",
  unknown: "neutral",
};

/** 服务展示名，覆盖后端五个服务 key。 */
const SERVICE_LABELS: Record<OverviewData["services"][number]["key"], string> = {
  model_serving: "模型服务",
  web_search: "联网搜索",
  storage: "文件存储",
  payments: "支付",
  cloud_computer: "云电脑",
};

/** 概览内容区：标题、加载与错误态由本组件统一承载，页面只负责装配。 */
export function AdminOverviewContent() {
  const { data, error, loading, reload } = useAdminResource<OverviewData>(
    "/site/admin/operations/overview",
  );

  return (
    <>
      <AdminHeading title="站点概览" />
      <AdminLoad error={error} loading={loading} retry={reload}>
        {data && (
          <>
            <TodayMetrics data={data} />
            <AccountStatus data={data} />
            <ModelReadiness data={data} />
            <Todos data={data} />
            <Services data={data} />
            <RecentChanges data={data} />
          </>
        )}
      </AdminLoad>
    </>
  );
}

/** 今日指标：计量活跃账号、模型调用、今日消费积分，附准确口径。 */
function TodayMetrics({ data }: { data: OverviewData }) {
  const today = data.today;
  const usage: ModelUsageSummary = today.model_usage;
  return (
    <section className="admin-operations-section">
      <h2>今日指标</h2>
      <p className="admin-operations-section-note">按 {today.timezone} 自然日，截至当前查询时间。</p>
      <dl className="admin-metrics">
        <div>
          <dt>计量活跃账号</dt>
          <dd>{number(today.metered_active_accounts)}</dd>
          <small className="admin-metric-hint">窗口内有正实测用量的去重账号，不代表在线人数。</small>
        </div>
        <div>
          <dt>活跃账号</dt>
          <dd>{number(today.active_accounts)}</dd>
          <small className="admin-metric-hint">窗口内成功登入或有正计量用量的去重账号，不代表在线人数。</small>
        </div>
        <div>
          <dt>模型调用</dt>
          <dd>{number(today.model_calls)}</dd>
          <small className="admin-metric-hint">已记录的模型计量调用数，同一实际调用只计一次。</small>
        </div>
        <div>
          <dt>今日消费积分</dt>
          <dd>{today.consumed_credits}</dd>
          <small className="admin-metric-hint">今日账本实际消费，不含充值、赠送与待扣。</small>
        </div>
        <div>
          <dt>已结算覆盖收入</dt>
          <dd>{usage.covered_settled_credits ?? "—"}</dd>
          <small className="admin-metric-hint">同批已结算且有冻结成本的事件收入；无覆盖时不报零。</small>
        </div>
        <div>
          <dt>已结算覆盖成本</dt>
          <dd>{usage.covered_cost_credits ?? "—"}</dd>
          <small className="admin-metric-hint">仅取实测冻结成本，不从当前价回算；无覆盖时不报零。</small>
        </div>
        <div>
          <dt>已结算覆盖毛利</dt>
          <dd>{usage.covered_gross_margin_credits ?? "—"}</dd>
          <small className="admin-metric-hint">覆盖收入减覆盖成本；缺成本或无覆盖不推算毛利。</small>
        </div>
        <div>
          <dt>会计覆盖率</dt>
          <dd>{usage.cost_covered_events} / {usage.settled_events}</dd>
          <small className="admin-metric-hint">已结算且有冻结成本的事件数 / 已结算事件数；未知或缺成本不计入分子。</small>
        </div>
      </dl>
      {usage.settled_without_cost_events > 0 && (
        <p className="admin-operations-pending">
          今日有 {usage.settled_without_cost_events} 笔已结算事件缺少冻结成本，未计入覆盖成本与毛利；
          缺数据不等于零成本。
        </p>
      )}
    </section>
  );
}

/** 账号状态：复用原口径，未验证/停用提供到用户列表的过滤深链接。 */
function AccountStatus({ data }: { data: OverviewData }) {
  const accounts = data.accounts;
  return (
    <section className="admin-operations-section">
      <h2>账号状态</h2>
      <dl className="admin-metrics">
        <div>
          <dt>用户总数</dt>
          <dd>{number(accounts.users_total)}</dd>
        </div>
        <div>
          <dt>近 30 天注册</dt>
          <dd>{number(accounts.users_registered_30d)}</dd>
        </div>
      </dl>
      <div className="admin-operations-summary">
        <Link className="admin-summary-link" href="/admin/users?verified=no">
          <span>未验证邮箱</span>
          <strong>{number(accounts.users_unverified)}</strong>
          <ArrowUpRight size={17} />
        </Link>
        <Link className="admin-summary-link" href="/admin/users?status=suspended">
          <span>已停用账号</span>
          <strong>{number(accounts.users_suspended)}</strong>
          <ArrowUpRight size={17} />
        </Link>
      </div>
    </section>
  );
}

/** 模型服务就绪：站点级就绪，明确不等于账户授权或实时健康。 */
function ModelReadiness({ data }: { data: OverviewData }) {
  const { total, ready, partial, blocked } = data.model_readiness;
  return (
    <section className="admin-operations-section">
      <h2>模型服务就绪</h2>
      <p className="admin-operations-section-note">
        站点级就绪，不等于特定账户授权、上游可达性或实时健康。
      </p>
      <dl className="admin-metrics">
        <div>
          <dt>模型总数</dt>
          <dd>{number(total)}</dd>
        </div>
        <div>
          <dt>已就绪</dt>
          <dd>{number(ready)}</dd>
        </div>
        <div>
          <dt>部分就绪</dt>
          <dd>{number(partial)}</dd>
        </div>
        <div>
          <dt>未就绪</dt>
          <dd>{number(blocked)}</dd>
        </div>
      </dl>
      {(partial > 0 || blocked > 0) && (
        <Link className="admin-operations-drill" href="/admin/unified-models?readiness=attention">
          查看需关注模型（部分就绪与未就绪）<ArrowUpRight size={15} />
        </Link>
      )}
    </section>
  );
}

/** 待办：数量为 0 不占位，提供直达处理入口。 */
function Todos({ data }: { data: OverviewData }) {
  const visible = data.todos.filter((todo) => todo.count > 0);
  return (
    <section className="admin-operations-section">
      <h2>待处理事项</h2>
      <p className="admin-operations-section-note">需要管理员跟进的待办；数量为 0 的不在此列出。</p>
      {visible.length === 0 ? (
        <p className="admin-empty">当前没有需要处理的事项。</p>
      ) : (
        <ul className="admin-operations-todos">
          {visible.map((todo) => (
            <li key={todo.key}>
              <Link className="admin-operations-todo" href={TODO_HREFS[todo.key] ?? todo.href}>
                <span className="admin-operations-todo-text">
                  <strong>{TODO_LABELS[todo.key]}</strong>
                  <small>{TODO_HINTS[todo.key]}</small>
                </span>
                <span className="admin-operations-todo-count" data-semantic="warning">
                  {number(todo.count)}
                </span>
                <ArrowUpRight size={16} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** 服务配置与运行状态：配置与运行分列；运行状态恒 unknown，如实标注。 */
function Services({ data }: { data: OverviewData }) {
  return (
    <section className="admin-operations-section">
      <h2>服务状态</h2>
      <p className="admin-operations-section-note">配置状态与运行状态分开展示；无监测数据时如实标注。</p>
      <div className="admin-table-wrap">
        <table className="admin-table" aria-label="服务配置与运行状态">
          <thead>
            <tr>
              <th scope="col">服务</th>
              <th scope="col">配置状态</th>
              <th scope="col">运行状态</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {data.services.map((service) => (
              <tr key={service.key}>
                <td>{SERVICE_LABELS[service.key]}</td>
                <td>
                  <span className="admin-status" data-semantic={CONFIG_SEMANTIC[service.configuration_status]}>
                    {CONFIG_LABELS[service.configuration_status]}
                  </span>
                </td>
                <td>
                  <span className="admin-operations-runtime">
                    {service.runtime_status === "unknown" ? "暂无运行监测数据" : service.runtime_status}
                  </span>
                </td>
                <td>
                  <Link className="secondary" href={service.href}>查看</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** 最近变更：只读列出已成功配置变更，不展示审计详情、操作人或来源 IP。 */
function RecentChanges({ data }: { data: OverviewData }) {
  const rows = data.recent_changes;
  return (
    <section className="admin-operations-section">
      <h2>最近变更</h2>
      <p className="admin-operations-section-note">最近十条已成功的配置变更，不含操作人与来源信息。</p>
      {rows.length === 0 ? (
        <p className="admin-empty">暂无配置变更记录。</p>
      ) : (
        <div className="admin-table-wrap">
          <table className="admin-table" aria-label="最近配置变更">
            <thead>
              <tr>
                <th scope="col">变更</th>
                <th scope="col">操作</th>
                <th scope="col">对象</th>
                <th scope="col">时间</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td><span className="admin-operations-mono">{row.id}</span></td>
                  <td>{row.action}</td>
                  <td>
                    <small>
                      {row.target_type ?? "—"}
                      {row.target_id ? ` · ${row.target_id}` : ""}
                    </small>
                  </td>
                  <td><time dateTime={row.created_at}>{new Date(row.created_at).toLocaleString("zh-CN", { hour12: false })}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
