"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowRight, Eye, EyeOff, Loader2, Mail, MessageCircle, ShieldCheck } from "lucide-react";
import { Tooltip } from "../../components/ui/tooltip";
import * as Tabs from "../../components/ui/tabs";
import { request } from "../../lib/http/api";
import type { AuthOptions, Session } from "./session";
import { AuthFrame } from "./auth-frame";

type Flow = { purpose: "register" | "login" | "verify" | "wechat"; stage: string; email: string; retry_after: number; return_to: string };
type AuthResult = Session | { status: "pending"; flow: Flow };
const json = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
function safeReturn(value: string | null) {
  return value?.startsWith("/") && !value.startsWith("//") && !value.includes("\\") && !value.startsWith("/auth") && !/[\x00-\x1f]/.test(value) ? value : "/";
}

export function Authentication({ options, session, onSession, resetNotice }: { options: AuthOptions; session: Session | null; onSession: (session: Session | null) => void; resetNotice?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const step = pathname?.startsWith("/auth/") ? pathname.split("/")[2] || "login" : "login";
  const verifying = step === "verify-email" || step === "complete";
  const [flow, setFlow] = useState<Flow | null>(null);
  const [loading, setLoading] = useState(verifying);
  const [email, setEmail] = useState(session?.user.email ?? "");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const toggleLabel = visible ? "隐藏密码" : "显示密码";
  const [method, setMethod] = useState(options.email_code && !resetNotice ? "code" : "password");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmationToken, setConfirmationToken] = useState("");
  useEffect(() => {
    if (step !== "confirm-email") return;
    const token = new URLSearchParams(window.location.hash.slice(1)).get("token") || "";
    if (token) {
      setConfirmationToken(token);
      window.history.replaceState(window.history.state, "", window.location.pathname);
    }
  }, [step]);
  const [countdown, setCountdown] = useState(0);
  const returnTo = safeReturn(params.get("returnTo"));
  const authLink = (next: string) => `/auth/${next}${returnTo === "/" ? "" : `?returnTo=${encodeURIComponent(returnTo)}`}`;
  const purpose = verifying ? flow?.purpose || "verify" : step === "register" ? "register" : "login";
  const profile = verifying && flow?.stage === "profile";
  // 验证结果可能早于路由更新，按实际表单切换清理，避免再次清空刚输入的新密码。
  const formStep = profile ? "complete" : step;
  useEffect(() => {
    setPassword("");
    setVisible(false);
    setCode("");
    setError("");
    setNotice("");
    if (!verifying) setFlow(null);
  }, [formStep, method, verifying]);
  useEffect(() => {
    if (!verifying) { setLoading(false); return; }
    let active = true;
    setLoading(true);
    request<{ flow: Flow | null }>("/auth/flow").then(({ flow: next }) => {
      if (!active) return;
      setFlow(next);
      if (next?.email) setEmail(next.email);
      setCountdown(next?.retry_after ?? 0);
    }).catch((e) => active && setError(e.message)).finally(() => active && setLoading(false));
    return () => { active = false; };
  }, [verifying]);
  useEffect(() => {
    if (!countdown) return;
    const id = setTimeout(() => setCountdown((value) => Math.max(0, value - 1)), 1000);
    return () => clearTimeout(id);
  }, [countdown]);
  useEffect(() => {
    if (params.has("error")) setError("微信授权未完成或已过期，请重新授权。");
  }, [params]);

  function accept(result: AuthResult) {
    if ("status" in result) {
      setFlow(result.flow);
      setCountdown(result.flow.retry_after);
      if (result.flow.email) setEmail(result.flow.email);
      router.replace(`/auth/${result.flow.stage === "profile" ? "complete" : "verify-email"}?returnTo=${encodeURIComponent(returnTo)}`);
    } else {
      onSession(result);
      router.replace(safeReturn(flow?.return_to || returnTo));
    }
  }
  async function action(run: () => Promise<void>) {
    setBusy(true); setError(""); setNotice("");
    try { await run(); } catch (e) { setError(e instanceof Error ? e.message : "操作失败，请重试"); } finally { setBusy(false); }
  }
  async function send() {
    const result = await request<AuthResult>("/auth/email/send-code", json({ email, purpose, return_to: returnTo }));
    accept(result);
    if (verifying) setNotice("请检查收件箱及垃圾邮件。");
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    await action(async () => {
      if (step === "forgot") {
        const result = await request<{ message: string }>("/auth/forgot-password", json({ email }));
        try { sessionStorage.setItem("auth-reset-return", returnTo); } catch { /* 禁用存储时仍能通过邮件重置。 */ }
        setNotice(result.message);
      } else if (profile) {
        accept(await request<AuthResult>("/auth/complete-registration", json({ name, password: password || null })));
      } else if (verifying && flow?.stage === "code") {
        accept(await request<AuthResult>("/auth/email/verify", json({ code })));
        setCode("");
      } else if (verifying || (step === "register" && options.email_code) || (step === "login" && method === "code")) {
        await send();
      } else {
        accept(await request<AuthResult>(step === "register" ? "/auth/register" : "/auth/login", json({ email, password, ...(step === "register" ? { name } : {}) })));
      }
    });
  }
  const sent = step === "forgot" && !!notice;
  const title = profile ? "完成账号设置" : verifying ? "验证你的邮箱" : step === "register" ? "创建有谱账号" : sent ? "检查你的邮箱" : step === "forgot" ? "找回密码" : "登录有谱";
  const passwordInput = step === "login" && method === "password";
  const newPassword = profile || (step === "register" && !options.email_code);
  const page = step === "login" ? 0 : profile ? 3 : verifying ? 2 : 1;
  if (step === "confirm-email") return <AuthFrame>
    <div className="auth-heading"><h2>确认邮箱所有权</h2><p>确认后可通过邮箱验证码登录，并重新设置密码。原有设备将退出登录。</p></div>
    {error && <p role="alert" className="form-error">{error}</p>}
    {notice ? <p role="status" className="auth-success">{notice}</p> : <button className="primary auth-submit" disabled={busy || !confirmationToken} onClick={() => void action(async () => {
      const result = await request<{ message: string }>("/auth/email/confirm-link", json({ token: confirmationToken }));
      setConfirmationToken(""); setNotice(result.message);
    })}><Mail size={16} />确认验证邮箱</button>}
    {!confirmationToken && !notice && <p className="form-error">请从验证邮件中重新打开链接。</p>}
    <div className="auth-links"><Link href={authLink("login")}>前往登录</Link></div>
  </AuthFrame>;
  return <AuthFrame page={page}>
    <div className="auth-heading"><h2>{title}</h2>
      {step === "forgot" && !sent && <p>输入账号邮箱，获取密码重置链接。</p>}
      {step === "login" && resetNotice && <p role="status">{resetNotice}</p>}
      {verifying && flow?.stage === "code" && <p>{purpose === "login" ? "若该邮箱已注册，验证码将发送至收件箱。" : "请查看邮箱中的验证码。"}</p>}
    </div>
    {loading ? <div className="auth-flow-skeleton" aria-label="加载中" role="status"><span className="auth-skeleton" /><span className="auth-skeleton" /><span className="auth-skeleton" /></div> : <>
      {step === "login" && options.email_code && <Tabs.Root value={method} onValueChange={setMethod}><Tabs.List className="auth-mode-tabs" aria-label="登录方式"><Tabs.Trigger value="code">邮箱验证码</Tabs.Trigger><Tabs.Trigger value="password">密码登录</Tabs.Trigger></Tabs.List></Tabs.Root>}
      {sent ? <div className="auth-form">
        <p role="status">{notice}</p>
        <button className="secondary" onClick={() => setNotice("")}>更换邮箱或重新发送</button>
      </div> : <form className="auth-form" onSubmit={submit} onInput={() => setError("")}>
        {!profile && <label>邮箱<input type="email" placeholder="请输入邮箱" autoComplete="email" required maxLength={320} value={email} readOnly={verifying && (purpose === "verify" || flow?.stage === "code")} onChange={(e) => setEmail(e.target.value)} /></label>}
        {newPassword && <label>姓名<input required placeholder="请输入姓名" autoComplete="name" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} /></label>}
        {(newPassword || passwordInput) && <div className="auth-password">
          <label htmlFor="auth-password">{profile && purpose === "wechat" ? "密码（可稍后设置）" : newPassword ? "设置密码" : "密码"}</label>
          {passwordInput && options.password_reset && <Link href={authLink("forgot")}>忘记密码？</Link>}
          <div className="auth-password-field">
            <input id="auth-password" type={visible ? "text" : "password"} required={!(profile && purpose === "wechat")}
              placeholder={newPassword ? "至少 12 个字符" : "请输入密码"} minLength={newPassword ? 12 : 1} maxLength={128}
              autoComplete={newPassword ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} />
            <Tooltip content={toggleLabel}>
              <button type="button" className="auth-password-toggle" aria-label={toggleLabel} onClick={() => setVisible(!visible)}>
                {visible ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </Tooltip>
          </div>
        </div>}
        {verifying && flow?.stage === "code" && <><label>邮箱验证码<input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" minLength={6} maxLength={6} required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} /></label><button className="text-button" type="button" disabled={busy || countdown > 0} onClick={() => void action(send)}>{countdown > 0 ? `${countdown} 秒后重发` : "重新发送验证码"}</button></>}
        {error && <p className="form-error" role="alert">{error}</p>}{notice && <p className="auth-success" role="status">{notice}</p>}
        <button className="primary auth-submit" disabled={busy} type="submit">
          {profile ? "完成注册" : verifying && flow?.stage === "code" ? "验证并继续" : step === "forgot" ? "发送重置邮件" : verifying || (step === "register" && options.email_code) || (step === "login" && method === "code") ? "发送验证码" : step === "register" ? "创建账号" : "登录"}
          {busy ? <Loader2 size={16} className="spin" /> : <ArrowRight size={16} />}
        </button>
      </form>}
      {step === "login" && (options.wechat || options.oauth_name) && <div className="auth-divider"><span>或</span></div>}
      {step === "login" && options.wechat && <button className="secondary oauth-button" disabled={busy} onClick={() => void action(async () => { const result = await request<{ url: string }>("/auth/wechat/start", json({ return_to: returnTo })); window.location.assign(result.url); })}><MessageCircle size={16} />微信登录</button>}
      {step === "login" && options.oauth_name && <button className="secondary oauth-button" disabled={busy} onClick={() => void action(async () => { const result = await request<{ url: string }>("/auth/oauth/start", json({})); window.location.assign(result.url); })}><ShieldCheck size={16} />通过{options.oauth_name}登录</button>}
      <div className="auth-links">
        {step === "login" ? <>还没有账号？<Link href={authLink("register")}>创建账号</Link></> :
          step === "register" ? <>已有账号？<Link href={authLink("login")}>直接登录</Link></> :
          <Link href={authLink("login")}>返回登录</Link>}
        {session && <Link href={returnTo}><Mail size={14} />稍后验证</Link>}
      </div>
    </>}
  </AuthFrame>;
}
