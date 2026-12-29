"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useWorkspaceWork } from "../workspace/work-surface";
import { ArrowLeft, AudioLines, Plus, Undo2, MessageCirclePlus } from "lucide-react";
import { stageWork } from "../workspace/work-reference";
import { useRouter } from "next/navigation";
import { API_URL, request } from "../../lib/http/api";
import { audioMeters } from "../models/unified-types";
import { AudioStudio, type Library, voiceSettings } from "./audio-studio";
import { ChoiceMenu } from "../../components/ui/choice-menu";
import { splitScript, type Line } from "./script";
import { SoundArt } from "./audio-home";
import "./creation.css";

type Segment = Partial<Line> & { position?: number; candidate_id?: string; previous_choice?: string | null; version: number };
type Take = { task_id: string; request: { segment: string; operation: string; text: string };
  terminal: boolean; error?: string; status: string; download_url?: string; credits?: string };
type Work = { work_id: string; title: string; version: number; segments: Record<string, Segment>; tasks: Take[] };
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

export function ScriptEditor({ account, id, initialSegment = "", initialTask }: {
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
  const [picking, setPicking] = useState(false);
  const [track, setTrack] = useState(0);
  const player = useRef<HTMLAudioElement>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const key = `script:${account}:${id}`;
  const endpoint = `/audio/works/${encodeURIComponent(id)}`;
  const attempt = useRef({ signature: "", key: "" });
  const lines = draft?.lines ?? (work ? linesOf(work) : []);
  const line = lines.find(row => row.segment === active) ?? lines[0];
  const pending = work?.tasks.some(task => !task.terminal);
  const stale = draft && draft.version !== work?.version;
  useLayoutEffect(() => {
    if (work) publishTitle?.("audio", id, work.title);
  }, [publishTitle, work, id]);
  useEffect(() => { setActive(initialSegment); }, [initialSegment]);
  useLayoutEffect(() => { setSelection(undefined); }, [active, work?.version, draft]);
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
    const timer = setTimeout(() => {
      request<Work>(endpoint, { signal: controller.signal }).then(setWork)
        .catch(e => !controller.signal.aborted && setError(e.message));
    }, 2500);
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
    update(lines.map(row => row.segment === line.segment ? { ...row, ...patch } : row));
  }
  function clearDraft() {
    setDraft(undefined);
    localStorage.removeItem(key);
  }
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  if (!work) return <div className="sound-page"><p role="status">{error || "正在打开文稿…"}</p>
    {error && <a href="/audio-studio"><ArrowLeft size={16}/>我的作品</a>}</div>;
  const selectedIndex = lines.findIndex(row => row.segment === active);
  const range = selection?.segment === active ? selection : undefined;
  const scopeLabel = selectedIndex < 0 ? "整篇" : `第 ${selectedIndex + 1} 段${range ? "选文" : ""}`;
  function assist() {
    if (!work || draft) return;
    const mention = { label: `${work.title} · ${scopeLabel}`, reference: {
      kind: "audio" as const, work_id: id, version: work.version,
      ...(selectedIndex >= 0 ? { segment: active, ...range } : {}),
    } };
    if (surface) surface.mention(mention);
    else {
      try { router.push(stageWork(account, mention)); }
      catch { setError("无法暂存引用，请检查浏览器存储后重试。"); }
    }
  }
  const version = { work_id: id, version: work.version };
  const adopted = lines.flatMap(row => {
    const choice = work.segments[row.segment]?.candidate_id;
    const url = choice && work.tasks.find(t => t.task_id === choice)?.download_url;
    return url ? [url] : [];
  });
  const current = work.segments[line?.segment];
  const selectedTask = work.tasks.find(item => item.task_id === initialTask);
  const voice = library.voices.find(v => v.voice_id === line?.voice_id);
  const models = library.models.filter(m => voice?.models[m.id] && voice.models[m.id] !== "register");
  const model = models.find(m => m.id === line?.model_id);
  const takes = work.tasks.filter(task => task.request.segment === line?.segment);
  const generating = takes.some(t => !t.terminal);
  async function save() {
    if (!draft) return;
    const original = new Map(linesOf(work!).map(item => [item.segment, item]));
    const changed = lines.filter(item => JSON.stringify(item) !== JSON.stringify(original.get(item.segment)));
    if (!changed.length) { clearDraft(); return; }
    const result = await write<Work>("script", { ...version, lines: changed });
    setWork(result);
    clearDraft();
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
  return <div className="workspace-body sound-page"><main className="sound-script">
    <div className="sound-row sound-actions"><a href="/audio-studio"><ArrowLeft size={16}/>我的作品</a>
      <small>{draft ? "本地草稿" : "已保存"}</small>
      {draft ? <button className="sound-primary" disabled={busy || !!stale} onClick={() => act(save)}>保存文稿</button>
        : <button className="sound-assist" disabled={busy} onClick={assist}>
          <MessageCirclePlus size={16}/>Agent 协助 <small>{scopeLabel}</small></button>}
    </div>
    <div className="sound-heading">
      <div className="sound-cover"><SoundArt seed={2}/></div>
      <div><small>{lines.some(row => row.role) ? "角色配音" : "文字配音"} · {lines.length} 段</small><h1>{work.title}</h1></div>
    </div>
    {initialTask && <div className="sound-row">
      {selectedTask ? <>
        <small>{selectedTask.error || (selectedTask.download_url ? "所选任务" : selectedTask.terminal ? "任务已结束" : "正在处理…")}</small>
        {selectedTask.download_url && <audio controls preload="none" src={`${API_URL}${selectedTask.download_url}?inline=true`}/>}
      </> : <small>该任务已不可用</small>}
    </div>}
    {!!adopted.length && <div className="sound-row">
      <small>已采用 · {Math.min(track + 1, adopted.length)} / {adopted.length}</small>
      <audio ref={player} controls preload="metadata" src={`${API_URL}${adopted[Math.min(track, adopted.length - 1)]}?inline=true`}
        onEnded={() => {
          if (track + 1 >= adopted.length) { setTrack(0); return; }
          setTrack(track + 1);
          requestAnimationFrame(() => void player.current?.play().catch(() => setError("请点击播放继续试听。")));
        }}/>
    </div>}
    <h2>文稿</h2>
    {error && <p role="alert">{error} <button onClick={() => act(async () => setWork(await request<Work>(endpoint)))}>重新读取</button></p>}
    {stale && <p role="alert">作品已有新版本。本地修改仍保留，请复制需要的内容后再
      <button onClick={clearDraft}>放弃本地修改并打开新版</button></p>}
    {picking && <AudioStudio account={account} picker={{ current: line.voice_id, onClose: () => setPicking(false),
      onPick(v, data) {
        setLibrary(data);
        edit(voiceSettings(v, data.models, line.model_id));
        setPicking(false);
      } }}/>}
    {lines.map((row, i) => <article key={row.segment} data-current={active === row.segment}>
      <div className="sound-line">
        <button aria-label={`选择第 ${i + 1} 段`} aria-pressed={active === row.segment} onClick={() => {
          setSelection(undefined); setActive(active === row.segment ? "" : row.segment);
        }}>{String(i + 1).padStart(2, "0")}</button>
        <textarea rows={1} disabled={busy} aria-label={`第 ${i + 1} 段文稿`} value={row.text} maxLength={50000}
          onFocus={() => setActive(row.segment)}
          onSelect={e => {
            if (draft) return;
            const input = e.currentTarget;
            if (input.selectionStart === input.selectionEnd) { setSelection(undefined); return; }
            const offset = (n: number) => Array.from(input.value.slice(0, n)).length;
            setSelection({ segment: row.segment, start: offset(input.selectionStart), end: offset(input.selectionEnd) });
          }}
          onChange={e => update(lines.map(item => item === row ? { ...row, text: e.target.value } : item))}/>
        <button aria-expanded={active === row.segment && settings === row.segment} onClick={() => {
          setSettings(active === row.segment && settings === row.segment ? "" : row.segment);
          setActive(row.segment);
        }}><AudioLines size={15}/>{row.role || library.voices.find(v => v.voice_id === row.voice_id)?.name || "选声音"}</button>
      </div>
      {active === row.segment && settings === row.segment && <fieldset disabled={busy} className="sound-settings">
        <div className="sound-fields">
          <label>角色<input placeholder="可选" value={line.role} maxLength={80} onChange={e => edit({ role: e.target.value })}/></label>
          <div>声音库<button aria-haspopup="dialog" onClick={() => setPicking(true)}>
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
          {voice && <button onClick={() => update(lines.map(item => item.role !== line.role ? item : { ...item,
            voice_id: line.voice_id, model_id: line.model_id, rate: line.rate, pitch: line.pitch }))}>
            {line.role ? "应用到同角色" : "应用到所有无角色段落"}</button>}
        </div>
        <div className="sound-row">
          <small>{model?.prices.speech_synthesis?.specs.map(s => `${audioMeters[s.key]} ${s.credits_per_unit} 积分 / ${s.unit_size}`).join(" · ")
            ?? (voice && !models.length ? "请到声音库适配此声音" : "选择声音后可生成这一段")}</small>
          <button className="sound-primary" disabled={!!draft || generating || !model || !line.text.trim()}
            onClick={() => act(() => task({ ...version, operation: "generate", segment: line.segment, text: line.text,
              capability: "speech_synthesis", model_id: model?.id, parameters: { voice_id: line.voice_id, rate: line.rate, pitch: line.pitch } }))}>
            <AudioLines size={16}/>{generating ? "生成中…" : draft ? "请先保存文稿" : "生成这段"}</button>
        </div>
        {takes.map(t => t.download_url ? <div className="sound-row" key={t.task_id}>
          <audio controls preload="none" src={`${API_URL}${t.download_url}?inline=true`}/>
          {t.request.text !== line.text && <small>旧稿</small>}
          {t.credits != null && <small>{t.credits} 积分</small>}
          {t.task_id === current?.candidate_id ? <strong>已采用</strong> :
            <button disabled={!!draft} onClick={() => choose(t.task_id)}>采用</button>}
        </div> : t.status === "failed" ? <div key={t.task_id} className="sound-row">
          <span>{t.error || "生成失败"}</span><button disabled={!!draft || generating}
            onClick={() => act(() => task({ task_id: t.task_id, action: "retry" }, true))}>重试这段</button>
        </div> : t.terminal && t.error && <p role="alert" key={t.task_id}>{t.error}</p>)}
        {current && "previous_choice" in current && <button disabled={!!draft} onClick={() => choose()}><Undo2 size={15}/>撤销采用</button>}
      </fieldset>}
    </article>)}
    <button disabled={busy} onClick={() => {
      const next = { ...splitScript("新段落", false)[0], text: "" };
      update([...lines, next]); setActive(next.segment);
    }}><Plus size={16}/>添加段落</button>
  </main></div>;
}
