import { useEffect, useState } from "react";
import { Trash2, Download, Star } from "lucide-react";
import { API_URL, request } from "../../lib/http/api";
import { GeneratedImagePreview } from "../images/generated-image-preview";
import { mediaEndpoint } from "../resources/file-preview-access";
import type { WorkTarget } from "./work-reference";

type File = { id: string; revision?: string; path: string };
export type Focus = { account: string; kind: string; selected: string; select: (id: string) => void; target?: WorkTarget; refresh: () => Promise<void> };

export function CandidateStrip({ files, focus, video }: { files: File[]; focus: Focus; video?: boolean }) {
  const current = files.find(file => file.id === focus.selected) ?? files[0];
  const [status, setStatus] = useState("");
  const storage = `video-stars:${focus.account}`;
  const [stars, setStars] = useState<string[]>([]);
  useEffect(() => { if (video) setStars(JSON.parse(localStorage.getItem(storage) ?? "[]")); }, [storage, video]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { focus.select(current?.id ?? ""); setStatus(""); }, [current?.id]);
  if (!current) return null;
  async function act(remove: boolean) {
    if (!focus.target || busy) return;
    if (remove && !confirm("移除此候选？已导出的文件将保留。")) return;
    setBusy(true); setStatus("");
    try {
      const endpoint = mediaEndpoint(current.id, current.revision);
      if (remove) {
        const { work_id, version } = focus.target;
        await request(`/workbench/${focus.kind}/works/${work_id}/candidates/${current.id}?version=${version}`, { method: "DELETE" });
        await focus.refresh();
      } else {
        const file = await request<{path: string}>(`${endpoint}/export`, { method: "POST" });
        setStatus(`已导出到 ${file.path}`);
      }
    } catch (error) { setStatus((error as Error).message); }
    finally { setBusy(false); }
  }
  return <div className="media-strip">
    <span>候选 {files.indexOf(current) + 1} / {files.length}</span>
    <div>{files.map((file, i) => <div key={file.id} className="media-cover">
      <div inert>{video ? <video muted playsInline preload="metadata" src={`${API_URL}${mediaEndpoint(file.id, file.revision)}/download?preview=true`}/> :
        <GeneratedImagePreview {...file} name={file.path}/>}</div>
      <button aria-label={`查看候选 ${i + 1}`} aria-pressed={current.id === file.id} disabled={busy} onClick={() => focus.select(file.id)}/>
    </div>)}</div>
    {video && <button aria-label="收藏视频" aria-pressed={stars.includes(current.id)} onClick={() => {
      const next = stars.includes(current.id) ? stars.filter(id => id !== current.id) : [...stars, current.id];
      localStorage.setItem(storage, JSON.stringify(next)); setStars(next);
    }}><Star size={16} fill={stars.includes(current.id) ? "currentColor" : "none"}/></button>}
    {current.revision?.startsWith("wb:") && <><button disabled={busy} aria-label="移除候选" onClick={() => act(true)}><Trash2 size={15}/></button>
      <button disabled={busy} onClick={() => act(false)}><Download size={15}/>导出</button></>}
    {status && <small role="status">{status}</small>}
  </div>;
}
