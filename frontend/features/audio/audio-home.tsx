"use client";

import { memo, useEffect, useState } from "react";
import { ArrowRight, AudioLines, BookOpen, FileUp, Users, Mic2 } from "lucide-react";
import { request } from "../../lib/http/api";
import { splitScript } from "./script";
import { AudioStudio, voiceSettings } from "./audio-studio";
import "./creation.css";

// 装饰曲线与录音的实际波形分开。
export const SoundArt = memo(function SoundArt({ seed = 0 }: { seed?: number }) {
  return <svg aria-hidden="true" viewBox="0 0 680 140" preserveAspectRatio="none">
    {Array.from({ length: seed ? 16 : 52 }, (_, i) => {
      const phase = i / (seed ? 16 : 52);
      const points = Array.from({ length: 221 }, (_, n) => {
        const x = n / 220;
        const y = Math.sin(Math.PI * x) ** 2 * (37 * Math.sin(x * 17 + phase * 5 + seed)
          + 15 * Math.sin(x * 47 - phase * 6) + 9 * Math.cos(x * 103 + phase * 3));
        return `${(680 * x).toFixed(1)},${(70 + y).toFixed(1)}`;
      });
      return <polyline key={i} points={points.join(" ")} fill="none" stroke="currentColor"
        strokeWidth=".85" opacity={0.3 + phase * 0.6}/>;
    })}
  </svg>;
});

const modes = [
  { title: "文字配音", Icon: AudioLines, hint: "写下一句想听到的话…" },
  { title: "长文朗读", Icon: BookOpen, hint: "粘贴文章或导入文稿，每段单独配音…" },
  { title: "多人对白", Icon: Users, hint: "小满：今天去哪儿？\n小雨：沿着河，一直走到海边。" },
];
type Summary = { work_id: string; title: string; updated_at: string };
const hero = <SoundArt/>;

export function AudioHome({ account, openLibrary }: { account: string; openLibrary: boolean }) {
  const [libraryOpen, setLibraryOpen] = useState(openLibrary);
  const [voice, setVoice] = useState<{ name: string; settings: ReturnType<typeof voiceSettings> }>();
  function closeLibrary() {
    setLibraryOpen(false);
    if (openLibrary) history.replaceState(history.state, "", "/audio-studio");
  }
  const [mode, setMode] = useState(0);
  const [drafts, setDrafts] = useState<string[]>([]);
  const [items, setItems] = useState<Summary[]>([]);
  const [offset, setOffset] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const key = `audio-home:${account}`;
  async function load(start: number) {
    try {
      const page = await request<{items: Summary[]; next_offset: number | null}>(`/audio/works?offset=${start}`);
      setItems(old => start ? [...old, ...page.items] : page.items);
      setOffset(page.next_offset);
    } catch (e) { setError((e as Error).message); }
  }
  useEffect(() => {
    void load(0);
    try {
      const saved = JSON.parse(localStorage.getItem(key) || "{}");
      setDrafts(saved.drafts ?? []);
      setMode(saved.mode ?? 0);
    } catch { /* 本地草稿不可用时仍可创作。 */ }
  }, [key]);
  function update(value: string, index = mode) {
    const next = [...drafts];
    next[index] = value;
    setDrafts(next);
    setMode(index);
    try { localStorage.setItem(key, JSON.stringify({ drafts: next, mode: index })); }
    catch { setError("浏览器未能保存草稿，请先复制文稿。"); }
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
      location.assign(`/audio-studio?work=${work.work_id}`);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  }
  return <div className="workspace-body sound-page"><main className="sound-home">
    <nav><button disabled={busy} onClick={() => setLibraryOpen(true)}><Mic2 size={16}/>声音库</button></nav>
    {libraryOpen && <AudioStudio account={account} picker={{ current: voice?.settings.voice_id ?? "",
      onClose: closeLibrary, onPick(v, library) {
        setVoice(v && { name: v.name, settings: voiceSettings(v, library.models) });
        closeLibrary();
      } }}/>}
    <div className="sound-hero"><div><h1>声音创作</h1><p>从一句话、一篇文章或一段对话开始</p></div>{hero}</div>
    <div className="sound-paper">
      <div className="sound-row">{modes.map(({ title, Icon }, i) =>
        <button key={title} disabled={busy} aria-pressed={i === mode} onClick={() => update(drafts[i] ?? "", i)}>
          <Icon size={16}/>{title}</button>)}</div>
      <textarea aria-label={modes[mode].title} disabled={busy} value={drafts[mode] ?? ""}
        onChange={e => update(e.target.value)} placeholder={modes[mode].hint}/>
      <div className="sound-row">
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
        {voice && <button disabled={busy} onClick={() => setLibraryOpen(true)}><AudioLines size={16}/>{voice.name}</button>}
        <button className="sound-primary" disabled={busy || !drafts[mode]?.trim()} onClick={create}>
          进入文稿<ArrowRight size={17}/></button>
      </div>
    </div>
    {error && <p role="alert">{error}</p>}
    {!!items.length && <><h2>继续创作</h2><div className="sound-shelf">
      {items.map((item, i) => <a key={item.work_id} href={`/audio-studio?work=${item.work_id}`}>
        <div><SoundArt seed={i + 2}/></div><strong>{item.title}</strong>
        <small>{new Date(item.updated_at).toLocaleDateString()}</small></a>)}
    </div></>}
    {offset != null && <button onClick={() => load(offset)}>更多作品</button>}
  </main></div>;
}
