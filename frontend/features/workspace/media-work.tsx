"use client";

import { useEffect, useRef, useState } from "react";
import { MessageCirclePlus, Save } from "lucide-react";
import { request } from "../../lib/http/api";
import { useDraftAssist } from "./draft-assist";
import { useWorkspaceWork } from "./work-surface";
import { restoreWork } from "./work-registry";
import type { WorkTarget } from "./work-reference";
import "./media-work.css";

type Summary = WorkTarget & { title: string };
type Work<T> = Summary & { state: T };
type Props<T> = {
  account: string; kind: string; label: string; workId?: string; state: T;
  restore: (value: T) => void; adopt: (text: string) => void; clear: () => void;
  selection?: Record<string, string>; blocked?: boolean;
};

function snapshot(value: unknown): string {
  return JSON.stringify(value, (_, item) => {
    if (item == null) return undefined;
    if (typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]]));
  });
}

export function useMediaWork<T extends { prompt: string }>(props: Props<T>) {
  const { account, kind, label, workId, state, restore, adopt, clear, selection, blocked } = props;
  const base = `/workbench/${kind}/works`;
  const surface = useWorkspaceWork();
  const [work, setWork] = useState<Work<T>>();
  const [list, setList] = useState<Summary[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(!!workId);
  const [externalVersion, setExternalVersion] = useState(0);
  const [proposal, suggest] = useState<string>();
  const epoch = useRef(0);
  const current = snapshot(state);
  const live = useRef(current);
  live.current = current;
  const dirty = work ? current !== snapshot(work.state) || title !== work.title : !!(state.prompt || title || selection);
  const target = work && { work_id: work.work_id, version: work.version };
  const { assist, error: assistError, id } = useDraftAssist(account, kind, snapshot([work?.work_id, state, title]), suggest);
  const active = surface?.work?.kind === kind && surface.work.id === workId;
  const change = active ? surface?.change : undefined;
  const outdated = !!(work && (externalVersion > work.version ||
    change?.kind === kind && change.work_id === work.work_id && change.version > work.version));
  const pending = busy || !!blocked;
  const editing = useRef(false);
  editing.current = dirty || pending;

  async function history(offset = 0) {
    try {
      const result = await request<{ items: Summary[]; next_offset: number | null }>(`${base}?offset=${offset}`);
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
      display(item);
    } catch (e) { if (seq === epoch.current) setError((e as Error).message); }
    finally { if (seq === epoch.current) setBusy(false); }
  }
  useEffect(() => {
    void history();
    if (workId) void load(workId);
    return () => { ++epoch.current; };
  }, [base, account, workId]);
  useEffect(() => {
    if (outdated && work && !editing.current) void load(work.work_id);
  }, [change?.kind, change?.work_id, change?.version, work?.work_id, dirty, externalVersion]);
  useEffect(() => {
    if (!work || surface) return;
    const port = window.BroadcastChannel && new BroadcastChannel(`saved-work:${account}:${kind}:${work.work_id}`);
    if (!port) return;
    port.onmessage = ({ data }) => {
      if (data?.kind !== kind || data.work_id !== work.work_id || !(data.version > work.version)) return;
      setExternalVersion(before => Math.max(before, data.version));
    };
    return () => port.close();
  }, [work, account, kind, !!surface]);
  function open(identifier: string) {
    if (surface) {
      const tab = restoreWork(account, { kind, id: identifier });
      if (tab) surface.open(tab);
    } else void load(identifier);
  }
  async function save(copy = false) {
    const seq = ++epoch.current;
    setBusy(true); setError("");
    const updating = !copy && work;
    try {
      const result = await request<Work<T>>(updating ? `${base}/${work.work_id}` : base, {
        method: updating ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: title.trim() || state.prompt.trim().slice(0, 42) || label,
          version: updating ? work.version : undefined, state }),
      });
      if (seq !== epoch.current) return;
      if (surface && !updating) {
        const tab = restoreWork(account, { kind, id: result.work_id });
        if (tab) surface.open(tab, copy ? undefined : surface.work);
      } else if (live.current === current) display(result);
      else { setWork(result); setTitle(result.title); }
      void history();
    } catch (e) { if (seq === epoch.current) setError((e as Error).message); }
    finally { if (seq === epoch.current) setBusy(false); }
  }
  function collaborate() {
    const text = state.prompt ? `当前提示词：${state.prompt}\n` : "";
    if (work) assist({ label: work.title, reference: { kind, ...target!, selection } }, text);
    else assist({ label: `${label}草稿`, reference: { kind: `${kind}_creation` as const, draft_id: id, version: 1 } },
      `${text}请给出一条可直接采用的${label}提示词建议，不生成。`);
  }
  const controls = <div className="media-work">
    <select aria-label="打开作品" disabled={pending} value="" onChange={e => {
      const value = e.target.value;
      if (value === "more") return void history(next!);
      if (!surface && dirty && !window.confirm("当前有未保存的修改，确定离开？")) return;
      if (value === "new") {
        if (surface) surface.open(restoreWork(account, { kind: `${kind}-home`, id: crypto.randomUUID() })!);
        else { setWork(undefined); setExternalVersion(0); setTitle(""); setError(""); clear(); }
      } else if (value) open(value);
    }}>
      <option value="">我的作品</option><option value="new">新建{label}作品</option>
      {list.map(item => <option key={item.work_id} value={item.work_id}>{item.title} · v{item.version}</option>)}
      {next !== null && <option value="more">加载更多作品</option>}
    </select>
    <input aria-label="作品名称" placeholder={`未命名${label}作品`} maxLength={120} value={title}
      disabled={pending} onChange={e => setTitle(e.target.value)}/>
    {work && <small>v{work.version}{dirty && " · 未保存"}</small>}
    <button type="button" onClick={() => save()} disabled={pending || !!work && !dirty || outdated}><Save size={15}/>保存作品</button>
    {work && <button type="button" disabled={pending} onClick={() => save(true)}>另存为</button>}
    <button type="button" onClick={collaborate} disabled={pending || !!work && dirty || outdated}>
      <MessageCirclePlus size={15}/>Agent 协作</button>
    {work && dirty && !outdated && <small>请先保存修改，再协作或生成。</small>}
    {outdated && <button type="button" disabled={pending} onClick={() => {
      if (!dirty || window.confirm("放弃当前修改，打开新版本？")) void load(work.work_id);
    }}>打开新版本</button>}
    {proposal && !work && <div className="media-proposal"><strong>Agent 建议</strong><p>{proposal}</p>
      <button type="button" onClick={() => suggest(undefined)}>忽略</button>
      <button type="button" disabled={pending || proposal.length > 12000} onClick={() => { adopt(proposal); suggest(undefined); }}>采用建议</button></div>}
    {(error || assistError) && <small role="alert">{error || assistError}</small>}
  </div>;
  return { controls, target, busy, taskId: active ? surface?.taskId : undefined, canSubmit: !busy && !(work && dirty) && !outdated && (!workId || !!work) };
}
