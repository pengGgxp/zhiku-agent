"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Modal } from "../../../components/ui/modal";
import { moveSelectionFocus } from "../../../components/ui/selection-list";
import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Blocks, Check, Package, PencilLine, Pin, PinOff, Plug, Plus, Settings2, SquarePen, X } from "lucide-react";
import { SearchInput } from "../../../components/ui/search-input";
import { Tooltip } from "../../../components/ui/tooltip";
import { request } from "../../../lib/http/api";
import { useAuth } from "../../auth/session";
import { ChatWorkspace } from "../../chat/chat-workspace";
import { WorkspaceHeader, WorkspaceSkeleton } from "../../workspace/workspace-header";
import type { MCPConnection } from "../extension-data";
import { readPluginLocation, type Plugin } from "../plugins/plugin-state";
import { PluginImport } from "../plugins/plugin-import";
import { PluginDetail } from "../plugins/plugin-detail";
import "../plugins/plugins.css";
import { PLUGINS_API } from "../plugins/plugin-api";
import { skillDisplayName, skillManifestPath, skillNeedsRepair, type SkillManifest } from "../skill-catalog";
import { SkillMarketView } from "../skill-market/skill-market-view";
import { SkillImport } from "../skill-import";
import { mcpHref, mcpStatus, mcpStatusOptions, readExtensionLocation, skillDetailHref, SKILL_MARKET_PATH } from "./list-state";
import { useExtensionList } from "./use-extension-list";
import { connectionReady, hubHref, hubLocation, pluginEntry, readPins, type AgentEntry, type HubItem } from "./hub-state";
import "./extension-hub.css";

const skills = (signal: AbortSignal) => request<SkillManifest[]>("/agent/skills", { signal, cache: "no-store" });
const connections = (signal: AbortSignal) => request<MCPConnection[]>("/agent/mcp", { signal, cache: "no-store" });
const plugins = (signal: AbortSignal) => request<{ items: Plugin[] }>(PLUGINS_API, { signal, cache: "no-store" });
const icons = { Skill: Blocks, MCP: Plug, 插件: Package };
const createSkill = { key: "create", name: "创建 Skill", prompt: "请帮我创建一个 Skill，先和我确认需求，再写入工作区。我的需求是：" };

function useHubItems(returnTo: string, pluginList: string) {
  const catalog = useExtensionList(skills);
  const mcp = useExtensionList(connections);
  const installed = useExtensionList(plugins);
  const items: HubItem[] = [];
  for (const skill of catalog.data ?? []) {
    const path = skillManifestPath(skill);
    const name = skillDisplayName(skill);
    items.push({ key: `skill:${path}`, kind: "Skill", name, description: skill.description,
      href: skillDetailHref(path, returnTo), keywords: path, action: skillNeedsRepair(skill) || !skill.name ? "去修复" : undefined,
      selection: { skill_ids: [path], mcp_server_ids: [] }, prompt: `请使用 Skill「${name}」` });
  }
  for (const server of mcp.data ?? []) {
    items.push({ key: `mcp:${server.id}`, kind: "MCP", name: server.name,
      description: server.tools.filter(tool => server.allowed_tools.includes(tool.name)).map(tool => tool.description || tool.name).join("、"),
      href: mcpHref(server.id, returnTo), status: mcpStatus(server), keywords: server.url,
      action: connectionReady(server) ? undefined : mcpStatus(server) === "disabled" ? "去启用" : "去配置",
      selection: { skill_ids: [], mcp_server_ids: [server.id] }, prompt: `请使用 MCP「${server.name}」` });
  }
  for (const plugin of installed.data?.items ?? []) {
    const { name, description } = plugin.manifest;
    items.push({ key: `plugin:${plugin.id}`, kind: "插件", name, description, keywords: plugin.manifest.id,
      href: `${pluginList}&plugin=${encodeURIComponent(plugin.id)}`,
      prompt: `请使用插件「${name}」（${plugin.directory}）`, ...pluginEntry(plugin, mcp.data ?? []) });
  }
  return { items, sources: { Skill: catalog, MCP: mcp, 插件: installed } };
}

function Introduction({ entry }: { entry: AgentEntry | HubItem }) {
  const item = "kind" in entry ? entry : null;
  const Icon = item ? icons[item.kind] : PencilLine;
  return <div className="hub-intro" data-kind={item?.kind}>
    <span className="hub-icon"><Icon size={22} /></span>
    <strong>{item ? item.name : "想让 Agent 学会什么？"}</strong>
    <span>{item ? item.description : "描述一个你经常重复的任务。"}</span>
  </div>;
}

export function ExtensionHub({ market }: { market: boolean }) {
  const { session } = useAuth();
  const router = useRouter();
  const search = useSearchParams().toString();
  const { kind, query } = hubLocation(search);
  const plugin = !market && readPluginLocation(search);
  const pluginList = hubHref("插件", query);
  const returnTo = market ? SKILL_MARKET_PATH : hubHref(kind, query, readExtensionLocation(search).status);
  const [menu, setMenu] = useState<HTMLButtonElement | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [skillRevision, setSkillRevision] = useState(0);
  const [entry, setEntry] = useState<AgentEntry | null>(null);
  const [threads, setThreads] = useState<Record<string, string>>({});
  const trigger = useRef<HTMLElement | null>(null);
  const side = useRef<HTMLElement>(null);
  function open(item: AgentEntry, button: HTMLElement) {
    trigger.current = button;
    setEntry(item);
    requestAnimationFrame(() => side.current?.querySelector("textarea")?.focus());
  }
  function close() {
    setEntry(null);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  return <div className="hub" data-open={!!entry} onKeyDown={event => {
    if (entry && event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing &&
      !Array.from(document.querySelectorAll('[role="dialog"], [role="menu"], [role="listbox"]')).some(el => el.getClientRects().length)) close();
  }}>
    <div className="hub-main">
      <WorkspaceHeader title="扩展" actions={<div className="hub-actions">
        <Tooltip content="管理扩展"><button id="hub-manage" className="icon-button" aria-label="管理扩展" aria-haspopup="menu"
          aria-expanded={!!menu} onClick={e => setMenu(e.currentTarget)}><Settings2 size={18} /></button></Tooltip>
        <button className="primary skill-add" onClick={e => open(createSkill, e.currentTarget)}><Plus size={16} />创建 Skill</button>
      </div>} />
      <div className="workspace-body extension-page">
        <div className="extension-list-content">
          <nav className="extension-tabs hub-nav" aria-label="扩展">
            <Link href="/extensions" aria-current={!market ? "page" : undefined}>我的扩展</Link>
            <Link href={SKILL_MARKET_PATH} aria-current={market ? "page" : undefined}>发现</Link>
          </nav>
          {market ? <SkillMarketView /> : plugin ? <PluginDetail key={plugin} id={plugin} listHref={pluginList}
            onBack={() => router.replace(pluginList)} onRemove={() => {
              if (entry?.key === `plugin:${plugin}`) setEntry(null);
              router.replace(pluginList);
            }} /> : <MyExtensions key={`${session.user.id}:${skillRevision}`} user={session.user.id} active={entry?.key} open={open}
              returnTo={returnTo} pluginList={pluginList} onAdd={() => setAdding("#hub-add-plugin")} />}
        </div>
      </div>
    </div>
    {menu && <Modal title="管理扩展" anchor={menu} anchorWidth={208} anchorAlign="end" anchorMotion="menu"
      initialFocusSelector='[role="menuitem"]' restoreFocusSelector="#hub-manage" onClose={() => setMenu(null)}>
      <div className="skill-action-menu hub-menu" role="menu" aria-label="管理扩展"
        onKeyDown={e => moveSelectionFocus(e, '[role="menuitem"]')}>
        <button role="menuitem" onClick={() => { setMenu(null); setImporting(true); }}><Blocks size={16} />导入 Skill</button>
        <button role="menuitem" onClick={() => { setMenu(null); router.push(mcpHref("new", returnTo)); }}><Plug size={16} />添加 MCP</button>
        <button role="menuitem" onClick={() => { setMenu(null); setAdding("#hub-manage"); }}><Package size={16} />添加插件</button>
      </div>
    </Modal>}
    {importing && <SkillImport onClose={imported => {
      setImporting(false);
      if (imported) { setSkillRevision(value => value + 1); router.push(hubHref("Skill", "")); }
    }} />}
    {adding && <PluginImport restoreFocusSelector={adding} onClose={() => setAdding(null)}
      onInstall={item => { setAdding(null); router.push(`${hubHref("插件", "")}&plugin=${encodeURIComponent(item.id)}`); }} />}
    {entry && <aside className="hub-side" ref={side} aria-label="Agent 对话">
      <header><strong>Agent</strong><div className="hub-actions">
        {threads[entry.key] && <Tooltip content="新建对话"><button className="icon-button" aria-label="新建对话" onClick={() => {
          setThreads(prev => { const next = { ...prev }; delete next[entry.key]; return next; });
          open(entry, trigger.current!);
        }}><SquarePen size={17} /></button></Tooltip>}
        <button className="icon-button" onClick={close} aria-label="关闭对话" title="关闭对话"><X size={18} /></button>
      </div></header>
      <ChatWorkspace key={entry.key} libraries={[]} libraryId={null} conversationId={threads[entry.key] ?? null}
        libraryLoading={false} libraryError={false} reader={{ documents: [], extension: { ...entry, intro: <Introduction entry={entry} /> },
          onCreated: id => setThreads(prev => ({ ...prev, [entry.key]: id })), onCitation: (_, __, fallback) => fallback() }} />
    </aside>}
  </div>;
}

function MyExtensions({ user, active, open, returnTo, pluginList, onAdd }: {
  returnTo: string; pluginList: string; onAdd: () => void;
  user: string; active?: string; open: (item: AgentEntry, button: HTMLElement) => void;
}) {
  const { items, sources } = useHubItems(returnTo, pluginList);
  const storage = `extensions:pins:${user}`;
  const [pins, setPins] = useState<string[]>([]);
  const search = useSearchParams().toString();
  const { kind, query } = hubLocation(search);
  const { status } = readExtensionLocation(search);
  function setQuery(value: string) {
    window.history.replaceState(null, "", hubHref(kind, value, status));
  }
  useEffect(() => { setPins(readPins(storage)); }, [storage]);
  const previous = useRef(active);
  const refreshSkills = sources.Skill.reload;
  useEffect(() => {
    if (previous.current === createSkill.key && active !== previous.current) void refreshSkills();
    previous.current = active;
  }, [active, refreshSkills]);
  function toggle(key: string) {
    const next = pins.includes(key) ? pins.filter(id => id !== key) : [...pins, key];
    setPins(next);
    try { localStorage.setItem(storage, JSON.stringify(next)); } catch { /* 禁用存储时保留本页固定项。 */ }
  }
  const visible = items.filter(item => (kind === "全部" || item.kind === kind)
    && (!status || item.status === status)
    && `${item.name} ${item.description} ${item.keywords ?? ""}`.toLowerCase().includes(query.trim().toLowerCase()));
  const groups = Object.entries(sources).filter(([name]) => kind === "全部" || name === kind);
  const pinned = visible.filter(item => pins.includes(item.key));
  const rest = visible.filter(item => !pins.includes(item.key));
  function renderItem(item: HubItem) {
    const Icon = icons[item.kind];
    const fixed = pins.includes(item.key);
    const selected = active === item.key;
    const label = fixed ? "取消固定" : "固定";
    return <li key={item.key} className="hub-item" data-kind={item.kind}>
      <Link className="hub-detail" href={item.href}>
        <span className="hub-icon"><Icon size={21} /></span>
        <span className="hub-copy"><strong>{item.name}</strong><small>{item.kind}</small>
          {!fixed && item.description && <span title={item.description}>{item.description}</span>}</span>
      </Link>
      <Tooltip content={label}><button className="icon-button hub-pin" aria-label={`${label}${item.name}`} onClick={() => toggle(item.key)}>
        {fixed ? <PinOff size={15} /> : <Pin size={15} />}
      </button></Tooltip>
      {item.action ? <Link className="hub-use" href={item.href}>{item.action}</Link>
        : <button className="hub-use" aria-pressed={selected} onClick={e => open(item, e.currentTarget)}>
          {selected ? <Check size={15} /> : null}{selected ? "使用中" : "使用"}{!selected && <ArrowUpRight size={14} />}
        </button>}
    </li>;
  }
  return <>
    <div className="hub-tools">
      <SearchInput label="搜索扩展" placeholder="搜索名称或用途" value={query} onChange={e => setQuery(e.target.value)} onClear={() => setQuery("")} />
      <div role="group" aria-label="类型">{["全部", ...Object.keys(icons)].map(value =>
        <button key={value} aria-pressed={kind === value} onClick={() => {
          if (value !== kind) window.history.pushState(null, "", hubHref(value, query));
        }}>{value}</button>)}</div>
    </div>
    {kind === "MCP" && <div className="hub-status" role="group" aria-label="连接状态">
      {mcpStatusOptions.map(option => <button key={option.value} aria-pressed={status === option.value}
        onClick={() => window.history.replaceState(null, "", hubHref(kind, query, option.value))}>{option.label}</button>)}
    </div>}
    {groups.map(([name, source]) => source.error && <p key={name} role="alert">{name} 加载失败 <button onClick={source.reload}>重试</button></p>)}
    {!!pinned.length && <section><h2>已固定 <small>{pinned.length}</small></h2><ul className="hub-grid hub-fixed">{pinned.map(renderItem)}</ul></section>}
    {!!rest.length && <section><h2>{pinned.length ? "其他扩展" : kind === "全部" ? "全部扩展" : kind} <small>{rest.length}</small></h2>
      <ul className="hub-grid">{rest.map(renderItem)}</ul></section>}
    {!visible.length && (groups.some(([, s]) => s.loading) ? <WorkspaceSkeleton /> : !groups.some(([, s]) => s.error) &&
      <div className="hub-empty">{query.trim() ? <>没有匹配的扩展 <button onClick={() => setQuery("")}>清除搜索</button></>
        : kind === "插件" ? <><Package size={28} /><p>还没有插件</p>
          <button className="secondary skill-add" id="hub-add-plugin" onClick={onAdd}><Plus size={16} />添加插件</button></>
        : <>暂无{kind === "全部" ? "扩展" : kind} <Link href={kind === "MCP" ? mcpHref("new", returnTo) : SKILL_MARKET_PATH}>
          {kind === "MCP" ? "添加 MCP" : "发现 Skill"}</Link></>}</div>)}
  </>;
}
