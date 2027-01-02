"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { MessageCirclePlus, ArrowLeft, ArrowRight, FilePenLine, Trash2, Pencil, Search } from "lucide-react";
import { GeneratedImagePreview } from "../images/generated-image-preview";
import { WorkspaceHeader } from "./workspace-header";
import { API_URL, request } from "../../lib/http/api";
import { useDraftAssist } from "./draft-assist";
import { useWorkspaceWork } from "./work-surface";
import { restoreWork } from "./work-registry";
import type { WorkTarget } from "./work-reference";
import "./media-work.css";

type Cover = { id: string; revision?: string; path: string; preview_url?: string };
type Summary = WorkTarget & { title: string; started?: boolean; count?: number; cover?: Cover; updated_at: string };
type Work<T> = Summary & { state: T };
type Props<T> = {
  account: string; kind: string; label: string; workId?: string; state: T;
  restore: (value: T) => void; adopt: (text: string) => void; clear: () => void;
  hasFile: boolean; selection?: Record<string, string>; blocked?: boolean; showDraftProposal?: boolean;
};

function snapshot(value: unknown): string {
  return JSON.stringify(value, (_, item) => {
    if (item == null) return undefined;
    if (typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]]));
  });
}

export function useMediaWork<T extends { prompt: string }>(props: Props<T>) {
  const { account, kind, label, workId, state, restore, adopt, clear, selection, blocked, showDraftProposal = true } = props;
  const base = `/workbench/${kind}/works`;
  const surface = useWorkspaceWork();
  const router = useRouter();
  const [work, setWork] = useState<Work<T>>();
  const [list, setList] = useState<Summary[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(!!workId);
  const [externalVersion, setExternalVersion] = useState(0);
  const [saving, setSaving] = useState(false);
  const [query, search] = useState("");
  const [browse, setBrowse] = useState(false);
  const [opened, setOpened] = useState(!!workId);
  const [legacy, setLegacy] = useState(false);
  const [candidate, setCandidate] = useState("");
  const preference = (identifier: string) => `media-selection:${account}:${kind}:${identifier}`;
  function select(value: string) {
    setCandidate(value);
    if (work && value) localStorage.setItem(preference(work.work_id), value);
  }
  const [undo, setUndo] = useState<{ before: string; after: string }>();
  const listing = useRef(0);
  const [proposal, suggest] = useState<string>();
  const epoch = useRef(0);
  const current = snapshot(state);
  const live = useRef(current);
  live.current = current;
  const dirty = work ? current !== snapshot(work.state) || title !== work.title : !!(state.prompt.trim() || props.hasFile);
  const target = work && { work_id: work.work_id, version: work.version };
  const applyDraftChange = useCallback((text: string) => { if (!work) adopt(text); }, [work, adopt]);
  const { assist, error: assistError, id } = useDraftAssist(account, kind, snapshot([work?.work_id, state, title]), suggest,
    applyDraftChange);
  const active = surface?.work?.kind === kind && surface.work.id === workId;
  const change = active ? surface?.change : undefined;
  const outdated = !!(work && (externalVersion > work.version ||
    change?.kind === kind && change.work_id === work.work_id && change.version > work.version));
  const pending = busy || saving || !!blocked;
  const editing = useRef(false);
  editing.current = dirty || pending;

  async function history(offset = 0) {
    const page = ++listing.current;
    try {
      const result = await request<{ items: Summary[]; next_offset: number | null }>(`${base}?offset=${offset}&q=${encodeURIComponent(query)}`);
      if (listing.current !== page) return;
      setList(old => offset ? [...old, ...result.items] : result.items);
      setNext(result.next_offset);
    } catch (e) { setError((e as Error).message); }
  }
  function display(item: Work<T>) {
    setWork(item); setTitle(item.title); restore(item.state); setError("");
    setExternalVersion(0);
    setList(old => old.map(row => row.work_id === item.work_id ? { ...row, title: item.title, version: item.version } : row));
    surface?.publishTitle(kind, item.work_id, item.title);
  }
  async function load(identifier: string) {
    const seq = ++epoch.current;
    const before = live.current;
    setBusy(true); setError("");
    try {
      const item = await request<Work<T>>(`${base}/${encodeURIComponent(identifier)}`);
      if (seq !== epoch.current || item.work_id !== identifier) return;
      if (live.current !== before && work) return setError("编辑内容已变化，请重新打开作品。");
      if (work?.work_id === identifier && item.version < work.version) return;
      setOpened(true); setBrowse(false); setLegacy(false); setUndo(undefined); setCandidate(localStorage.getItem(preference(identifier)) ?? "");
      if (!surface) window.history.replaceState(window.history.state, "", `${location.pathname}?work=${identifier}`);
      display(item);
    } catch (e) { if (seq === epoch.current) setError((e as Error).message); }
    finally { if (seq === epoch.current) setBusy(false); }
  }
  useEffect(() => {
    if (!workId && surface?.work?.kind === `${kind}-home`) {
      const key = `work-list:${account}:${surface.work.id}`;
      if (sessionStorage.getItem(key)) { setBrowse(true); sessionStorage.removeItem(key); }
    }
    const params = new URLSearchParams(location.search);
    setLegacy(!workId && params.has(kind === "image" ? "batch" : "task"));
    const routeId = workId ?? (!surface && params.get("work"));
    if (routeId) void load(routeId);
    return () => { ++epoch.current; };
  }, [base, account, workId]);
  useEffect(() => {
    const timer = setTimeout(() => void history(), 150);
    return () => { clearTimeout(timer); ++listing.current; };
  }, [query, account, base, browse]);
  useEffect(() => {
    if (!dirty || pending || outdated || error || (workId && !work)) return;
    const timer = setTimeout(() => void save(), 350);
    return () => clearTimeout(timer);
  }, [current, title, dirty, pending, outdated, error, workId, work]);
  useEffect(() => {
    if (outdated && work && !editing.current) void load(work.work_id);
  }, [change?.kind, change?.work_id, change?.version, work?.work_id, dirty, externalVersion]);
  useEffect(() => {
    if (!work || active) return;
    const port = window.BroadcastChannel && new BroadcastChannel(`saved-work:${account}:${kind}:${work.work_id}`);
    if (!port) return;
    port.onmessage = ({ data }) => {
      if (data?.kind !== kind || data.work_id !== work.work_id || !(data.version > work.version)) return;
      setExternalVersion(before => Math.max(before, data.version));
    };
    return () => port.close();
  }, [work, account, kind, active]);
  function open(identifier: string) {
    if (surface) {
      const tab = restoreWork(account, { kind, id: identifier });
      if (tab) surface.open(tab);
    } else void load(identifier);
  }
  async function save(copy = false, name = title) {
    const seq = ++epoch.current;
    setSaving(true); setError("");
    const updating = !copy && work;
    try {
      const result = await request<Work<T>>(updating ? `${base}/${work.work_id}` : base, {
        method: updating ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: name.trim() || state.prompt.trim().slice(0, 42) || label,
          version: updating ? work.version : undefined, state }),
      });
      if (seq !== epoch.current) return;
      if (surface && copy) {
        const tab = restoreWork(account, { kind, id: result.work_id });
        if (tab) surface.open(tab);
      } else {
        setWork(result); setTitle(result.title);
        surface?.publishTitle(kind, result.work_id, result.title);
        if (copy) { select(""); setOpened(true); }
        if (!surface && !updating) window.history.replaceState(window.history.state, "", `${location.pathname}?work=${result.work_id}`);
      }
      if (!updating || name !== title) void history();
    } catch (e) { if (seq === epoch.current) setError((e as Error).message); }
    finally { if (seq === epoch.current) setSaving(false); }
  }
  function reset(showList: boolean) {
    ++epoch.current;
    if (workId && surface) {
      const tab = restoreWork(account, { kind: `${kind}-home`, id: crypto.randomUUID() });
      if (tab) {
        if (showList) sessionStorage.setItem(`work-list:${account}:${tab.id}`, "1");
        surface.open(tab, surface.work);
      }
      return;
    }
    if (!surface) window.history.replaceState(window.history.state, "", location.pathname);
    clear(); setWork(undefined); setTitle(""); setExternalVersion(0); setError(""); select("");
    setOpened(false); setLegacy(false); setBrowse(showList); search(""); setUndo(undefined);
    if (!showList) void history();
  }
  useEffect(() => {
    if (!surface || (workId && !work) || pending || dirty) return;
    const token = new URLSearchParams(location.search).get("assist");
    if (!token) return;
    const key = `work-assist:${account}:${token}`;
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    const entry = JSON.parse(raw);
    if (entry.kind !== surface.work?.kind || entry.id !== surface.work?.id || entry.id !== (workId ?? surface.work?.id)) return;
    sessionStorage.removeItem(key);
    if (entry.version !== work?.version) return setError("作品已变化，请重新发起协助。");
    if (entry.candidate) select(entry.candidate);
    collaborate(entry.started, entry.selection);
  }, [surface?.work?.id, work, pending, dirty]);
  function collaborate(started: boolean, selected = selection ?? (candidate ? { candidate_id: candidate } : undefined)) {
    if (!surface) {
      const token = crypto.randomUUID();
      sessionStorage.setItem(`work-assist:${account}:${token}`, JSON.stringify({
        kind: work ? kind : `${kind}-home`, id: work?.work_id ?? crypto.randomUUID(), version: work?.version,
        started, selection: selected, candidate,
      }));
      router.push(`/?chat=1&assist=${token}`);
      return;
    }
    if (started && work) assist({ label: work.title, reference: { kind, ...target!,
      selection: selected } }, "");
    else assist({ label: `${label}草稿`, reference: { kind: `${kind}_creation` as const, draft_id: id, version: 1 } }, "");
  }
  const locked = pending || dirty || outdated;
  useEffect(() => {
    if (!dirty && !saving) return;
    const preventLoss = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener("beforeunload", preventLoss);
    return () => window.removeEventListener("beforeunload", preventLoss);
  }, [dirty, saving]);
  const proposalView = showDraftProposal && proposal ? <div className="media-proposal"><strong>Agent 建议</strong><p>{proposal}</p>
    <button onClick={() => suggest(undefined)}>忽略</button>
    <button disabled={pending || proposal.length > 12000} onClick={() => {
      setUndo({ before: state.prompt, after: proposal }); adopt(proposal); suggest(undefined);
    }}>采用建议</button></div> : showDraftProposal && undo && undo.after === state.prompt && <div className="media-proposal">已采用建议
      <button onClick={() => { adopt(undo.before); setUndo(undefined); }}>撤回</button></div>;
  function controls(started: boolean) {
    const editing = opened || started;
    const nav = <nav className="media-work">
      {editing && work ? <>
        <button disabled={locked} onClick={() => reset(true)}><ArrowLeft size={15}/>我的作品</button>
        <button className="media-name" disabled={locked} onClick={() => {
          const name = window.prompt("重命名作品", title)?.trim();
          if (name && name !== title) void save(false, name.slice(0, 120));
        }}><b>{title}</b><Pencil size={14}/></button>
        <button disabled={pending} onClick={() => save(true, `${title.slice(0, 114)} · 副本`)}>另存为</button>
      </> : <>
        <button aria-current={!browse && !legacy} disabled={locked} onClick={() => reset(false)}>创作首页</button>
        <button aria-current={browse} disabled={locked} onClick={() => reset(true)}>我的作品</button>
      </>}
      {!browse && (dirty || work) && <small>{error && dirty ? "未保存" : saving || dirty ? "正在保存…" : started ? "已保存" : "草稿已保存"}</small>}
    </nav>;
    return <>{surface ? nav : <WorkspaceHeader title={`${label}工作台`} titleContent={<><h1>{label}工作台</h1>{nav}</>}/>}
      {(error || assistError) && <p role="alert">{error || assistError} {error && dirty && <button onClick={() => save()}>重试保存</button>}</p>}
      {(outdated || error) && work && <button disabled={pending} onClick={() => {
        if (!dirty || window.confirm("放弃当前修改，打开新版本？")) void load(work.work_id);
      }}>打开新版本</button>}</>;
  }
  const gallery = !browse && !list.some(row => row.work_id !== work?.work_id) ? null : <section className="media-gallery" data-list={browse}>
    <div><h3>{browse ? "我的作品" : "最近创作"}</h3>
      {browse ? <><label><Search size={16}/><input aria-label="搜索作品" placeholder="搜索作品" value={query} maxLength={120} onChange={e => search(e.target.value)}/></label>
        <button onClick={() => { setLegacy(true); setBrowse(false); }}>生成记录</button></> :
        <button disabled={locked} onClick={() => reset(true)}>查看全部 <ArrowRight size={15}/></button>}</div>
    <div className="media-grid">{list.filter(item => browse || item.work_id !== work?.work_id).slice(0, browse ? undefined : 4).map(item =>
      <article key={item.work_id}>
        <div className="media-cover" inert>{!item.cover ? <FilePenLine size={27} strokeWidth={1.4}/> : kind === "image" ?
          <GeneratedImagePreview {...item.cover} name={item.title}/> : <video muted playsInline preload="metadata" src={API_URL + item.cover.preview_url}/>}</div>
        <button disabled={locked} title={item.title} onClick={() => open(item.work_id)}>{item.title}</button>
        <small>{item.count ? `${item.count} 个候选` : item.started ? label : "草稿"} · {new Date(item.updated_at).toLocaleDateString()}</small>
        {browse && <button aria-label={`删除${item.title}`} onClick={async () => {
          if (!confirm(`删除「${item.title}」及其候选？已导出的文件将保留。`)) return;
          try { await request(`${base}/${item.work_id}?version=${item.version}`, { method: "DELETE" }); void history(); }
          catch (e) { setError((e as Error).message); }
        }}><Trash2 size={15}/></button>}
      </article>)}</div>
    {browse && !list.length && <p>{query ? "没有找到相关作品" : "还没有作品"}</p>}
    {browse && next !== null && <button onClick={() => history(next)}>加载更多作品</button>}
  </section>;
  const assistButton = (started: boolean) => <button type="button" onClick={() => collaborate(started)} disabled={locked}>
    <MessageCirclePlus size={16}/>Agent 协助</button>;
  return { controls, gallery, browse, opened, legacy, candidate, select, assistButton, proposal: proposalView,
    target, busy, taskId: active ? surface?.taskId : undefined, canSubmit: !!work && !locked };
}
