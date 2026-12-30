"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, AudioLines, BookOpen, FileUp, Users, LayoutGrid, List, Search, Plus, MessageCirclePlus } from "lucide-react";
import { useRouter } from "next/navigation";
import { Dialog } from "../../components/ui/dialog";
import { stageWork, type WorkMention } from "../workspace/work-reference";
import { useWorkspaceWork } from "../workspace/work-surface";
import { WorkspaceHeader } from "../workspace/workspace-header";
import { audioWork } from "./handoff";
import { request } from "../../lib/http/api";
import { splitScript } from "./script";
import { AudioStudio, type Library, speechPrice, voiceSettings } from "./audio-studio";
import "./creation.css";

export function Cover({ id }: { id: string }) {
  const seed = (3 + Array.from(id).reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 9, 0)) % 9;
  return <div className="sound-cover" style={{ backgroundImage: `url(/audio-art/art-${seed}.webp)` }}/>;
}

const modes = [
  { title: "文字配音", Icon: AudioLines, hint: "写下一句想听到的话…" },
  { title: "长文朗读", Icon: BookOpen, hint: "粘贴文章或导入文稿，每段单独配音…" },
  { title: "多人对白", Icon: Users, hint: "小满：今天去哪儿？\n小雨：沿着河，一直走到海边。" },
] as const;
type Summary = { work_id: string; version: number; title: string; updated_at: string; segment_count: number; adopted_count: number; has_roles: boolean };
const screens = ["创作首页", "我的作品", "声音库"];
export function StudioNav({ screen, change }: { screen: number; change?: (i: number) => void }) {
  return <nav aria-label="音频工作台">{screens.map((name,i) => change
    ? <button key={name} aria-current={screen===i?"page":undefined} onClick={() => change(i)}>{name}</button>
    : <a key={name} aria-current={screen===i?"page":undefined} href={["/audio-studio","/audio-studio?list=1","/audio-studio?voices=1"][i]}>{name}</a>)}</nav>;
}

export function AudioHome({ account, initial = 0, tabId }: { account: string; initial?: number; tabId?: string }) {
  const surface = useWorkspaceWork();
  const router = useRouter();
  const [screen, setScreen] = useState(initial);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState(0);
  const [grid, setGrid] = useState(false);
  const [localWork, setLocalWork] = useState<Summary>();
  function change(i: number) {
    setScreen(i);
    if (!tabId) history.pushState(null, "", ["/audio-studio","/audio-studio?list=1","/audio-studio?voices=1"][i]);
  }
  useEffect(() => setScreen(initial), [initial]);
  const [voice, setVoice] = useState<{ name: string; settings: ReturnType<typeof voiceSettings> }>();
  const [picking, setPicking] = useState(false);
  const [library, setLibrary] = useState<Library>();
  const attempt = useRef({ body: "", key: "" });
  useEffect(() => {
    if (!voice || library) return;
    const controller = new AbortController();
    request<Library>("/audio/voices", { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setLibrary(data); })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [voice, library]);
  function open(id: string) {
    if (surface && tabId) surface.open(audioWork(account,id), {kind:"audio-home",id:tabId});
    else location.assign(`/audio-studio?work=${encodeURIComponent(id)}`);
  }
  const [mode, setMode] = useState(0);
  const [drafts, setDrafts] = useState<string[]>([]);
  const [items, setItems] = useState<Summary[]>([]);
  const [offset, setOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const key = `audio-home:${account}${tabId ? `:${tabId}` : ""}`;
  function assist(mention: WorkMention, text = "") {
    try {
      if (surface) surface.mention(mention, text);
      else router.push(stageWork(account, mention, text));
    } catch { setError("无法暂存引用，请检查浏览器存储后重试。"); }
  }
  function assistWork(item: Summary) {
    try {
      if (localStorage.getItem(`script:${account}:${item.work_id}`)) {
        setLocalWork(item);
        return;
      }
    } catch { setError("无法读取本地草稿，请打开作品确认。"); return; }
    assist({ label: item.title, reference: { kind:"audio", work_id:item.work_id, version:item.version } });
  }
  async function load(start: number) {
    setLoading(true);
    setLoadError("");
    try {
      const page = await request<{items: Summary[]; next_offset: number | null}>(`/audio/works?offset=${start}`);
      setItems(old => start ? [...old, ...page.items] : page.items);
      setOffset(page.next_offset);
    } catch (e) { setLoadError((e as Error).message); }
    finally { setLoading(false); }
  }
  useEffect(() => {
    if (screen===1 && (query.trim() || filter) && offset != null && !loading && !loadError) void load(offset);
  }, [screen, query, filter, offset, loading, loadError]);
  useEffect(() => {
    void load(0);
    try {
      const saved = JSON.parse(localStorage.getItem(key) || "{}");
      setDrafts(saved.drafts ?? []);
      setMode(saved.mode ?? 0);
      setVoice(saved.voice);
    } catch { /* 本地草稿不可用时仍可创作。 */ }
  }, [key]);
  function remember(drafts: string[], mode: number, voiceChoice: typeof voice) {
    try { localStorage.setItem(key, JSON.stringify({ drafts, mode, voice: voiceChoice })); }
    catch { setError("浏览器未能保存草稿，请先复制文稿。"); }
  }
  function update(value: string, index = mode) {
    const next = [...drafts];
    next[index] = value;
    setDrafts(next);
    setMode(index);
    remember(next, index, voice);
  }
  const selected = library?.voices.find(v => v.voice_id === voice?.settings.voice_id);
  const model = library?.models.find(m => m.id === voice?.settings.model_id && selected?.models[m.id] && selected.models[m.id] !== "register");
  const price = speechPrice(model);
  const text = drafts[mode] ?? "";
  const limit = Array.from(text).length > 50000;
  async function generate() {
    if (!voice || !model || !price || limit || !text.trim()) return;
    setBusy(true);
    setError("");
    try {
      const { voice_id, rate, pitch } = voice.settings;
      const body = JSON.stringify({ operation: "generate", capability: "speech_synthesis", replace: true,
        title: Array.from(text.trim().split("\n")[0]).slice(0, 32).join(""), segment: "1", text,
        model_id: model.id, parameters: { voice_id, rate, pitch } });
      if (attempt.current.body !== body) attempt.current = { body, key: crypto.randomUUID() };
      const result = await request<{work_id:string}>("/audio/tasks", { method: "POST", body,
        headers: { "Content-Type": "application/json", "Idempotency-Key": attempt.current.key } });
      update("");
      open(result.work_id);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  }
  async function create() {
    setBusy(true);
    setError("");
    try {
      const lines = splitScript(drafts[mode], mode === 2).map(row => ({ ...row, ...voice?.settings }));
      if (lines.length > 500) throw new Error("单篇最多 500 段，请分篇导入。");
      const work = await request<Summary>("/audio/script", { method: "PUT",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ lines }) });
      update("");
      open(work.work_id);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  }
  const visible = screen === 0 ? items.slice(0,3) : items.filter(item =>
    item.title.toLowerCase().includes(query.trim().toLowerCase()) && (!filter || !!item.adopted_count === (filter===2)));
  const nav = <StudioNav screen={screen} change={change}/>;
  return <>
    {!tabId && <WorkspaceHeader title="音频工作台" titleContent={<div className="sound-actions">{nav}</div>}/>}
    <div className="workspace-body sound-page">{tabId && <div className="sound-actions">{nav}</div>}
    <main className="sound-home" key={screen}>
    {localWork && <Dialog title="这篇作品有未保存的修改" restoreTrigger initialFocusSelector=".sound-primary" onClose={()=>setLocalWork(undefined)}>
      <div className="sound-settings">
        <p>先打开《{localWork.title}》检查草稿，再点击「Agent 协助」保存并引用最新文稿。</p>
        <button className="sound-primary" onClick={()=>open(localWork.work_id)}>打开草稿</button>
      </div>
    </Dialog>}
    {(screen===2 || picking) && <AudioStudio account={account} picker={{ standalone:screen===2, current: voice?.settings.voice_id ?? "",
      onAssist: v => assist({ label:`文字配音 · ${v.name}`, reference:{kind:"audio_creation",mode:"文字配音",voice_id:v.voice_id} }),
      onClose: () => picking ? setPicking(false) : change(0), onPick(v, library) {
        setLibrary(library);
        setError("");
        const selected = v && { name: v.name, settings: voiceSettings(v, library.models) };
        setVoice(selected);
        remember(drafts, mode, selected);
        if (picking) setPicking(false);
        else change(0);
      } }}/>}
    {screen===0 && <><div className="sound-hero"><div><h1>声音创作</h1><p>从一句话、一篇文章或一段对话开始</p></div><div className="sound-wave"/></div>
    <div className="sound-paper">
      <div className="sound-row">{modes.map(({ title, Icon }, i) =>
        <button key={title} disabled={busy} aria-pressed={i === mode} onClick={() => update(drafts[i] ?? "", i)}>
          <Icon size={16}/>{title}</button>)}</div>
      <textarea aria-label={modes[mode].title} disabled={busy} value={drafts[mode] ?? ""}
        onChange={e => update(e.target.value)} placeholder={modes[mode].hint}/>
      <div className="sound-row sound-start">
        <label className="sound-upload"><FileUp size={16}/>导入文稿
          <input type="file" disabled={busy} accept=".txt,.md" onChange={async e => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            setBusy(true);
            try { update([drafts[mode], await file.text()].filter(Boolean).join("\n")); }
            catch { setError("无法读取文稿，请粘贴文字。"); } finally { setBusy(false); }
          }}/>
        </label>
        <button disabled={busy} aria-haspopup="dialog" onClick={() => setPicking(true)}><AudioLines size={16}/>{voice?.name || "选择声音"}</button>
        <button className="sound-delegate" disabled={busy} onClick={()=>assist({
          label:[modes[mode].title,voice?.name].filter(Boolean).join(" · "),
          reference:{kind:"audio_creation",mode:modes[mode].title,voice_id:voice?.settings.voice_id},
        },drafts[mode])}><MessageCirclePlus size={16}/>Agent 协助</button>
        <button className={mode ? "sound-primary" : "sound-manuscript"} disabled={busy || !text.trim()} onClick={create}>
          进入文稿<ArrowRight size={17}/></button>
      </div>
      {mode===0 && <div className="sound-row sound-submit">
        <small role="status">{limit ? "单次最多 50000 字，请缩短文稿或分段配音。" : !voice ? "请选择朗读声音" :
          !library ? "正在读取计费信息…" : price || "当前声音不可用，请重新选择。"}</small>
        <button className="sound-primary" disabled={busy || !price || !text.trim() || limit} onClick={generate}>
          <AudioLines size={17}/>生成配音</button>
      </div>}
    </div>{!!items.length && <div className="sound-row sound-recent"><h2>继续创作</h2>
      <button onClick={() => change(1)}>全部作品<ArrowRight size={15}/></button></div>}</>}
    {screen===1 && <><div className="sound-row"><h1>我的作品</h1><button className="sound-primary" onClick={() => change(0)}><Plus size={17}/>新建作品</button></div>
      <div className="sound-filters">{["全部","草稿","已配音"].map((name,i)=><button key={name} aria-current={filter===i} onClick={()=>setFilter(i)}>{name}</button>)}
        <label><Search size={16}/><input type="search" aria-label="搜索作品" placeholder="搜索作品" value={query} onChange={e=>setQuery(e.target.value)}/></label>
        <button aria-label={grid?"列表视图":"封面视图"} onClick={()=>setGrid(!grid)}>{grid?<List size={16}/>:<LayoutGrid size={16}/>}</button></div>
      {!visible.length && !offset && !loading && !loadError && <p>{items.length?"没有匹配的作品":"暂无作品"}</p>}</>}
    {screen!==2 && loadError && <p role="alert">{loadError} <button onClick={()=>load(offset ?? 0)}>重试</button></p>}
    {error && <p role="alert">{error}</p>}
    {screen!==2 && <div className="sound-shelf" data-list={screen===1&&!grid}>
      {visible.map(item => <div className="sound-item" key={item.work_id}><button className="sound-open" onClick={()=>open(item.work_id)}>
        <Cover id={item.work_id}/><span><strong>{item.title}</strong>
        <small>{item.has_roles?"多人对白":item.segment_count?"文字配音":"音频任务"} · {!item.adopted_count?"草稿":screen===1&&!grid?`${item.adopted_count} 段已采用`:`${item.segment_count} 段`}</small></span>
        <small>{new Date(item.updated_at).toLocaleDateString()}</small></button>
        <button className="sound-item-assist" title="Agent 协助" aria-label={`Agent 协助：${item.title}`} onClick={()=>assistWork(item)}>
          <MessageCirclePlus size={16}/><span>Agent 协助</span></button></div>)}
    </div>}
    {screen===1 && offset != null && !loadError && <button disabled={loading} onClick={() => load(offset)}>{loading?"正在加载…":"更多作品"}</button>}
  </main></div></>;
}
