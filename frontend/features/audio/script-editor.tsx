"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, AudioLines, Plus, Undo2 } from "lucide-react";
import { API_URL, request } from "../../lib/http/api";
import { audioMeters } from "../models/unified-types";
import type { Library } from "./audio-studio";
import { splitScript, type Line } from "./script";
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

export function ScriptEditor({ account, id }: { account: string; id: string }) {
  const [work, setWork] = useState<Work>();
  const [library, setLibrary] = useState<Library>({ models: [], voices: [] });
  const [draft, setDraft] = useState<Draft>();
  const [active, setActive] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const key = `script:${account}:${id}`;
  const endpoint = `/audio/works/${encodeURIComponent(id)}`;
  const attempt = useRef({ signature: "", key: "" });
  const lines = draft?.lines ?? (work ? linesOf(work) : []);
  const line = lines.find(row => row.segment === active) ?? lines[0];
  const pending = work?.tasks.some(task => !task.terminal);
  const stale = draft && draft.version !== work?.version;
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
  if (!work) return <p role="status">{error || "正在打开文稿…"}</p>;
  const version = { work_id: id, version: work.version };
  const current = work.segments[line?.segment];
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
    <div className="sound-row"><a href="/audio-studio"><ArrowLeft size={16}/>我的作品</a>
      <small>{draft ? "本地草稿" : "已保存"}</small>
      <button className="sound-primary" disabled={busy || !draft || !!stale} onClick={() => act(save)}>保存文稿</button>
    </div>
    <h1>{work.title}</h1>
    {error && <p role="alert">{error} <button onClick={() => act(async () => setWork(await request<Work>(endpoint)))}>重新读取</button></p>}
    {stale && <p role="alert">作品已有新版本。本地修改仍保留，请复制需要的内容后再
      <button onClick={clearDraft}>放弃本地修改并打开新版</button></p>}
    {lines.map((row, i) => <article key={row.segment} data-current={row === line}>
      <div className="sound-line">
        <button aria-label={`选择第 ${i + 1} 段`} onClick={() => setActive(row.segment)}>{String(i + 1).padStart(2, "0")}</button>
        <textarea rows={1} disabled={busy} aria-label={`第 ${i + 1} 段文稿`} value={row.text} maxLength={50000}
          onFocus={() => setActive(row.segment)} onChange={e => update(lines.map(item => item === row ? { ...row, text: e.target.value } : item))}/>
        <button onClick={() => setActive(row.segment)}>{row.role || library.voices.find(v => v.voice_id === row.voice_id)?.name || "选声音"}</button>
      </div>
      {row === line && <fieldset disabled={busy} className="sound-settings">
        <div className="sound-row">
          <input aria-label="角色" placeholder="角色（可选）" value={line.role} maxLength={80} onChange={e => edit({ role: e.target.value })}/>
          <select aria-label="声音" value={line.voice_id} onChange={e => {
            const v = library.voices.find(item => item.voice_id === e.target.value);
            const m = library.models.find(item => v?.models[item.id] && v.models[item.id] !== "register");
            edit({ voice_id: e.target.value, model_id: m?.id ?? null, rate: v?.rate ?? 1, pitch: m?.instant ? 1 : v?.pitch ?? 1 });
          }}><option value="">选择声音</option>{library.voices.map(v => <option key={v.voice_id} value={v.voice_id}>{v.name}</option>)}</select>
          <select aria-label="模型" value={model?.id ?? ""} onChange={e => edit({ model_id: e.target.value,
            pitch: models.find(m => m.id === e.target.value)?.instant ? 1 : line.pitch })}>
            <option value="" disabled>选择模型</option>{models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
          <a href="/audio-studio?voices=1">声音库</a>
        </div>
        <div className="sound-row">
          {(["rate", "pitch"] as const).map(k => k === "pitch" && model?.instant ? null :
            <label key={k}>{k === "rate" ? "语速" : "音调"} {line[k].toFixed(1)}
              <input type="range" min=".5" max="2" step=".1" value={line[k]} onChange={e => edit({ [k]: Number(e.target.value) })}/></label>)}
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
