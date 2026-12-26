"use client";

// 用户详情按账号管理、存储、额度和模型偏好分区。
//
// 分区（每个分区对应一个明确的管理员任务）：
// - 账号：邮箱、状态、登录方式、会话数与站点管理员标识；
// - 账号操作：停用/恢复、撤销全部会话、重发验证邮件；破坏性操作一律确认后执行；
// - 额度与倍率：余额、累计入账/扣减，以及统一的消费倍率表达（百分比与小数倍率并存）；
// - 模型与计费设置：选择站点可用的默认对话模型，维护账号倍率。
//
// 未保存拦截由后台壳体的 `AdminChangesBoundary` 统一接管，本组件只通过
// `useAdminChanges(dirty, busy)` 上报状态，不另加确认弹窗。

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowLeft, LogOut, Mail, ShieldBan, ShieldCheck } from "lucide-react";
import { Dialog } from "../../../components/ui/dialog";
import { useAdminChanges } from "../../admin/admin-changes";
import { UserCredits } from "./user-credits";
import { StoragePanel } from "../../resources/storage-panel";
import {
  AdminHeading,
  AdminLoad,
  date,
  useAdminResource,
} from "../../admin/admin-ui";
import {
  defaultModelOptionsPath,
  saveUserModelPolicy,
  updateUserStatus,
  revokeUserSessions,
  resendUserVerification,
  type AdminUser,
  type DefaultModelOptions,
} from "./api";
import { preferenceDraft, preferenceUpdate, validMultiplier, type AdminModelPolicy } from "./user-model-preferences";
import "./admin-people.css";

/** 停用账号的操作原因。 */
const REASON_CODES = [
  { value: "support_review", label: "用户支持核查" },
  { value: "abuse", label: "滥用行为" },
  { value: "security", label: "账号安全" },
];

type Operation = "status" | "sessions" | "email" | null;

export function AdminUserDetailContent({selectedId, refreshList}: {selectedId?: string; refreshList?: () => void} = {}) {
  const params = useParams<{ id: string }>();
  const id = selectedId ?? params.id;
  const [pane, setPane] = useState("账号");
  const user = useAdminResource<AdminUser>(
    `/site/admin/users/${encodeURIComponent(id!)}`,
  );
  const models = useAdminResource<DefaultModelOptions>(user.data ? defaultModelOptionsPath(user.data.id) : null);
  const [policy, setPolicy] = useState<AdminModelPolicy | null>(null);
  const [draft, setDraft] = useState({ defaultModel: "", multiplierPercent: "100" });

  const [operation, setOperation] = useState<Operation>(null);
  const [reason, setReason] = useState("support_review");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyError, setPolicyError] = useState("");
  const [storageBusy, setStorageBusy] = useState(false);

  const initialPolicy = user.data?.model_policy;
  useEffect(() => {
    setPolicy(initialPolicy ?? null);
    if (initialPolicy) setDraft(preferenceDraft(initialPolicy));
    setPolicyError("");
  }, [initialPolicy]);

  const options = models.data?.items ?? [];
  const { defaultModel, multiplierPercent } = draft;
  const payload = policy ? preferenceUpdate(policy, draft) : null;
  const policyValid = validMultiplier(multiplierPercent);
  const dirty = !!policy && (!policyValid || !!payload);
  const multiplierX = Number(multiplierPercent) / 100;

  useAdminChanges(dirty, policyBusy || busy || storageBusy);

  async function savePolicy() {
    if (!user.data || !payload || policyBusy) return;
    setPolicyBusy(true);
    setPolicyError("");
    setNotice("");
    try {
      const saved = await saveUserModelPolicy(user.data.id, payload);
      setPolicy(saved.model_policy);
      setDraft(preferenceDraft(saved.model_policy));
      setNotice("模型与计费设置已保存");
    } catch (error) {
      setPolicyError(error instanceof Error ? error.message : "保存失败，请重试");
    } finally {
      setPolicyBusy(false);
    }
  }

  async function confirm() {
    if (!user.data || !operation) return;
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      if (operation === "status") {
        const suspended = !user.data.is_suspended;
        await updateUserStatus(id!, {
          suspended,
          reason_code: suspended ? reason : "resolved",
        });
        setNotice(
          suspended ? "账号已停用，所有会话已撤销" : "账号已恢复，可重新登录",
        );
      } else if (operation === "sessions") {
        const result = await revokeUserSessions(id!);
        setNotice(`已撤销 ${result.revoked} 个会话`);
      } else {
        const result = await resendUserVerification(id!);
        setNotice(result.message);
      }
      setOperation(null);
      await user.reload();
      refreshList?.();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }

  const userData = user.data;
  const savedPolicy = policy ?? userData?.model_policy;
  return (
    <>
      {!selectedId && <Link className="admin-back" href="/admin/users">
        <ArrowLeft size={15} />用户
      </Link>}
      {selectedId ? <h2>{userData?.name || "用户详情"}</h2> : <AdminHeading title={userData?.name || "用户详情"} />}
      <div className="desk-tabs" role="group" aria-label="用户详情">
        {["账号","积分","模型与计费","存储"].map(item => <button type="button" key={item}
          aria-pressed={pane === item} disabled={(dirty || storageBusy || busy || policyBusy) && pane !== item}
          onClick={() => setPane(item)}>{item}</button>)}
      </div>
      {notice && <p className="auth-success" role="status">{notice}</p>}
      <AdminLoad loading={user.loading} error={user.error} retry={user.reload}>
        {userData && (
          <>
            <section hidden={pane !== "账号"} className="admin-user-detail-section">
              <h2>账号</h2>
              <dl className="admin-details">
                <div>
                  <dt>邮箱</dt>
                  <dd>{userData.email} · {userData.email_verified ? "已验证" : "未验证"}</dd>
                </div>
                <div>
                  <dt>账号状态</dt>
                  <dd>
                    {userData.is_suspended ? "已停用" : "正常"}
                    {userData.is_site_admin ? " · 站点管理员" : ""}
                  </dd>
                </div>
                <div>
                  <dt>用户 ID</dt>
                  <dd>{userData.id}</dd>
                </div>
                <div>
                  <dt>注册时间</dt>
                  <dd>{date(userData.created_at)}</dd>
                </div>
                <div>
                  <dt>登录方式</dt>
                  <dd>
                    {[
                      userData.login_methods.password && "密码",
                      userData.login_methods.wechat && "微信已绑定",
                      userData.login_methods.other_oauth && "第三方账号已关联",
                      userData.email_verified && "邮箱已验证",
                    ]
                      .filter(Boolean)
                      .join("、") || "待验证邮箱"}
                  </dd>
                </div>
                <div>
                  <dt>有效会话</dt>
                  <dd>{userData.active_sessions}</dd>
                </div>
              </dl>
            </section>

            <section hidden={pane !== "账号"} className="admin-user-detail-section">
              <h2>账号操作</h2>
              <div className="admin-actions admin-user-actions">
                <button
                  id="admin-user-status"
                  className={userData.is_suspended ? "secondary" : "danger-button"}
                  disabled={busy}
                  onClick={() => {
                    setActionError("");
                    setOperation("status");
                  }}
                >
                  {userData.is_suspended ? <ShieldCheck size={16} /> : <ShieldBan size={16} />}
                  {userData.is_suspended ? "恢复账号" : "停用账号"}
                </button>
                <button
                  id="admin-user-sessions"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    setActionError("");
                    setOperation("sessions");
                  }}
                >
                  <LogOut size={16} />撤销所有会话
                </button>
                <button
                  id="admin-user-email"
                  className="secondary"
                  disabled={userData.email_verified || userData.is_suspended || busy}
                  onClick={() => {
                    setActionError("");
                    setOperation("email");
                  }}
                >
                  <Mail size={16} />重发验证邮件
                </button>
              </div>
            </section>

            {pane === "存储" && <section className="admin-user-detail-section">
              <h2>存储与下载</h2>
              <StoragePanel userId={userData.id} onBusyChange={setStorageBusy} />
            </section>}

            {pane === "积分" && <section className="admin-user-detail-section">
              <h2>额度与倍率</h2>
              <Link className="admin-back" href={`/admin/consumption?account_id=${userData.id}`}>查看消费记录</Link>
              <dl className="admin-details">
                <div><dt>当前余额</dt><dd>{userData.credits.balance}</dd></div>
                <div><dt>累计入账</dt><dd>{userData.credits.lifetime_granted}</dd></div>
                <div><dt>累计扣减</dt><dd>{userData.credits.lifetime_spent}</dd></div>
              </dl>
              <dl className="admin-multiplier-summary">
                <div>
                  <dt>消费倍率</dt>
                  <dd>
                    {((savedPolicy?.billing_multiplier_percent ?? 100) / 100).toFixed(2)}x
                    <span className="admin-user-badge" style={{ marginLeft: 8 }}>
                      即 {savedPolicy?.billing_multiplier_percent ?? 100}%
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>默认模型</dt>
                  <dd>
                    {savedPolicy?.default_model
                      ? options.find((model) => model.id === savedPolicy.default_model)?.name
                        ?? (models.loading ? "加载中" : models.error ? "暂无法读取模型名称" : "当前模型不可用")
                      : "未设置"}
                  </dd>
                </div>
              </dl>
              <UserCredits
                id={userData.id}
                name={`${userData.name} · ${userData.email}`}
                changed={(message) => {
                  setNotice(message);
                  void user.reload();
                  refreshList?.();
                }}
              />
            </section>}

            <section hidden={pane !== "模型与计费"} className="admin-user-detail-section">
              <h2>模型与计费设置</h2>
                {policy && (
                  <div className="admin-policy-editor">
                    <fieldset className="admin-policy-fieldset" disabled={policyBusy}>
                      <label className="announcement-field provider-form-wide">
                        默认模型
                        <select
                          disabled={!models.data && !policy.default_model}
                          value={defaultModel}
                          onChange={(event) => setDraft({ ...draft, defaultModel: event.target.value })}
                        >
                          <option value="">未设置</option>
                          {policy.default_model && !options.some((model) => model.id === policy.default_model) && (
                            <option value={policy.default_model}>
                              {models.loading ? "加载中" : models.error ? "暂无法读取当前模型" : "当前模型不可用"}
                            </option>
                          )}
                          {options.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
                        </select>
                      </label>
                      <AdminLoad loading={models.loading} error={models.error} retry={models.reload}>
                        {models.data && !options.length && <p className="admin-policy-hint">站点当前没有可设为默认的对话模型。</p>}
                      </AdminLoad>
                    </fieldset>

                    <fieldset className="admin-policy-fieldset" disabled={policyBusy}>
                      <legend className="admin-policy-legend">消费倍率</legend>
                      <p className="admin-policy-hint">
                        账号实际计费按此倍率结算，100 为站点默认。修改只影响该账号后续用量，不改变线路或历史账单。
                      </p>
                      <label className="announcement-field provider-form-wide">
                        消费倍率（百分比）
                        <span className="policy-input">
                          <input
                            aria-label="消费倍率（百分比）"
                            type="number"
                            inputMode="numeric"
                            min={1}
                            max={10000}
                            step={1}
                            required
                            value={multiplierPercent}
                            disabled={policyBusy}
                            onChange={(event) =>
                              setDraft({ ...draft, multiplierPercent: event.target.value })
                            }
                          />
                          <span aria-hidden="true">%</span>
                          <span aria-hidden="true">
                            约 {multiplierX.toFixed(2)}x
                          </span>
                        </span>
                      </label>
                      {!policyValid && (
                        <p className="admin-policy-hint" style={{ color: "var(--danger)" }}>
                          倍率须为 1–10000 的整数。
                        </p>
                      )}
                    </fieldset>

                    <div className="admin-policy-footer">
                      <span>{dirty ? "有未保存的修改" : ""}</span>
                      <div className="admin-actions">
                        <button
                          type="button"
                          className="primary"
                          disabled={policyBusy || !payload}
                          onClick={() => void savePolicy()}
                        >
                          {policyBusy ? "保存中" : "保存设置"}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          disabled={policyBusy || !dirty}
                          onClick={() => {
                            setDraft(preferenceDraft(policy));
                            setPolicyError("");
                          }}
                        >
                          放弃修改
                        </button>
                      </div>
                    </div>
                    {policyError && <p className="form-error" role="alert">{policyError}</p>}
                  </div>
                )}
            </section>
          </>
        )}
      </AdminLoad>

      {operation && userData && (
        <Dialog
          title={
            operation === "status"
              ? userData.is_suspended ? "恢复账号" : "停用账号"
              : operation === "sessions" ? "撤销所有会话" : "重发验证邮件"
          }
          busy={busy}
          restoreFocusSelector={`#admin-user-${operation}`}
          onClose={() => setOperation(null)}
        >
          <div className="admin-confirm">
            <p>{userData.email}</p>
            <p>
              {operation === "status"
                ? userData.is_suspended
                  ? "恢复后，用户可重新登录。"
                  : "停用会立即撤销所有会话并阻止登录，账号数据仍会保留。"
                : operation === "sessions"
                  ? "所有已登录设备将退出登录，用户之后仍可重新登录。"
                  : "验证链接将在 30 分钟后过期。首次邮箱验证会使旧密码失效，并退出原有设备。每分钟最多发送一次。"}
            </p>
            {operation === "status" && !userData.is_suspended && (
              <label>
                操作原因
                <select value={reason} onChange={(e) => setReason(e.target.value)}>
                  {REASON_CODES.map((code) => (
                    <option key={code.value} value={code.value}>{code.label}</option>
                  ))}
                </select>
              </label>
            )}
            {actionError && <p className="form-error" role="alert">{actionError}</p>}
            <div className="admin-actions">
              <button className="primary" disabled={busy} onClick={() => void confirm()}>
                {busy ? "处理中" : "确认"}
              </button>
              <button className="secondary" disabled={busy} onClick={() => setOperation(null)}>
                取消
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
