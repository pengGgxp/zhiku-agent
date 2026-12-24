import Link from "next/link";
import { useEffect, useState } from "react";
import { Star } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { downloadFile, request } from "../../lib/http/api";
import { GeneratedImagePreview } from "./generated-image-preview";
import type { ImageTaskResult } from "./image-task-result";
import { message, type BoardTask, type Settings } from "./use-studio-task";

type FileItem = ImageTaskResult["files"][number];
export const qualities: Record<string, string> = { low: "草稿", medium: "标准", standard: "标准", high: "高质量",
  xhigh: "超高质量", max: "最高质量", auto: "自动", native: "原生分辨率" };
type Props = {
  edit: (file: FileItem) => void;
  account: string; tasks: BoardTask[]; update: (result: ImageTaskResult) => void;
  filter: string; setFilter: (filter: string) => void; disabled: boolean; canEdit: boolean;
  reuse: (settings: Settings) => void; onReference: (file: FileItem) => void;
};

export function StudioBoard({ account, tasks, update, filter, setFilter, disabled, canEdit, edit, reuse, onReference }: Props) {
  const storage = `studio-stars:${account}`;
  const [stars, setStars] = useState<string[]>([]);
  const [compare, setCompare] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string[]>([]);
  useEffect(() => { setStars(JSON.parse(sessionStorage.getItem(storage) || "[]")); }, [storage]);
  function toggle(id: string) {
    const next = stars.includes(id) ? stars.filter(key => key !== id) : [...stars, id];
    sessionStorage.setItem(storage, JSON.stringify(next));
    setStars(next);
  }
  async function act(task: BoardTask) {
    const id = task.task_id;
    setBusy(old => [...old, id]);
    setError("");
    try {
      update(await request<ImageTaskResult>(`/image-tasks/${id}/${task.status === "save_failed" ? "retry-save" : "cancel"}`, { method: "POST" }));
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(old => old.filter(key => key !== id)); }
  }
  const active = tasks.filter(t => !t.terminal);
  const batches = new Map<string, number>();
  tasks.forEach((task, i) => batches.set(task.batch, tasks.length - i));
  const cards = tasks.flatMap(task => {
    const number = batches.get(task.batch)!;
    batches.set(task.batch, number + 1);
    const length = Math.max(task.settings.count, task.files.length);
    return Array.from({ length }, (_, j) => ({
      file: task.files[j], task, number: `${number}${length > 1 ? `-${j + 1}` : ""}`,
    }));
  });
  const chosen = cards.filter(c => c.file && stars.includes(c.file.id));
  const visible = filter === "已选" ? chosen : filter === "进行中" ? cards.filter(c => !c.task.terminal) : cards;
  function card({ task, file, number }: (typeof cards)[number], large = false) {
    const picked = !!file && stars.includes(file.id);
    const { prompt, size, quality } = task.settings;
    return <article key={file?.id ?? number} className="studio-card" data-picked={picked}>
      {file ? <div className="studio-art">
        <GeneratedImagePreview id={file.id} name={file.path.split("/").at(-1) || "图片"} />
        {!large && <button className="studio-star" aria-label={`候选 ${number}`} aria-pressed={picked}
          onClick={() => toggle(file.id)}><Star size={18} fill={picked ? "currentColor" : "none"} /></button>}
      </div> : <div className="studio-wait">
        <span role="status">{task.cancel_requested && !task.terminal ? "正在停止" : task.status === "queued" ? "排队中" : task.summary}</span>
        {(!task.terminal && !task.cancel_requested || task.status === "save_failed") &&
          <button disabled={busy.includes(task.task_id)} onClick={() => void act(task)}>{task.status === "save_failed" ? "重试保存" : "停止"}</button>}
      </div>}
      <div className="studio-meta"><b>#{number}</b> <span title={task.model_name}>{task.model_name}</span>
        <span>{size} · {qualities[quality] ?? quality}</span></div>
      <div className="studio-caption" title={prompt}>{prompt}</div>
      <div className="studio-actions">
        <button disabled={disabled} onClick={() => { setCompare(false); reuse(task.settings); }}>复用设置</button>
        {file && <>
          <button disabled={disabled} onClick={() => { setCompare(false); edit(file); }}>编辑图片</button>
          {canEdit && <button disabled={disabled} onClick={() => { setCompare(false); onReference(file); }}>用作参考图</button>}
          <button onClick={async () => {
            setError("");
            try { await downloadFile(`/resources/${file.id}/download`, file.path.split("/").at(-1) || "图片"); }
            catch (cause) { setError(message(cause)); }
          }}>下载原图</button>
        </>}
      </div>
    </article>;
  }
  return <section aria-label="图片结果" className="studio-result">
    <div className="studio-switches">
      {["全部", "进行中", "已选"].map((label, i) => <button key={label} aria-pressed={filter === label}
        onClick={() => setFilter(label)}>{label} {[tasks.length, active.length, chosen.length][i]}</button>)}
      <Link href="/resources">我的资源</Link>
      <button id="studio-compare" disabled={chosen.length < 2} onClick={() => setCompare(true)}>并排比较 ({chosen.length})</button>
    </div>
    {error && !compare && <p role="alert">{error}</p>}
    <div className="studio-grid">{visible.map(item => card(item))}</div>
    {!visible.length && !!tasks.length && <p>{filter === "已选" ? "点击图片上的星标加入候选" : "暂无进行中的任务"}</p>}
    {compare && <Dialog title="并排比较" fullScreen restoreFocusSelector="#studio-compare" onClose={() => setCompare(false)}>
      {error && <p role="alert">{error}</p>}
      <div className="studio-comparison">{chosen.map(item => card(item, true))}</div>
    </Dialog>}
  </section>;
}
