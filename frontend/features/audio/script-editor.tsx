"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useWorkspaceWork } from "../workspace/work-surface";
import { ArrowLeft, AudioLines, Plus, Undo2, MessageCirclePlus, SlidersHorizontal, Pause, Play, ChevronDown, Download, FolderPlus } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { WavePlayer } from "./wave-player";
import { stageWork } from "../workspace/work-reference";
import { useRouter } from "next/navigation";
import { API_URL, request } from "../../lib/http/api";
import { AudioStudio, type Library, speechPrice, voiceSettings, voiceArt } from "./audio-studio";
import { ChoiceMenu } from "../../components/ui/choice-menu";
import { splitScript, type Line } from "./script";
import { StudioNav } from "./audio-home";
import { Narration } from "./narration";
import { Dialogue } from "./dialogue";
import { WorkspaceHeader } from "../workspace/workspace-header";
import "./creation.css";
import { TranscriptView, type Transcript } from "./transcription";

type Segment = Partial<Line> & { position?: number; candidate_id?: string; previous_choice?: string | null; version: number };
type Take = { task_id: string; request: { segment: string; operation: string; text: string; whole_script?:boolean; dialogue?:{cast:Record<string,string>;roles:string[]}; candidate_id?: string; parameters?: {voice_id?:string} };
  terminal: boolean; error?: string; status: string; download_url?: string; credits?: string };
type Work = { kind?:string; work_id: string; title: string; version: number; segments: Record<string, Segment>; tasks: Take[] };
type Draft = { version: number; lines: Line[] };
function linesOf(work: Work): Line[] {
  return Object.entries(work.segments).sort(([, a], [, b]) => (a.position ?? 0) - (b.position ?? 0))
    .map(([segment, s]) => ({ segment, text: s.text ?? "", role: s.role ?? "", model_id: s.model_id ?? null,
      voice_id: s.voice_id ?? "", rate: s.rate ?? 1, pitch: s.pitch ?? 1 }));
}
function write<T>(path: string, data: object, key?: string) {
  return request<T>(`/audio/${path}`, { method: path.startsWith("tasks") ? "POST" : "PUT",
    headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
    body: JSON.stringify(data) });
}

export function ScriptEditor({ account, id, initialSegment = "", initialTask, source=0, change }: {
  source?:number; change?:(i:number)=>void;
  account: string; id: string; initialSegment?: string; initialTask?: string;
}) {
  const surface = useWorkspaceWork();
  const router = useRouter();
  const publishTitle = surface?.publishTitle;
  const changeVersion = surface?.change?.version;
  const taskId = surface?.taskId;
  const [selection, setSelection] = useState<{segment: string; start: number; end: number}>();
  const [work, setWork] = useState<Work>();
  const [library, setLibrary] = useState<Library>({ models: [], voices: [] });
  const [draft, setDraft] = useState<Draft>();
  const [active, setActive] = useState(initialSegment);
  const [settings, setSettings] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [editing,setEditing]=useState(!!initialSegment);
  const [whole, setWhole] = useState<Line>();
  const [picking, setPicking] = useState<"all"|"line">();
  const voiceTrigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (picking || !voiceTrigger.current) return;
    voiceTrigger.current.focus({preventScroll:true});
    voiceTrigger.current = null;
  }, [picking]);
  const [track, setTrack] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [trigger,setTrigger]=useState(0);
  const [single,setSingle]=useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const key = `script:${account}:${id}`;
  const endpoint = `/audio/works/${encodeURIComponent(id)}`;
  const attempt = useRef({ signature: "", key: "" });
  const lines = draft?.lines ?? (work && work.kind!=="transcription" ? linesOf(work) : []);
  const line = whole ?? lines.find(row => row.segment === active) ?? lines[0];
  const pending = work?.tasks.some(task => !task.terminal);
  const stale = draft && draft.version !== work?.version;
  useLayoutEffect(() => {
    if (work) publishTitle?.("audio", id, work.title);
  }, [publishTitle, work, id]);
  useEffect(() => { setActive(initialSegment); }, [initialSegment]);
  useLayoutEffect(() => { setSelection(undefined); }, [work?.version, draft]);
  useEffect(() => {
    if (!work || busy || pending) return;
    const newVersion = changeVersion && changeVersion > work.version;
    const newTask = taskId && !work.tasks.some(t => t.task_id === taskId);
    if (!newVersion && !newTask) return;
    const controller = new AbortController();
    request<Work>(endpoint, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted && data.version >= work.version) setWork(data);
    }).catch(e => !controller.signal.aborted && setError(e.message));
    return () => controller.abort();
  }, [changeVersion, taskId, work?.version, busy, pending, endpoint]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    request<Library>("/audio/voices", { signal }).then(setLibrary).catch(e => !signal.aborted && setError(e.message));
    request<Work>(endpoint, { signal }).then(data => {
      if (signal.aborted) return;
      setWork(data);
      const cached = localStorage.getItem(key);
      if (cached) setDraft(JSON.parse(cached));
    }).catch(e => !signal.aborted && setError(e.message));
    return () => controller.abort();
  }, [endpoint, key]);
  useEffect(() => {
    if (!pending || busy) return;
    const controller = new AbortController();
    let timer = setTimeout(refresh, 2500);
    async function refresh() {
      try {
        const next = await request<Work>(endpoint, { signal: controller.signal });
        if (!controller.signal.aborted) setWork(next);
      } catch {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 5000);
      }
    }
    return () => { clearTimeout(timer); controller.abort(); };
  }, [work, pending, busy, endpoint]);
  function update(next: Line[]) {
    if (!work) return;
    const value = { version: draft?.version ?? work.version, lines: next };
    setDraft(value);
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch { setError("本地空间不足，请及时保存文稿。"); }
  }
  function edit(patch: Partial<Line>) {
    if (whole) { setWhole({ ...whole, ...patch }); return; }
    update(lines.map(row => row.segment === line.segment ? { ...row, ...patch } : row));
  }
  function clearDraft() {
    setDraft(undefined);
    localStorage.removeItem(key);
  }
  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  if (!work) return <div className="sound-page"><p role="status">{error || "正在打开文稿…"}</p>
    {error && <a href="/audio-studio"><ArrowLeft size={16}/>我的作品</a>}</div>;
  const selectedIndex = lines.findIndex(row => row.segment === active);
  const range = selection?.segment === active ? selection : undefined;
  const scopeLabel = selectedIndex < 0 ? "整篇" : `第 ${selectedIndex + 1} 段${range ? "选文" : ""}`;
  async function assist() {
    if (!work || stale) return;
    const saved = draft ? await save() : work;
    if (!saved) return;
    const mention = { label: `${work.title} · ${scopeLabel}`, reference: {
      kind: "audio" as const, work_id: id, version: saved.version,
      ...(selectedIndex >= 0 ? { segment: active, ...range } : {}),
    } };
    if (surface) surface.mention(mention);
    else {
      try { router.push(stageWork(account, mention)); }
      catch { setError("无法暂存引用，请检查浏览器存储后重试。"); }
    }
  }
  const version = { work_id: id, version: work.version };
  const header = !surface && <WorkspaceHeader title="音频工作台" titleContent={<div className="sound-actions"><StudioNav screen={source} change={change}/></div>}/>;
  const back = !surface && <button className="narration-back" onClick={()=>{
    if (history.state?.audioSource===source) history.back();
    else router.replace(source===1?"/audio-studio?list=1":"/audio-studio");
  }}><ArrowLeft size={16}/>{source===1?"返回我的作品":"返回创作首页"}</button>;
  if (work.kind==="transcription") {
    const task = work.tasks[work.tasks.length-1];
    return <>{header}<div className="workspace-body sound-page"><main className="sound-home">
      {back}
      <TranscriptView title={work.title} transcript={work.segments.transcript as Segment & Transcript}
        task={task} assist={()=>act(assist)} busy={busy}
        rename={(speaker,name)=>act(async()=>setWork(await write<Work>("transcription/speaker",{...version,speaker,name})))}
        retry={()=>act(async()=>{
          await write("tasks/control",{task_id:task.task_id,action:"retry"});
          setWork(await request<Work>(endpoint));
        })}/>
      {error && <p role="alert">{error}</p>}
    </main></div></>;
  }
  const adopted = lines.flatMap(row => {
    const choice = work.segments[row.segment]?.candidate_id;
    const url = choice && work.tasks.find(t => t.task_id === choice)?.download_url;
    return url ? [{url,segment:row.segment}] : [];
  });
  const currentTrack = Math.min(track, adopted.length - 1);
  const playingSegment = playing ? adopted[currentTrack]?.segment : undefined;
  const current = work.segments[line?.segment];
  const selectedTask = work.tasks.find(item => item.task_id === initialTask);
  const voice = library.voices.find(v => v.voice_id === line?.voice_id);
  const commonId=lines[0]?.voice_id;
  const common=library.voices.find(v=>v.voice_id===commonId);
  const mixed=lines.some(row=>row.voice_id!==commonId);
  const models = library.models.filter(m => voice?.models[m.id] && voice.models[m.id] !== "register");
  const model = models.find(m => m.id === line?.model_id);
  const fullTakes = work.tasks.filter(t=>t.request.whole_script).reverse();
  const fullText = lines.map(row=>row.text).join("\n");
  const uniform = lines.length>1 && !mixed && lines.every(row=>!row.role && row.model_id===lines[0].model_id &&
    row.rate===lines[0].rate && row.pitch===lines[0].pitch);
  const takes = work.tasks.filter(task => !task.request.whole_script && task.request.segment === line?.segment && task.request.operation !== "save").reverse();
  const generating = takes.some(t => !t.terminal);
  const latest = takes[0];
  const recording = takes.find(t => t.task_id === current?.candidate_id);
  const price = speechPrice(model);
  const scoped = lines.length === 1 || selectedIndex >= 0;
  async function save() {
    if (!draft) return;
    const original = new Map(linesOf(work!).map(item => [item.segment, item]));
    const changed = lines.filter(item => JSON.stringify(item) !== JSON.stringify(original.get(item.segment)));
    if (!changed.length) { clearDraft(); return work; }
    const result = await write<Work>("script", { ...version, lines: changed });
    setWork(result);
    clearDraft();
    return result;
  }
  async function task(body: object, retry = false) {
    const signature = JSON.stringify(body);
    if (attempt.current.signature !== signature) attempt.current = { signature, key: crypto.randomUUID() };
    const result = await write<Take>(retry ? "tasks/control" : "tasks", body, attempt.current.key);
    setWork(old => old && { ...old, tasks: [...old.tasks.filter(t => t.task_id !== result.task_id), result] });
    attempt.current.signature = "";
    setWork(await request<Work>(endpoint));
  }
  function choose(candidate_id?: string) {
    return act(async () => setWork(await write<Work>("segments", { ...version, segment: line.segment,
      text: line.text, candidate_id, undo: !candidate_id })));
  }
  function generate(entire=false) {
    return act(async () => {
      const saved = draft ? await save() : work;
      if (!saved || !model) return;
      await task({ work_id: id, version: saved.version, operation: "generate", replace: !entire, whole_script:entire,
        segment: entire ? lines[0].segment : line.segment, text: entire ? fullText : line.text, capability: "speech_synthesis", model_id: model.id,
        parameters: { voice_id: line.voice_id, rate: line.rate, pitch: line.pitch } });
      setSettings("");
    });
  }
  function recovery(t: Take) {
    if(t.request.dialogue && t.status==="uncertain") return null;
    const label = t.status === "uncertain" ? "核对原任务" : t.status === "save_failed" ? "重试保存" :
      t.status === "failed" ? t.request.dialogue?"重试对白":"重试这段" : "";
    return label && <div className="sound-row" role="alert"><span>{t.error || "生成失败"}</span>
      <button disabled={busy || generating || (t.status==="failed" && !!draft)}
        onClick={() => act(() => task({ task_id: t.task_id, action: "retry" }, true))}>{label}</button></div>;
  }
  function delivery(t: Take) {
    const saved = work!.tasks.findLast(row => row.request.operation === "save" && row.request.candidate_id === t.task_id);
    return <>
      <a href={`${API_URL}${t.download_url}`}><Download size={16}/>下载</a>
      {saved?.status==="completed" ? <small>已保存到资源库</small> : saved && !saved.terminal ? <small>正在保存…</small> :
        saved ? recovery(saved) :
        <button disabled={busy || !!stale} onClick={()=>act(()=>task({...version, operation:"save",
          segment:t.request.segment, candidate_id:t.task_id}))}><FolderPlus size={16}/>保存到资源库</button>}
    </>;
  }
  const plain = lines.length===1 && !line.role;
  const submit = <button className="sound-primary" disabled={busy || !!stale || generating || !price || !line?.text.trim() || Array.from(line.text).length>50000}
    onClick={()=>generate()}><AudioLines size={16}/>{generating ? "生成中…" : lines.length===1 ?
      recording ? "重新生成" : "生成配音" : `生成第 ${selectedIndex+1} 段`}</button>;
  const actions = <>
      <button className="sound-assist" aria-label={`Agent 协助 ${scopeLabel}`} title={draft?"保存文稿后交给 Agent":"Agent 协助"}
        disabled={busy || !!stale} onClick={()=>act(assist)}>
          <MessageCirclePlus size={16}/>Agent 协助 {!plain && <small>{scopeLabel}</small>}</button>
      {draft && <button disabled={busy || !!stale} onClick={() => act(save)}>保存文稿</button>}
    </>;
  const historyButton = takes.some(t=>t.download_url && t!==recording) && <button onClick={()=>setHistoryOpen(true)}>历史录音</button>;
  const dialogue=lines.length>1 && lines.some(row=>row.role);
  if(dialogue && !editing) {
    const last=fullTakes[0];
    function matches(t:Take) {
      const snapshot=t.request.dialogue;
      return snapshot && t.request.text===fullText && snapshot.roles.length===lines.length &&
        lines.every((row,i)=>snapshot.roles[i]===row.role && snapshot.cast[row.role]===row.voice_id);
    }
    const currentRecording=last?.download_url && matches(last);
    const missing=last?.status==="uncertain" && !!last.request.dialogue;
    const blocked=busy||!!pending||!!stale||last?.status==="save_failed"||(last?.status==="uncertain"&&!missing);
    return <>{header}<div className="workspace-body sound-page"><main className="sound-home">
      {back}
      <Dialogue account={account} lines={lines} library={library} actions={actions}
        disabled={blocked} pending={!!pending} hasResult={!!currentRecording} missing={missing}
        edit={work.tasks.some(t=>!t.request.whole_script && t.download_url)?()=>setEditing(true):undefined}
        change={(next,data)=>{setLibrary(data);update(next);}}
        generate={model_id=>act(async()=>{
          const saved=draft?await save():work;
          if(saved)await task({work_id:id,version:saved.version,operation:"generate",whole_script:true,
            segment:lines[0].segment,text:fullText,capability:"speech_synthesis",model_id});
        })}
        result={<>
          {error && <p role="alert">{error}</p>}
          {stale && <p role="alert">作品已有新版本，当前仍保留本地文稿。<button onClick={clearDraft}>放弃本地修改并打开新版</button></p>}
          {last && !last.download_url && recovery(last)}
          {fullTakes.filter(t=>t.download_url).map((t,i,recordings)=><details key={t.task_id} className="sound-version" open={t===last}>
            <summary>第 {recordings.length-i} 次录音 {!matches(t) && "· 旧稿"} {t.credits!=null && `· ${t.credits} 积分`}</summary>
            {t===last ? <WavePlayer urls={[t.download_url!]} index={0} playing={playing}
              onPlaying={setPlaying} single trigger={0} onIndex={()=>{}} onFinish={()=>setPlaying(false)}/>
              : <audio controls preload="none" src={`${API_URL}${t.download_url}?inline=true`}/>}
            <div className="sound-row">{delivery(t)}</div>
          </details>)}
        </>}/>
    </main></div></>;
  }
  return <>
    {header}
    <div className="workspace-body sound-page">
    <main className={plain?"sound-home":"sound-script"}>
    {dialogue ? <div className="sound-row">{back}<button disabled={busy} onClick={()=>{setActive("");setEditing(false);}}>返回对白</button></div> : back}
    {plain ? <>
      <div className="narration-title"><h1>文字配音</h1><div className="sound-wave"/></div>
      <Narration account={account} busy={busy} text={line.text} voice={voice} rate={line.rate} price={price}
        onText={text=>edit({text})} onRate={rate=>edit({rate})} actions={actions} submit={submit}
        onVoice={(v,data)=>{setLibrary(data);edit({...voiceSettings(v,data.models,line.model_id),rate:line.rate});}}
        onSelect={e=>{
          const {selectionStart:start,selectionEnd:end,value}=e.currentTarget;
          if(start===end){setSelection(undefined);setActive("");return;}
          setActive(line.segment);
          setSelection({segment:line.segment,start:Array.from(value.slice(0,start)).length,end:Array.from(value.slice(0,end)).length});
        }}/>
      {latest && recovery(latest)}
    </> : <div className="narration-title">
      <h1>{lines.some(row => row.role) ? "多人对白" : "文字配音"}</h1><div className="sound-wave"/>
    </div>}
    {initialTask && <div className="sound-row">
      {selectedTask ? <>
        <small>{selectedTask.error || (selectedTask.download_url ? "所选任务" : selectedTask.terminal ? "任务已结束" : "正在处理…")}</small>
        {selectedTask.download_url && <audio controls preload="none" src={`${API_URL}${selectedTask.download_url}?inline=true`}/>}
      </> : <small>该任务已不可用</small>}
    </div>}
    {!plain && <div className="sound-row sound-bar"><h2>{work.title}</h2>{actions}
      {!!line&&<button disabled={busy} aria-label="选择作品声音" onClick={()=>setPicking("all")}>
        {common&&!mixed?<i style={voiceArt(common.voice_id)}/>:<AudioLines size={16}/>}<span title={mixed?undefined:common?.name}>{mixed?"多种声音":common?.name||"选择声音"}</span><ChevronDown size={14}/></button>}
      {!!line&&<button aria-label="配音设置" onClick={()=>setWhole(lines[0])}><SlidersHorizontal size={17}/></button>}
    </div>}
    {error && <p role="alert">{error} <button onClick={() => act(async () => setWork(await request<Work>(endpoint)))}>重新读取</button></p>}
    {stale && <p role="alert">作品已有新版本。本地修改仍保留，请复制需要的内容后再
      <button onClick={clearDraft}>放弃本地修改并打开新版</button></p>}
    {picking && <AudioStudio account={account} picker={{ script:picking==="line"?line.text:fullText, current: picking==="line"?line.voice_id:mixed?"":commonId, onClose: () => setPicking(undefined),
      onPick(v, data) {
        setLibrary(data);
        if(picking==="line")edit(voiceSettings(v, data.models, line.model_id));
        else update(lines.map(item=>({...item,...voiceSettings(v,data.models,item.model_id)})));
        setPicking(undefined);
      } }}/>}
    {!plain && lines.map((row, i) => <article key={row.segment} data-current={active === row.segment}>
      <div className="sound-line">
        <button aria-label={`选择第 ${i + 1} 段`} aria-pressed={active === row.segment} onClick={() => {
          setSelection(undefined); setActive(active === row.segment ? "" : row.segment);
        }}>{String(i + 1).padStart(2, "0")}</button>
        <textarea rows={1} disabled={busy} aria-label={`第 ${i + 1} 段文稿`} value={row.text} maxLength={50000}
          onFocus={() => setActive(row.segment)}
          onSelect={e => {
            const input = e.currentTarget;
            if (input.selectionStart === input.selectionEnd) { setSelection(undefined); return; }
            const offset = (n: number) => Array.from(input.value.slice(0, n)).length;
            setSelection({ segment: row.segment, start: offset(input.selectionStart), end: offset(input.selectionEnd) });
          }}
          onChange={e => update(lines.map(item => item === row ? { ...row, text: e.target.value } : item))}/>
        <div className="sound-tools">
        <button aria-label={row.role||`第 ${i+1} 段设置`} title="段落设置" aria-expanded={active === row.segment && settings === row.segment} onClick={() => {
          setSettings(active === row.segment && settings === row.segment ? "" : row.segment);
          setActive(row.segment);
        }}><SlidersHorizontal size={15}/>{row.role || (mixed&&library.voices.find(v => v.voice_id === row.voice_id)?.name)}</button>
        {adopted.some(t=>t.segment===row.segment)?<button data-playing={playingSegment===row.segment}
          aria-label={`${playingSegment===row.segment?"暂停":"试听"}第 ${i+1} 段`} onClick={()=>{
          if (playingSegment !== row.segment) setSingle(true);
          setTrack(adopted.findIndex(t=>t.segment===row.segment));setTrigger(n=>n+1);
        }}>{playingSegment===row.segment?<Pause size={14} fill="currentColor"/>:<Play size={14} fill="currentColor"/>}</button>:<button aria-label={`第 ${i+1} 段配音`} onClick={()=>{
          setActive(row.segment);setSettings(row.segment);
        }}><AudioLines size={15}/>{work.tasks.some(t=>t.request.segment===row.segment&&!t.terminal)?"生成中":"配音"}</button>}
        </div>
      </div>
    </article>)}
    {line && (whole || active===line.segment && settings===line.segment) && <Dialog title={whole?"作品配音":`第 ${selectedIndex+1} 段 · 配音设置`}
      restoreTrigger initialFocusSelector={whole ? ".sound-fields button" : ".sound-fields input"}
      busy={busy} onClose={()=>{setSettings("");setWhole(undefined)}}>
      <fieldset disabled={busy} className="sound-settings" data-picking={!!picking}>
        <div className="sound-fields" data-whole={!!whole}>
          {!whole&&<label>角色<input placeholder="可选" value={line.role} maxLength={80} onChange={e => edit({ role: e.target.value })}/></label>}
          <div>声音库<button aria-haspopup="dialog" onClick={e => {voiceTrigger.current = e.currentTarget; setPicking("line");}}>
            <AudioLines size={16}/>{voice?.name ?? "选择声音"}</button></div>
          <div>模型{models.length ? <ChoiceMenu label="模型" width={300} triggerClass="au-model" placeholder="选择模型"
            value={model?.id ?? ""} options={models.map(m => ({ label: m.name, value: m.id }))}
            onChange={id => edit({ model_id: id, pitch: models.find(m => m.id === id)?.instant ? 1 : line.pitch })}/>
            : <button disabled>{voice ? "暂无兼容模型" : "请先选择声音"}</button>}</div>
        </div>
        <div className="sound-row sound-tuning">
          {(["rate", "pitch"] as const).map(k => k === "pitch" && model?.instant ? null :
            <label key={k}>{k === "rate" ? "语速" : "音调"}
              <input type="range" min=".5" max="2" step=".1" value={line[k]} onChange={e => edit({ [k]: Number(e.target.value) })}/>
              {line[k].toFixed(1)}</label>)}
          {!whole && voice && <button onClick={() => update(lines.map(item => item.role !== line.role ? item : { ...item,
            voice_id: line.voice_id, model_id: line.model_id, rate: line.rate, pitch: line.pitch }))}>
            {line.role ? "应用到同角色" : "应用到所有无角色段落"}</button>}
        </div>
        <div className="sound-row">
          <small>{price
            ?? (voice && !models.length ? "请到声音库适配此声音" : "选择声音后可生成这一段")}</small>
          {whole?<button className="sound-primary" disabled={!model || !!stale} onClick={()=>{
            const {voice_id, model_id, rate, pitch}=whole;
            update(lines.map(row=>({...row,voice_id,model_id,rate,pitch})));
            setWhole(undefined);
          }}>应用到全部段落</button>:submit}
        </div>
        {error && <p role="alert">{error}</p>}
        {!whole && latest && recovery(latest)}
      </fieldset></Dialog>}
    {line && historyOpen && <Dialog title="历史录音" restoreTrigger busy={busy} onClose={()=>setHistoryOpen(false)}>
      <div className="sound-settings">
        {takes.map((t,i) => t.download_url ? <div className="sound-version" key={t.task_id}>
          <div className="sound-row">
            <strong>第 {takes.length-i} 次 · {library.voices.find(v=>v.voice_id===t.request.parameters?.voice_id)?.name || "录音"}</strong>
            {t.request.text !== line.text && <small>旧稿</small>}
            {t.credits != null && <small>{t.credits} 积分</small>}
            {t===recording ? <small>已采用</small> :
              <button disabled={busy || !!draft} onClick={() => choose(t.task_id)}>采用</button>}
          </div>
          <audio controls preload="metadata" src={`${API_URL}${t.download_url}?inline=true`}/>
          <div className="sound-row">{delivery(t)}</div>
        </div> : <div key={t.task_id}>{recovery(t)}</div>)}
        {current && "previous_choice" in current && <button disabled={busy || !!draft} onClick={() => choose()}><Undo2 size={15}/>撤销采用</button>}
        {error && <p role="alert">{error}</p>}
      </div>
    </Dialog>}
    {uniform && <div className="sound-row sound-submit">
      <small>{Array.from(fullText).length>50000?"全文超过 50000 字，请分段配音。":price || "请选择朗读声音"}</small>
      <button className="sound-primary" disabled={busy || !!pending || !!stale || !price || !fullText.trim() || Array.from(fullText).length>50000}
        onClick={()=>generate(true)}><AudioLines size={16}/>{fullTakes.some(t=>!t.terminal)?"正在生成整篇…":"生成整篇"}</button>
    </div>}
    {!!fullTakes.length && <div className="sound-version">
      {fullTakes.map((t,i)=> t.download_url ? <details key={t.task_id} open={i===0}>
        <summary>整篇录音 · 第 {fullTakes.length-i} 次 {t.request.text!==fullText && "· 旧稿"}</summary>
        <audio controls preload="none" src={`${API_URL}${t.download_url}?inline=true`}/>
        <div className="sound-row">{delivery(t)}</div>
      </details> : <div key={t.task_id}>{recovery(t)}</div>)}
    </div>}
    {!plain && line && scoped && <>
      {latest && recovery(latest)}
      <div className="sound-row sound-submit">
        <small role="status">{generating ? "正在处理配音…" : price || (voice ? "当前声音不可用，请重新选择" : "请选择朗读声音")}</small>
        {historyButton}
        {submit}
      </div>
    </>}
    {!plain && <button disabled={busy} onClick={() => {
      const next = { ...splitScript("新段落", false)[0], text: "" };
      update([...lines, {...next,...(!mixed&&common?{...voiceSettings(common,library.models,lines[0].model_id),rate:lines[0].rate,pitch:lines[0].pitch}:{})}]); setActive(next.segment);
    }}><Plus size={16}/>添加段落</button>}
    {!!adopted.length && <><WavePlayer urls={adopted.map(t=>t.url)} index={currentTrack} playing={playing} onPlaying={setPlaying}
      single={single} trigger={trigger} onIndex={setTrack} onFinish={()=>{setSingle(false);setTrack(0)}}/>
      {!plain && <small>分段试听 · {adopted.length} 段录音</small>}</>}
    {scoped && recording?.download_url && <div className="sound-row sound-delivery">
      <small>{lines.length>1 && `第 ${selectedIndex+1} 段 · `}{recording.request.text !== line.text ? "旧稿录音" : "当前录音"}
        {recording.credits != null && ` · ${recording.credits} 积分`}</small>
      {delivery(recording)}
      {plain && historyButton}
    </div>}
    {plain && !recording && historyButton}
  </main></div></>;
}
