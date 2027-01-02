"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, AudioLines, Users, LayoutGrid, List, Search, Plus, MessageCirclePlus } from "lucide-react";
import { Narration } from "./narration";
import { FileAudio } from "lucide-react";
import { Transcribe } from "./transcription";
import { ScriptEditor } from "./script-editor";
import { ChoiceMenu } from "../../components/ui/choice-menu";
import { useRouter } from "next/navigation";
import { Dialog } from "../../components/ui/dialog";
import { stageWork, type WorkMention } from "../workspace/work-reference";
import { useDraftAssist } from "../workspace/draft-assist";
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
  { title: "多人对白", Icon: Users, hint: "小满：今天去哪儿？\n小雨：沿着河，一直走到海边。" },
  { title: "音频转文字", Icon: FileAudio, hint: "" },
] as const;
type Summary = { kind?: string; work_id: string; version: number; title: string; updated_at: string; segment_count: number; adopted_count: number; has_roles: boolean; has_recording?: boolean };
const screens = ["创作首页", "我的作品", "声音库"];
export function StudioNav({ screen, change }: { screen: number; change?: (i: number) => void }) {
  return <nav aria-label="音频工作台">{screens.map((name,i) => change
    ? <button key={name} aria-current={screen===i?"page":undefined} onClick={() => change(i)}>{name}</button>
    : <a key={name} aria-current={screen===i?"page":undefined} href={["/audio-studio","/audio-studio?list=1","/audio-studio?voices=1"][i]}>{name}</a>)}</nav>;
}

export function AudioHome({ account, initial = 0, tabId, workId }: { account: string; initial?: number; tabId?: string; workId?:string|null }) {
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
  const [rate,setRate] = useState(1);
  const scroll = useRef(0);
  const page = useRef<HTMLDivElement>(null);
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
    else {
      scroll.current = page.current?.scrollTop ?? 0;
      history.pushState({audioSource:screen}, "", `/audio-studio?work=${encodeURIComponent(id)}${screen===1?"&list=1":""}`);
    }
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
    if (workId) return;
    setBusy(false);
    if (!items.length || screen===0) void load(0);
    if (page.current) page.current.scrollTop=scroll.current;
    try {
      const saved = JSON.parse(localStorage.getItem(key) || "{}");
      const restored = saved.drafts ?? [];
      if (restored[1]) {
        restored[0] = [restored[0],restored[1]].filter(Boolean).join("\n\n");
        restored[1] = "";
      }
      setDrafts(restored);
      setMode([2,4].includes(saved.mode) ? saved.mode : 0);
      setVoice(saved.voice);
      setRate(saved.voice?.settings.rate ?? 1);
    } catch { /* 本地草稿不可用时仍可创作。 */ }
  }, [key,workId]);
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
  const [proposal, suggest] = useState<string>();
  const draft = useDraftAssist(account, "audio", JSON.stringify([key, workId, mode, text, voice, rate]), suggest);
  const limit = Array.from(text).length > 50000;
  async function generate() {
    if (!voice || !model || !price || limit || !text.trim()) return;
    setBusy(true);
    setError("");
    try {
      const { voice_id, pitch } = voice.settings;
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
      const lines = splitScript(drafts[mode], true);
      if (lines.some(row=>!row.role || !row.text.trim())) throw new Error("请每行写一句，格式为「角色：台词」。");
      const count = new Set(lines.map(row=>row.role)).size;
      if (count < 2 || count > 3) throw new Error("多人对白支持 2 到 3 个角色，已保留原稿。");
      if (lines.length > 500) throw new Error("单篇最多 500 段，请分篇导入。");
      const work = await request<Summary>("/audio/script", { method: "PUT",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ lines }) });
      update("");
      open(work.work_id);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  }
  const visible = screen === 0 ? items.slice(0,3) : items.filter(item =>
    item.title.toLowerCase().includes(query.trim().toLowerCase()) &&
    (!filter || (item.kind==="transcription" ? 3 : item.adopted_count || item.has_recording ? 2 : 1) === filter));
  const nav = <StudioNav screen={screen} change={change}/>;
  if (workId) return <ScriptEditor key={workId} id={workId} account={account} source={initial} change={change}/>;
  function pick(v:Library["voices"][number]|undefined, data:Library, target=mode) {
    setLibrary(data);
    setError("");
    const choice = v && {name:v.name, settings:{...voiceSettings(v,data.models),rate}};
    setVoice(choice);
    setMode(target);
    remember(drafts,target,choice);
  }
  return <>
    {!tabId && <WorkspaceHeader title="音频工作台" titleContent={<div className="sound-actions">{nav}</div>}/>}
    <div ref={page} className="workspace-body sound-page">{tabId && <div className="sound-actions">{nav}</div>}
    <main className="sound-home" key={screen}>
    {localWork && <Dialog title="这篇作品有未保存的修改" restoreTrigger initialFocusSelector=".sound-primary" onClose={()=>setLocalWork(undefined)}>
      <div className="sound-settings">
        <p>先打开《{localWork.title}》检查草稿，再点击「Agent 协助」保存并引用最新文稿。</p>
        <button className="sound-primary" onClick={()=>open(localWork.work_id)}>打开草稿</button>
      </div>
    </Dialog>}
    {screen===2 && <AudioStudio account={account} picker={{ standalone:true, current: voice?.settings.voice_id ?? "",
      onAssist: v => assist({ label:`文字配音 · ${v.name}`, reference:{kind:"audio_creation",mode:"文字配音",voice_id:v.voice_id} }),
      onClose: () => change(0), onPick(v, library) {
        pick(v,library,0);
        change(0);
      } }}/>}
    {screen===0 && <><div className="narration-title">
      <ChoiceMenu label="创作方式" triggerClass="narration-mode" value={String(mode)} disabled={busy}
        options={modes.map(({title,Icon},i)=>({value:String(i*2),label:title,content:<><Icon size={16}/>{title}</>}))}
        onChange={i=>update(drafts[Number(i)]??"",Number(i))}/><div className="sound-wave"/></div>
    {mode===4 ? <Transcribe account={account} open={open} busy={busy} setBusy={setBusy}/> :
    <Narration key={mode} account={account} dialogue={mode===2} busy={busy} text={text} voice={voice && {name:voice.name,voice_id:voice.settings.voice_id}}
      rate={rate} price={mode ? undefined : price} onText={value=>update(value)} onVoice={pick}
      onRate={n=>{
        setRate(n);
        const next=voice && {...voice,settings:{...voice.settings,rate:n}};
        setVoice(next);
        remember(drafts,mode,next);
      }}
      actions={<button disabled={busy} onClick={()=>draft.assist({
        label:[modes[mode/2].title,mode===0?voice?.name:undefined].filter(Boolean).join(" · "),
        reference:{kind:"audio_creation",mode:mode===2?"多人对白":"文字配音",voice_id:mode===0?voice?.settings.voice_id:undefined},
      },text)}><MessageCirclePlus size={16}/>Agent 协助</button>}
      submit={mode ? <button className="sound-primary" disabled={busy || !text.trim()} onClick={create}>分配角色<ArrowRight size={16}/></button> :
        <button className="sound-primary" disabled={busy || !price || !text.trim() || limit} onClick={generate}>
          <AudioLines size={17}/>生成配音</button>}/>}
    {draft.error && <p role="alert">{draft.error}</p>}
    {proposal && mode !== 4 && <section className="voice-suggestion">
      <strong>Agent 建议</strong><p style={{ whiteSpace: "pre-wrap" }}>{proposal}</p>
      <button onClick={() => suggest(undefined)}>忽略</button>
      <button disabled={busy || Array.from(proposal).length > 50000} onClick={() => { update(proposal); suggest(undefined); }}>采用建议</button>
    </section>}
    {!!items.length && <div className="sound-row sound-recent"><h2>继续创作</h2>
      <button onClick={() => change(1)}>全部作品<ArrowRight size={15}/></button></div>}</>}
    {screen===1 && <><div className="sound-row"><h1>我的作品</h1><button className="sound-primary" onClick={() => change(0)}><Plus size={17}/>新建作品</button></div>
      <div className="sound-filters">{["全部","草稿","已配音","转写"].map((name,i)=><button key={name} aria-current={filter===i} onClick={()=>setFilter(i)}>{name}</button>)}
        <label><Search size={16}/><input type="search" aria-label="搜索作品" placeholder="搜索作品" value={query} onChange={e=>setQuery(e.target.value)}/></label>
        <button aria-label={grid?"列表视图":"封面视图"} onClick={()=>setGrid(!grid)}>{grid?<List size={16}/>:<LayoutGrid size={16}/>}</button></div>
      {!visible.length && !offset && !loading && !loadError && <p>{items.length?"没有匹配的作品":"暂无作品"}</p>}</>}
    {screen!==2 && loadError && <p role="alert">{loadError} <button onClick={()=>load(offset ?? 0)}>重试</button></p>}
    {error && <p role="alert">{error}</p>}
    {screen!==2 && <div className="sound-shelf" data-list={screen===1&&!grid}>
      {visible.map(item => <div className="sound-item" key={item.work_id}><button className="sound-open" onClick={()=>open(item.work_id)}>
        <Cover id={item.work_id}/><span><strong>{item.title}</strong>
        <small>{item.kind==="transcription" ? "音频转文字" : <>{item.has_roles?"多人对白":item.segment_count?"文字配音":"音频任务"} · {item.has_recording?"整篇录音":!item.adopted_count?"草稿":screen===1&&!grid?`${item.adopted_count} 段已采用`:`${item.segment_count} 段`}</>}</small></span>
        <small>{new Date(item.updated_at).toLocaleDateString()}</small></button>
        <button className="sound-item-assist" title="Agent 协助" aria-label={`Agent 协助：${item.title}`} onClick={()=>assistWork(item)}>
          <MessageCirclePlus size={16}/><span>Agent 协助</span></button></div>)}
    </div>}
    {screen===1 && offset != null && !loadError && <button disabled={loading} onClick={() => load(offset)}>{loading?"正在加载…":"更多作品"}</button>}
  </main></div></>;
}
