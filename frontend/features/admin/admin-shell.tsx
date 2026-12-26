"use client";

// 后台壳体（阶段二，task-95）。
//
// 职责：
// - 按任务书分组渲染侧栏导航，选中态由 features/admin-shell/navigation 的「最具体匹配」
//   单一规则决定，整屏只允许一个 `aria-current="page"`；
// - 窄屏改为抽屉：顶栏按钮开合、遮罩与 Escape 关闭、焦点回到触发按钮，抽屉内方向键可走查；
// - 保留 AdminChangesBoundary 的未保存拦截与历史回退守卫；
// - 提供「跳到主要内容」键盘入口。
//
// 不做的事：不在内容区重复铺设一套顶部页签，不把旧入口（模型管理、模型定价、检索默认）
// 作为第二套可编辑页面暴露；它们的跳转由对应任务在路由层实现。

import { ThemeMenu } from "../../components/ui/theme";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  Activity,
  ArrowLeft,
  ChevronDown,
  Coins,
  CreditCard,
  FileText,
  Gauge,
  Globe,
  HardDrive,
  Layers,
  LayoutDashboard,
  Megaphone,
  PanelLeft,
  MessageSquare,
  Monitor,
  PlugZap,
  ScrollText,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Star,
  UsersRound,
  X,
  type LucideIcon,
} from "lucide-react";
import { useAuth } from "../auth/session";
import { AdminChangesBoundary } from "./admin-changes";
import {
  ADMIN_NAV_GROUPS,
  resolveActiveGroup,
  resolveActiveHref,
  type AdminNavIcon,
} from "./navigation";

const ICONS: Record<AdminNavIcon, LucideIcon> = {
  overview: LayoutDashboard,
  models: Layers,
  suppliers: PlugZap,
  defaults: Star,
  usage: Activity,
  users: UsersRound,
  feedback: MessageSquare,
  announcements: Megaphone,
  pricing: Coins,
  payments: CreditCard,
  consumption: Gauge,
  search: Globe,
  skills: FileText,
  storage: HardDrive,
  cloud: Monitor,
  settings: SlidersHorizontal,
  auth: Settings2,
  audit: ScrollText,
};

export function AdminShell({ children }: { children: ReactNode }) {
  const { session } = useAuth();
  const pathname = usePathname();
  const navigationRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [folded, setFolded] = useState<string[]>([]);
  const activeHref = resolveActiveHref(pathname, ADMIN_NAV_GROUPS);
  const activeGroup = resolveActiveGroup(pathname, ADMIN_NAV_GROUPS);

  // 路由变化后关闭抽屉，避免离开页面时遮罩残留。
  useEffect(() => {
    setDrawerOpen(false);
    setFolded(current => current.filter(key => key !== activeGroup?.key));
  }, [pathname, activeGroup?.key]);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 961px)");
    const close = () => { if (desktop.matches) setDrawerOpen(false); };
    desktop.addEventListener("change", close);
    return () => desktop.removeEventListener("change", close);
  }, []);

  // 抽屉打开时锁定背景滚动；关闭后恢复。
  useEffect(() => {
    if (!drawerOpen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, [drawerOpen]);

  // Escape 关闭抽屉并把焦点交回触发按钮。
  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setDrawerOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen]);

  // 把当前项滚动进视野（桌面纵向、窄屏横向都适用）。
  useEffect(() => {
    const nav = navigationRef.current;
    if (!nav) return;
    const current = nav.querySelector<HTMLElement>('[aria-current="page"]');
    if (drawerOpen) (current ?? nav.querySelector<HTMLElement>("a"))?.focus({ preventScroll: true });
    current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [pathname, drawerOpen]);

  const toggleDrawer = useCallback(() => {
    setDrawerOpen((open) => {
      if (open) triggerRef.current?.focus();
      return !open;
    });
  }, []);

  // 抽屉内方向键在导航项之间移动焦点，与全站列表键盘习惯一致。
  const onNavKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(".navigation-item, .admin-nav-title"),
    );
    if (!items.length) return;
    event.preventDefault();
    const current = items.findIndex((item) => item === document.activeElement);
    const next = event.key === "Home" ? 0
      : event.key === "End" ? items.length - 1
      : (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
    items[next].focus();
  }, []);

  if (!session.user.is_site_admin)
    return (
      <main className="site-auth-denied">
        <ShieldCheck size={28} />
        <h1>无权访问站点管理</h1>
        <p>此区域仅对站点管理员开放。</p>
        <Link className="secondary" href="/">
          回到工作台
        </Link>
      </main>
    );

  const sidebar = (
    <aside className="admin-sidebar" aria-label="站点管理">
      <div className="admin-sidebar-top">
        <Link className="admin-brand" href="/admin">
          <span className="brand-mark">
            <img src="/icon.svg" alt="" />
          </span>
          <strong>有谱</strong>
          <span>站点管理</span>
        </Link>
        <button
          type="button"
          className="icon-button admin-drawer-close"
          aria-label="关闭导航"
          onClick={() => { setDrawerOpen(false); triggerRef.current?.focus(); }}
        >
          <X size={18} />
        </button>
      </div>
      <nav ref={navigationRef} aria-label="后台导航" onKeyDown={onNavKeyDown}>
        {ADMIN_NAV_GROUPS.map((group) => (
          <div className="admin-nav-group" key={group.key}>
            {group.items.length > 1 && <button type="button" className="admin-nav-title"
              aria-expanded={!folded.includes(group.key)}
              onClick={() => setFolded(keys => keys.includes(group.key)
                ? keys.filter(key => key !== group.key) : [...keys, group.key])}>
              {group.title}<ChevronDown size={14} />
            </button>}
            {!folded.includes(group.key) && group.items.map(({ href, label, icon }) => {
              const Icon = ICONS[icon];
              return (
                <Link
                  key={href}
                  className="navigation-item"
                  href={href}
                  onClick={() => { if (drawerOpen) toggleDrawer(); }}
                  aria-current={activeHref === href ? "page" : undefined}
                >
                  <Icon size={18} />
                  {label}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
      <footer>
        <span>{session.user.name}</span>
        <Link href="/">
          <ArrowLeft size={16} />
          用户工作台
        </Link>
      </footer>
    </aside>
  );

  return (
    <AdminChangesBoundary guardHistory>
      <div className="admin-shell" data-drawer-open={drawerOpen ? "true" : "false"}>
        <a className="admin-skip-link" href="#admin-main">跳到主要内容</a>
        <header className="admin-mobile-bar">
          <button
            type="button"
            ref={triggerRef}
            tabIndex={drawerOpen ? -1 : 0}
            className="icon-button admin-drawer-trigger"
            aria-label="打开导航"
            aria-expanded={drawerOpen}
            aria-controls="admin-sidebar"
            onClick={toggleDrawer}
          >
            <PanelLeft size={18} />
          </button>
          <span className="admin-mobile-title">
            站点管理
          </span>
        </header>
        {drawerOpen ? (
          <div
            className="admin-drawer-scrim"
            aria-hidden="true"
            onClick={() => { setDrawerOpen(false); triggerRef.current?.focus(); }}
          />
        ) : null}
        <div id="admin-sidebar" className="admin-sidebar-wrap">
          {sidebar}
        </div>
        <main className="admin-main" id="admin-main" inert={drawerOpen} tabIndex={-1}><ThemeMenu />{children}</main>
      </div>
    </AdminChangesBoundary>
  );
}
