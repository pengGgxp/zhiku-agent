"use client";

// 用户详情（task-100）：按任务分区、区分授权线路与标准模型及空白名单、统一倍率表达。
//
// 分区（每个分区对应一个明确的管理员任务）：
// - 账号：邮箱、状态、登录方式、会话数与站点管理员标识；
// - 账号操作：停用/恢复、撤销全部会话、重发验证邮件；破坏性操作一律确认后执行；
// - 额度与倍率：余额、累计入账/扣减，以及统一的消费倍率表达（百分比与小数倍率并存）；
// - 模型授权：授权线路、标准模型、空白名单三个分区，保存前区分「线路 ID」与「标准模型 ID」。
//
// 未保存拦截由后台壳体的 `AdminChangesBoundary` 统一接管，本组件只通过
// `useAdminChanges(dirty, busy)` 上报状态，不另加确认弹窗。

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowLeft, LogOut, Mail, ShieldBan, ShieldCheck } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { useAdminChanges } from "../../app/admin/admin-changes";
import { UserCredits } from "../../app/admin/user-credits";
import { StoragePanel } from "../../app/storage-panel";
import {
  AdminHeading,
  AdminLoad,
  date,
  useAdminResource,
} from "../../app/admin/admin-ui";
import {
  saveUserModelPolicy,
  updateUserStatus,
  revokeUserSessions,
  resendUserVerification,
  type AdminModelPolicyWrite,
  type AdminPolicyLine,
} from "./api";
import "./admin-people.css";

/** 停用账号的操作原因。 */
const REASON_CODES = [
  { value: "support_review", label: "用户支持核查" },
  { value: "abuse", label: "滥用行为" },
  { value: "security", label: "账号安全" },
];

type Operation = "status" | "sessions" | "email" | null;

/**
 * 从既有的线路读接口中提炼用户详情需要的线路字段。
 *
 * 线路列表只返回启用且支持对话的线路，正好对应「用户可授权的线路」这一语义；
 * 未勾选即不授权，用户将看不到该线路及其所属标准模型。
 */
function toPolicyLines(providers: AdminPolicyLine[]) {
  return providers
    .filter((provider) => provider.supports_chat && provider.enabled)
    .map((provider) => ({
      id: provider.id,
      name: provider.name,
      model_id: provider.model_id,
      model_name: provider.model_name,
      connection_name: provider.connection_name,
      enabled: provider.enabled,
      supports_chat: provider.supports_chat,
      effective_multiplier: provider.effective_multiplier,
      published: provider.published,
      version: provider.version,
    }));
}

export function AdminUserDetailContent() {
  const { id } = useParams<{ id: string }>();
  const user = useAdminResource<import("./api").AdminUser>(
    `/site/admin/users/${encodeURIComponent(id!)}`,
  );
  // 线路候选来自既有的站点线路读接口，与用户策略共用同一份线路事实。
  const providers = useAdminResource<AdminPolicyLine[]>("/site/admin/llm-providers");

  // 模型授权草稿
  const [grantedLines, setGrantedLines] = useState<Set<string>>(new Set());
  const [standardModels, setStandardModels] = useState<Set<string>>(new Set());
  const [defaultModel, setDefaultModel] = useState("");
  const [multiplierPercent, setMultiplierPercent] = useState("100");
  // 首次保存时若未勾选任何线路，会创建显式空白名单（封禁全部模型）；
  // 需要管理员明确确认，不能因仅改倍率而静默封禁。
  const [acknowledgeEmpty, setAcknowledgeEmpty] = useState(false);

  const [operation, setOperation] = useState<Operation>(null);
  const [reason, setReason] = useState("support_review");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyError, setPolicyError] = useState("");
  const [storageBusy, setStorageBusy] = useState(false);

   const lines = toPolicyLines(providers.data ?? []);
   const uniqueModels = [...new Set(lines.map((line) => line.model_id))].sort();
   const modelName = (modelId: string) =>
     lines.find((line) => line.model_id === modelId)?.model_name ?? modelId;
   // available_models 与 default_model 都是线路 ID；用线路名解析展示。
   const lineLabel = (lineId: string) =>
     lines.find((line) => line.id === lineId)?.name ?? lineId;
   // 标准模型候选：当前站点上用户可授权的全部标准模型。
   const standardModelCandidates = uniqueModels;

  // 用户策略与线路候选分别到达；两者都就绪后再初始化草稿，避免用旧值覆盖新值。
  const ready = Boolean(user.data) && Boolean(providers.data);
  useEffect(() => {
    if (!ready || !user.data) return;
    const policy = user.data.model_policy;
    setGrantedLines(new Set(policy.available_models));
    // 标准模型勾选只是从已授权线路派生的显示状态，不进入提交载荷。
    setStandardModels(new Set(
      lines.filter((line) => policy.available_models.includes(line.id))
        .map((line) => line.model_id),
    ));
    setDefaultModel(policy.default_model || "");
    setMultiplierPercent(String(policy.billing_multiplier_percent));
    setAcknowledgeEmpty(false);
    setPolicyError("");
  }, [ready, user.data]);

  // 模型授权：授权线路是唯一提交给后端的对象（SiteModelProvider 线路 ID）；
  // 标准模型勾选只是界面上的分组视图，不进入提交载荷。
  // 后端严格校验 available_models 为启用且支持对话的线路 ID，混入标准模型 ID 会 422。
  function toggleLine(lineId: string, checked: boolean) {
    const nextLines = new Set(grantedLines);
    if (checked) nextLines.add(lineId);
    else nextLines.delete(lineId);
    // 同步该线路所属标准模型的勾选状态（仅显示，不进入提交）。
    const line = lines.find((entry) => entry.id === lineId);
    if (line) {
      const modelGranted = lines
        .filter((entry) => entry.model_id === line.model_id)
        .some((entry) => nextLines.has(entry.id));
      const nextModels = new Set(standardModels);
      if (modelGranted) nextModels.add(line.model_id);
      else nextModels.delete(line.model_id);
      setStandardModels(nextModels);
    }
    setGrantedLines(nextLines);
    // 默认模型必须是一个已授权的线路 ID，不能是标准模型 ID。
    if (!nextLines.has(defaultModel)) setDefaultModel("");
  }

  function toggleModel(modelId: string, checked: boolean) {
    const relatedLines = lines.filter((entry) => entry.model_id === modelId);
    const nextLines = new Set(grantedLines);
    for (const line of relatedLines) {
      if (checked) nextLines.add(line.id);
      else nextLines.delete(line.id);
    }
    setGrantedLines(nextLines);
    setStandardModels(checked
      ? new Set([...standardModels, modelId])
      : new Set([...standardModels].filter((id) => id !== modelId)));
    // 默认模型只能是线路 ID；取消某模型时若默认指向其线路则清空。
    const affectedLineIds = new Set(relatedLines.map((line) => line.id));
    if (affectedLineIds.has(defaultModel)) setDefaultModel("");
  }

  function authorizeAll() {
    setGrantedLines(new Set(lines.map((line) => line.id)));
    setStandardModels(new Set(uniqueModels));
    // 默认模型只取第一条线路 ID，绝不使用标准模型 ID。
    if (lines.length) setDefaultModel(lines[0].id);
  }

  const policy = user.data?.model_policy;
  // version=0 表示尚无策略记录：后端允许任何模型，不等于显式空白名单。
  const hasPolicy = (policy?.version ?? 0) > 0;
  const isNoPolicy = !hasPolicy;
  // 保存后是否会写入空白名单：仅当当前草稿未勾选任何线路且已存在策略记录。
  const willSaveEmpty = grantedLines.size === 0;
  const dirty =
    JSON.stringify({
      available: [...grantedLines].sort(),
      default: defaultModel,
      multiplier: Number(multiplierPercent || "0"),
    }) !==
    JSON.stringify({
      available: [...(policy?.available_models ?? [])].sort(),
      default: policy?.default_model ?? "",
      multiplier: policy?.billing_multiplier_percent ?? 100,
    });
  const policyValid =
    /^\d+$/.test(multiplierPercent) &&
    Number(multiplierPercent) >= 1 &&
    Number(multiplierPercent) <= 10000;
  // 首次保存若将写入空白名单，必须显式确认；否则保存按钮禁用。
  const emptyAcknowledged = !willSaveEmpty || acknowledgeEmpty;
  // 倍率换算后的小数倍率，用于输入框旁的实时提示。
  const multiplierX = Number(multiplierPercent) / 100;

  useAdminChanges(dirty, policyBusy || busy || storageBusy);

  async function savePolicy() {
    if (!user.data) return;
    // 防止创建空白名单而未确认：这是会封禁该账号全部模型的破坏性结果。
    if (willSaveEmpty && !acknowledgeEmpty) return;
    setPolicyBusy(true);
    setPolicyError("");
    setNotice("");
    const payload: AdminModelPolicyWrite = {
      // 后端校验的是线路 ID（SiteModelProvider）；标准模型 ID 与之不同，不混用。
      available_models: [...grantedLines],
      default_model: defaultModel || null,
      billing_multiplier_percent: Number(multiplierPercent),
      version: user.data.model_policy.version,
    };
    try {
      await saveUserModelPolicy(id!, payload);
      setNotice(
        willSaveEmpty
          ? "账号模型策略已更新：该账号当前未授权任何模型，无法选择标准模型"
          : "账号模型策略已更新",
      );
      setAcknowledgeEmpty(false);
      await user.reload();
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
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }

  const userData = user.data;
  return (
    <>
      <Link className="admin-back" href="/admin/users">
        <ArrowLeft size={15} />用户
      </Link>
      <AdminHeading title={userData?.name || "用户详情"} />
      {notice && <p className="auth-success" role="status">{notice}</p>}
      <AdminLoad loading={user.loading} error={user.error} retry={user.reload}>
        {userData && (
          <>
            <section className="admin-user-detail-section">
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

            <section className="admin-user-detail-section">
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

            <section className="admin-user-detail-section">
              <h2>存储与下载</h2>
              <StoragePanel userId={userData.id} onBusyChange={setStorageBusy} />
            </section>

            <section className="admin-user-detail-section">
              <h2>额度与倍率</h2>
              <dl className="admin-details">
                <div><dt>当前余额</dt><dd>{userData.credits.balance}</dd></div>
                <div><dt>累计入账</dt><dd>{userData.credits.lifetime_granted}</dd></div>
                <div><dt>累计扣减</dt><dd>{userData.credits.lifetime_spent}</dd></div>
              </dl>
              <dl className="admin-multiplier-summary">
                <div>
                  <dt>消费倍率</dt>
                  <dd>
                    {(userData.model_policy.billing_multiplier_percent / 100).toFixed(2)}x
                    <span className="admin-user-badge" style={{ marginLeft: 8 }}>
                      即 {userData.model_policy.billing_multiplier_percent}%
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>默认模型</dt>
                  <dd>
                    {userData.model_policy.default_model
                      ? lineLabel(userData.model_policy.default_model)
                      : "未设置"}
                  </dd>
                </div>
                <div>
                  <dt>已授权模型</dt>
                  <dd>
                    {(userData.model_policy.version ?? 0) === 0
                      ? "尚未设置模型策略（当前可使用全部模型）"
                      : userData.model_policy.available_models.length === 0
                        ? "空白名单（未授权任何模型）"
                        : userData.model_policy.available_models
                            .map((entry) => lineLabel(entry))
                            .join("、")}
                  </dd>
                </div>
              </dl>
              <UserCredits
                id={userData.id}
                name={userData.name}
                changed={(message) => {
                  setNotice(message);
                  void user.reload();
                }}
              />
            </section>

            <section className="admin-user-detail-section">
              <h2>
                模型授权
                <span className="admin-user-section-note">
                  授权线路与标准模型为两类对象，线路 ID 与标准模型 ID 不混用
                </span>
              </h2>
              <AdminLoad loading={providers.loading} error={providers.error} retry={providers.reload}>
                {ready && (
                  <div className="admin-policy-editor">
                    <fieldset className="admin-policy-fieldset" disabled={policyBusy}>
                      <legend className="admin-policy-legend">授权线路</legend>
                      <p className="admin-policy-hint">
                        勾选用户可使用的线路。线路来自启用、支持对话的供应商线路；未勾选即不授权。
                      </p>
                      {lines.length ? (
                        <div className="admin-model-candidates">
                          {lines.map((line) => (
                            <label className="admin-model-candidate" key={line.id}>
                              <input
                                type="checkbox"
                                checked={grantedLines.has(line.id)}
                                onChange={(event) => toggleLine(line.id, event.target.checked)}
                              />
                              <span>
                                {line.name}
                                <small>
                                  {line.connection_name} · {line.model_name}
                                  {line.published ? "" : " · 线路未发布"}
                                  {line.effective_multiplier
                                    ? ` · 成本倍率 ${line.effective_multiplier}x`
                                    : ""}
                                </small>
                              </span>
                            </label>
                          ))}
                        </div>
                      ) : <p className="admin-policy-hint">暂无可授权的线路。</p>}
                      <p className="admin-policy-count">已授权 {grantedLines.size} 条线路</p>
                    </fieldset>

                    <fieldset className="admin-policy-fieldset" disabled={policyBusy}>
                      <legend className="admin-policy-legend">标准模型</legend>
                      <p className="admin-policy-hint">
                        标准模型是用户唯一可见、可选择的对象；勾选即授权该模型下全部可用线路。
                      </p>
                      {standardModelCandidates.length ? (
                        <div className="admin-model-candidates">
                          {standardModelCandidates.map((modelId) => (
                            <label className="admin-model-candidate" key={modelId}>
                              <input
                                type="checkbox"
                                checked={standardModels.has(modelId)}
                                onChange={(event) => toggleModel(modelId, event.target.checked)}
                              />
                              <span>{modelName(modelId)}</span>
                            </label>
                          ))}
                        </div>
                      ) : <p className="admin-policy-hint">暂无标准模型。</p>}
                      <p className="admin-policy-count">已授权 {standardModels.size} 个标准模型</p>
                    </fieldset>

                    <fieldset className="admin-policy-fieldset" disabled={policyBusy}>
                      <legend className="admin-policy-legend">空白名单</legend>
                      {grantedLines.size > 0 ? (
                        <p className="admin-policy-hint">
                          当前已授权模型。清空全部授权将改为空白名单。
                        </p>
                      ) : (
                        <div className="admin-whitelist-state">
                          <p>
                            {isNoPolicy
                              ? "该账号尚未设置模型策略，当前可使用全部模型。保存时未勾选任何线路，将创建空白名单并封禁全部模型。"
                              : "该账号当前未授权任何模型，无法选择标准模型。保存后该账号将无法使用任何模型。"}
                          </p>
                          <div className="admin-whitelist-actions">
                            {lines.length > 0 && (
                              <button
                                type="button"
                                className="secondary"
                                disabled={policyBusy}
                                onClick={authorizeAll}
                              >
                                授权全部可用线路
                              </button>
                            )}
                            {willSaveEmpty && !acknowledgeEmpty && (
                              <label className="provider-enabled">
                                <input
                                  type="checkbox"
                                  disabled={policyBusy}
                                  checked={acknowledgeEmpty}
                                  onChange={(event) =>
                                    setAcknowledgeEmpty(event.target.checked)
                                  }
                                />
                                我已确认：保存后该账号将无法使用任何模型
                              </label>
                            )}
                          </div>
                        </div>
                      )}
                    </fieldset>

                    <fieldset className="admin-policy-fieldset" disabled={policyBusy}>
                      <legend className="admin-policy-legend">默认线路</legend>
                      <p className="admin-policy-hint">
                        账号的默认模型为一条已授权线路；不选则未设置，用户需自行选择。
                      </p>
                      <label className="announcement-field provider-form-wide">
                        默认线路
                        <select
                          aria-label="默认线路"
                          disabled={policyBusy || grantedLines.size === 0}
                          value={grantedLines.has(defaultModel) ? defaultModel : ""}
                          onChange={(event) => setDefaultModel(event.target.value)}
                        >
                          <option value="">未设置</option>
                          {lines
                            .filter((line) => grantedLines.has(line.id))
                            .map((line) => (
                              <option key={line.id} value={line.id}>
                                {line.name}（{line.model_name}）
                              </option>
                            ))}
                        </select>
                      </label>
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
                              setMultiplierPercent(event.target.value)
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
                          disabled={policyBusy || !dirty || !policyValid || !emptyAcknowledged || !user.data}
                          onClick={() => void savePolicy()}
                        >
                          {policyBusy ? "保存中" : "保存模型授权"}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          disabled={policyBusy || !dirty || !user.data}
                          onClick={() => {
                            if (!user.data) return;
                            const policy = user.data.model_policy;
                            setGrantedLines(new Set(policy.available_models));
                            setStandardModels(new Set(
                              lines.filter((line) => policy.available_models.includes(line.id))
                                .map((line) => line.model_id),
                            ));
                            setDefaultModel(policy.default_model || "");
                            setMultiplierPercent(String(policy.billing_multiplier_percent));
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
              </AdminLoad>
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
