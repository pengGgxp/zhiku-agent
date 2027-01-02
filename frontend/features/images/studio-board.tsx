import { mediaEndpoint } from "../resources/file-preview-access";
import { CandidateStrip, type Focus } from "../workspace/candidate-strip";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Film, Star, Download, Pencil, ImagePlus, Columns2, LoaderCircle } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { downloadFile, request } from "../../lib/http/api";
import { GeneratedImagePreview } from "./generated-image-preview";
import type { ImageTaskResult } from "./image-task-result";
import { message, type BoardTask, type Settings } from "./use-studio-task";

type FileItem = ImageTaskResult["files"][number];
export const qualities: Record<string, string> = { low: "草稿", medium: "标准", standard: "标准", high: "高质量",
  xhigh: "超高质量", max: "最高质量", auto: "自动", native: "原生分辨率" };
type Props = {
  focus: Focus;
  loadMore?: () => void; loadingMore: boolean;
  edit: (file: FileItem) => void;
  account: string; tasks: BoardTask[]; update: (result: ImageTaskResult) => void;
  filter: string; setFilter: (filter: string) => void; disabled: boolean; canEdit: boolean;
  reuse: (settings: Settings) => void; onReference: (file: FileItem) => void;
};

export function StudioBoard({ focus, account, tasks, update, filter, setFilter, disabled, canEdit, edit, reuse, onReference, loadMore, loadingMore }: Props) {
  const router = useRouter();
  const storage = `studio-stars:${account}`;
  const [stars, setStars] = useState<string[]>([]);
  const [grid, setGrid] = useState(false);
  const [compare, setCompare] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string[]>([]);
  useEffect(() => { setStars(JSON.parse(localStorage.getItem(storage) || "[]")); }, [storage]);
  function toggle(id: string) {
    const next = stars.includes(id) ? stars.filter(key => key !== id) : [...stars, id];
    localStorage.setItem(storage, JSON.stringify(next));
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
    const length = task.status === "completed" || task.status === "partial" ? task.files.length : Math.max(task.settings.count, task.files.length);
    return Array.from({ length }, (_, j) => ({
      file: task.files[j], task, number: `${number}${length > 1 ? `-${j + 1}` : ""}`,
    }));
  });
  const chosen = cards.filter(c => c.file && stars.includes(c.file.id));
  const visible = filter === "已选" ? chosen : filter === "进行中" ? cards.filter(c => !c.task.terminal) : cards;
  const files = visible.flatMap(c => c.file ? [c.file] : []);
  const featured = visible.find(c => c.file && c.file.id === focus.selected) ?? visible.find(c => c.file) ?? visible[0];
  const groups = new Map<string, typeof visible>();
  for (const item of visible) {
    const key = item.task.batch;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  function card({ task, file, number }: (typeof cards)[number], large = false) {
    const picked = !!file && stars.includes(file.id);
    const { prompt, size, quality } = task.settings;
    return <article key={file?.id ?? number} className="studio-card" data-picked={picked}>
      {file ? <div className="studio-art">
        <GeneratedImagePreview id={file.id} revision={file.revision} name={file.path.split("/").at(-1) || "图片"} />
        {!large && <button className="studio-star" aria-label={`候选 ${number}`} aria-pressed={picked}
          onClick={() => toggle(file.id)}><Star size={18} fill={picked ? "currentColor" : "none"} /></button>}
      </div> : <div className="studio-wait">
        {!task.terminal && <LoaderCircle size={21} aria-hidden="true" />}
        <span role="status">{task.cancel_requested && !task.terminal ? "正在停止" : task.status === "queued" ? "排队中" : task.summary}</span>
        {(!task.terminal && !task.cancel_requested || task.status === "save_failed") &&
          <button disabled={busy.includes(task.task_id)} onClick={() => void act(task)}>{task.status === "save_failed" ? "重试保存" : "停止"}</button>}
      </div>}
      {large && <><div className="studio-meta"><b>#{number}</b> <span title={task.model_name}>{task.model_name}</span>
        <span>{size} · {qualities[quality] ?? quality}</span></div>
      <div className="studio-caption" title={prompt}>{prompt}</div></>}
      <div className="studio-actions">
        {large ? <button disabled={disabled} onClick={() => { setCompare(false); reuse(task.settings); }}>复用设置</button> : <span>#{number}</span>}
        {!large && focus.target && <button disabled={disabled} onClick={() => reuse(task.settings)}>复用设置</button>}
        {!large && file && grid && <button onClick={() => { focus.select(file.id); setGrid(false); }}>选中</button>}
        {file && <>
          <button title="编辑图片" aria-label="编辑图片" disabled={disabled} onClick={() => { setCompare(false); edit(file); }}><Pencil size={15}/></button>
          {canEdit && <button title="用作参考图" aria-label="用作参考图" disabled={disabled} onClick={() => { setCompare(false); onReference(file); }}><ImagePlus size={16}/></button>}
          {file.revision?.startsWith("wb:image:") ? <button title="生成视频" aria-label="生成视频" disabled={busy.includes(file.id)} onClick={async () => {
            setBusy(old => [...old, file.id]);
            try {
              const draft = await request<{work_id: string}>(`/video-studio/from-image/${file.id}`, { method: "POST" });
              router.push(`/video-studio?work=${draft.work_id}`);
            } catch (e) { setError(message(e)); setBusy(old => old.filter(id => id !== file.id)); }
          }}><Film size={15}/></button> : <Link title="生成视频" aria-label="生成视频" href={`/video-studio?file=${encodeURIComponent(file.id)}&version=${file.version}&revision=${encodeURIComponent(file.revision ?? "")}`}><Film size={15}/></Link>}
          <button title="下载原图" aria-label="下载原图" onClick={async () => {
            setError("");
            try { await downloadFile(`${mediaEndpoint(file.id, file.revision)}/download${file.revision ? `?revision=${encodeURIComponent(file.revision)}` : ""}`, file.path.split("/").at(-1) || "图片"); }
            catch (cause) { setError(message(cause)); }
          }}><Download size={15}/></button>
        </>}
      </div>
    </article>;
  }
  return <section aria-label="图片结果" className="studio-result">
    <div className="studio-switches">
      {["全部", "进行中", "已选"].map((label, i) => <button key={label} aria-pressed={filter === label}
        onClick={() => setFilter(label)}>{label} {[cards.length, active.length, chosen.length][i]}</button>)}

      {focus.target && <button onClick={() => setGrid(!grid)}>{grid ? "单张查看" : "全部平铺"}</button>}
      <button id="studio-compare" disabled={chosen.length < 2} onClick={() => setCompare(true)}><Columns2 size={16}/>并排比较 ({chosen.length})</button>
    </div>
    {error && !compare && <p role="alert">{error}</p>}
    {focus.target && !grid && filter !== "进行中" ? <div className="media-stage">
      {featured && card(featured)}
      <CandidateStrip files={files} focus={focus}/>
    </div> : [...groups].map(([key, items]) => {
      const {settings, model_name} = items[0].task;
      return <section key={key} className="studio-batch">
        <div className="studio-batch-head">
          <h3 title={settings.prompt}>{settings.prompt}</h3>
          <span>{model_name} · {settings.size} · {qualities[settings.quality] ?? settings.quality}</span>
          <button disabled={disabled} onClick={() => reuse(settings)}>复用设置</button>
        </div>
        {!!settings.references.length && <div className="studio-sources">参考图
          {settings.references.map((ref, index) => <GeneratedImagePreview key={`${ref.id}:${index}`}
            id={ref.id} version={ref.version} revision={ref.revision} name={`参考图 ${index + 1}`} />)}
        </div>}
        <div className="studio-grid">{items.map(item => card(item))}</div>
      </section>;
    })}
    {loadMore && <button className="text-button" disabled={loadingMore} onClick={loadMore}>
      {loadingMore ? "正在加载…" : "加载更早的作品"}</button>}
    {!visible.length && !!tasks.length && <p>{filter === "已选" ? "点击图片上的星标加入候选" : filter === "进行中" ? "暂无进行中的任务" : "还没有候选"}</p>}
    {compare && <Dialog title="并排比较" fullScreen restoreFocusSelector="#studio-compare" onClose={() => setCompare(false)}>
      {error && <p role="alert">{error}</p>}
      <div className="studio-comparison">{chosen.map(item => card(item, true))}</div>
    </Dialog>}
  </section>;
}
