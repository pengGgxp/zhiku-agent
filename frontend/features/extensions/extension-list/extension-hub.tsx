"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Blocks, Check, Package, PencilLine, Pin, PinOff, Plug, Plus, Settings2, SquarePen, X } from "lucide-react";
import { SearchInput } from "../../../components/ui/search-input";
import { Tooltip } from "../../../components/ui/tooltip";
import { request } from "../../../lib/http/api";
import { useAuth } from "../../auth/session";
import { ChatWorkspace } from "../../chat/chat-workspace";
import { WorkspaceHeader, WorkspaceSkeleton } from "../../workspace/workspace-header";
import type { MCPConnection } from "../extension-data";
import { pluginHref, type Plugin } from "../plugins/plugin-state";
import { PLUGINS_API } from "../plugins/plugin-api";
import { skillDisplayName, skillManifestPath, skillNeedsRepair, type SkillManifest } from "../skill-catalog";
import { SkillMarketView } from "../skill-market/skill-market-view";
import { mcpHref, skillDetailHref, SKILL_MARKET_PATH } from "./list-state";
import { useExtensionList } from "./use-extension-list";
import { connectionReady, pluginEntry, readPins, type AgentEntry, type HubItem } from "./hub-state";
import "./extension-hub.css";

const skills = (signal: AbortSignal) => request<SkillManifest[]>("/agent/skills", { signal, cache: "no-store" });
const connections = (signal: AbortSignal) => request<MCPConnection[]>("/agent/mcp", { signal, cache: "no-store" });
const plugins = (signal: AbortSignal) => request<{ items: Plugin[] }>(PLUGINS_API, { signal, cache: "no-store" });
const icons = { Skill: Blocks, MCP: Plug, 插件: Package };
const createSkill = { key: "create", name: "创建 Skill", prompt: "请帮我创建一个 Skill，先和我确认需求，再写入工作区。我的需求是：" };

function useHubItems() {
  const catalog = useExtensionList(skills);
  const mcp = useExtensionList(connections);
  const installed = useExtensionList(plugins);
  const items: HubItem[] = [];
  for (const skill of catalog.data ?? []) {
    const path = skillManifestPath(skill);
    const name = skillDisplayName(skill);
    items.push({ key: `skill:${path}`, kind: "Skill", name, description: skill.description,
      href: skillDetailHref(path, "/extensions"), action: skillNeedsRepair(skill) || !skill.name ? "去修复" : undefined,
      selection: { skill_ids: [path], mcp_server_ids: [] }, prompt: `请使用 Skill「${name}」` });
  }
  for (const server of mcp.data ?? []) {
    items.push({ key: `mcp:${server.id}`, kind: "MCP", name: server.name,
      description: server.tools.filter(tool => server.allowed_tools.includes(tool.name)).map(tool => tool.description || tool.name).join("、"),
      href: mcpHref(server.id, "/extensions"), action: connectionReady(server) ? undefined : server.enabled ? "去配置" : "去启用",
      selection: { skill_ids: [], mcp_server_ids: [server.id] }, prompt: `请使用 MCP「${server.name}」` });
  }
  for (const plugin of installed.data?.items ?? []) {
    const { name, description } = plugin.manifest;
    items.push({ key: `plugin:${plugin.id}`, kind: "插件", name, description, href: pluginHref(plugin.id),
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
        <Tooltip content="管理扩展"><Link className="icon-button" href="/extensions?tab=skills" aria-label="管理扩展"><Settings2 size={18} /></Link></Tooltip>
        <button className="primary skill-add" onClick={e => open(createSkill, e.currentTarget)}><Plus size={16} />创建 Skill</button>
      </div>} />
      <div className="workspace-body extension-page">
        <div className="extension-list-content">
          <nav className="extension-tabs hub-nav" aria-label="扩展">
            <Link href="/extensions" aria-current={!market ? "page" : undefined}>我的扩展</Link>
            <Link href={SKILL_MARKET_PATH} aria-current={market ? "page" : undefined}>发现</Link>
          </nav>
          {market ? <SkillMarketView /> : <MyExtensions key={session.user.id} user={session.user.id} active={entry?.key} open={open} />}
        </div>
      </div>
    </div>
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

function MyExtensions({ user, active, open }: {
  user: string; active?: string; open: (item: AgentEntry, button: HTMLElement) => void;
}) {
  const { items, sources } = useHubItems();
  const storage = `extensions:pins:${user}`;
  const [pins, setPins] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("全部");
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
    && `${item.name} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase()));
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
        <button key={value} aria-pressed={kind === value} onClick={() => setKind(value)}>{value}</button>)}</div>
    </div>
    {groups.map(([name, source]) => source.error && <p key={name} role="alert">{name} 加载失败 <button onClick={source.reload}>重试</button></p>)}
    {!!pinned.length && <section><h2>已固定 <small>{pinned.length}</small></h2><ul className="hub-grid hub-fixed">{pinned.map(renderItem)}</ul></section>}
    {!!rest.length && <section><h2>{pinned.length ? "其他扩展" : kind === "全部" ? "全部扩展" : kind} <small>{rest.length}</small></h2>
      <ul className="hub-grid">{rest.map(renderItem)}</ul></section>}
    {!visible.length && (groups.some(([, s]) => s.loading) ? <WorkspaceSkeleton /> : !groups.some(([, s]) => s.error) &&
      <div className="hub-empty">{query.trim() ? <>没有匹配的扩展 <button onClick={() => setQuery("")}>清除搜索</button></>
        : <>暂无{kind === "全部" ? "扩展" : kind} <Link href={kind === "MCP" ? mcpHref("new", "/extensions") : kind === "插件" ? "/extensions?tab=plugins" : SKILL_MARKET_PATH}>
          {kind === "MCP" ? "添加 MCP" : kind === "插件" ? "管理插件" : "发现 Skill"}</Link></>}</div>)}
  </>;
}
