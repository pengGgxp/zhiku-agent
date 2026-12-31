"use client";

import { mediaEndpoint } from "../resources/file-preview-access";
import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useMediaWork } from "../workspace/media-work";
import { ImagePlus, Pencil, X } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { API_URL, request } from "../../lib/http/api";
import { GeneratedImagePreview } from "../images/generated-image-preview";
import { PromptAssist } from "../images/prompt-assist";
import { StudioMenu } from "../images/studio-menu";
import { message } from "../images/use-studio-task";
import { directUpload } from "../resources/direct-upload";
import type { DirectItem, ResourceFile } from "../resources/willow/willow-api";
import "@svar-ui/react-filemanager/all.css";
import "../resources/willow/willow.css";
import "../resources/willow/willow-menu.css";
import "../images/image-studio.css";
import { reference, sizeLabel, useQuote, useVideoModels, useVideoTasks, VideoHistory, type VideoTask } from "./video-tasks";
import "./video-studio.css";

const Picker = dynamic(() => import("../resources/willow/willow-explorer").then(m => m.WillowExplorer),
  { ssr: false, loading: () => <p role="status">正在打开文件选择器…</p> });
const sources = [{ value: "local", label: "从本地选择" }, { value: "library", label: "从已有文件选择" }];
type Role = "首帧" | "参考图" | "原片";
type Assets = Partial<Record<Role, ResourceFile>>;
const images = (item: DirectItem) => item.content_type?.startsWith("image/") || /\.(jpe?g|png|webp|avif|gif)$/i.test(item.name);
const videos = (item: DirectItem) => item.content_type?.startsWith("video/") || /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(item.name);

function validate(file: ResourceFile, role: Role) {
  if (file.availability && file.availability !== "available") throw Error("文件已不可用，请重新选择。");
  if (!file.content_type.startsWith(role === "原片" ? "video/" : "image/"))
    throw Error(role === "原片" ? "请选择视频文件。" : "请选择图片文件。");
}

export function VideoStudio({ account, workId }: { account: string; workId?: string }) {
  const [assets, setAssets] = useState<Assets>({});
  const [undo, setUndo] = useState<Assets>();
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState<Role>();
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  const player = useRef<HTMLVideoElement>(null);
  const local = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const focus = () => requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
  const source = assets.原片 ? "原片" : assets.首帧 ? "首帧" : assets.参考图 ? "参考图" : "文字";
  const [selection, setSelection] = useState({ video_generation: "", video_edit: "" });
  const [duration, setDuration] = useState<number>();
  const [size, setSize] = useState<string>();
  const capability = assets.原片 ? "video_edit" : "video_generation";
  const role = (Object.keys(assets) as Role[])[0];
  const file = role && assets[role];
  const models = useVideoModels(account, setError);
  const choices = models?.filter(m => m.capability === capability) ?? [];
  const model = selection[capability] ? choices.find(m => m.model_id === selection[capability]) : choices[0];
  const specs = model?.specs?.filter(s => (!assets.首帧 || s.first_frame) && (!assets.参考图 || s.reference_image)) ?? [];
  const sizes = [...new Set(specs.map(s => s.size))];
  const dimensions = size ?? sizes[0];
  const durations = specs.filter(s => s.size === dimensions).map(s => s.seconds).sort((a, b) => a - b);
  const seconds = duration ?? durations[0];
  const work = useMediaWork({ account, kind: "video", label: "视频", workId, hasFile: !!file,
    state: { prompt: text, selection: { ...selection, [capability]: selection[capability] || model?.model_id || "" },
      duration: duration ?? seconds, size: size ?? dimensions,
      previous: Object.fromEntries(Object.entries(undo ?? {}).filter(([, f]) => f.revision?.startsWith("wb:"))
        .map(([key, f]) => [key, { ...reference(f), path: f.path, content_type: f.content_type }])),
      assets: file ? { [role]: { ...reference(file), path: file.path, content_type: file.content_type } } : {} },
    selection: role ? { role } : undefined, blocked: uploading || busy || preview !== undefined,
    restore: value => {
      setText(value.prompt); setSelection(value.selection); setDuration(value.duration ?? undefined); setSize(value.size ?? undefined);
      setAssets(value.assets as Assets); setUndo(Object.keys(value.previous ?? {}).length ? value.previous as Assets : undefined); setPreview(undefined);
    },
    clear: () => { setAssets({}); setText(""); setUndo(undefined); setDuration(undefined); setSize(undefined);
      setSelection({ video_generation: "", video_edit: "" }); }, adopt: setText,
  });
  const historyState = useVideoTasks(account, setError, work.target?.work_id, work.taskId, work.legacy);
  const issue = !models ? "" : !model ? (choices.length ? "原模型已不可用，请重新选择。" :
    assets.原片 ? "暂无可用的视频编辑模型。" : "暂无可用的视频生成模型。") :
    assets.首帧 && !model.first_frame ? "当前模型不支持首帧，请更换模型或移除图片。" :
    assets.参考图 && !model.reference_image ? "当前模型不支持参考图，请更换模型或移除图片。" :
    !assets.原片 && (!durations.includes(seconds!) || !sizes.includes(dimensions!)) ? "当前模型不支持原规格，请重新选择。" : "";
  const spec = { model_id: model?.model_id, ...(assets.原片 ? { video: reference(assets.原片) } :
    { seconds, size: dimensions, first_frame: reference(assets.首帧), reference_image: reference(assets.参考图) }) };
  const quote = useQuote(model && !issue ? JSON.stringify(spec) : "", historyState.revision);
  const locked = busy || uploading || historyState.pending;
  async function reuse(task: VideoTask, edit: boolean) {
    const original = task.payload;
    const ref = edit ? task.resource : original.video ?? original.first_frame ?? original.reference_image;
    const role = edit || original.video ? "原片" : original.reference_image ? "参考图" : "首帧";
    const isVideo = role === "原片";
    setUploading(true);
    try {
      const file = ref && await request<ResourceFile>(mediaEndpoint(ref.id, ref.revision));
      if (file && ref && (file.revision !== ref.revision || file.version !== ref.version)) throw Error("素材已更新，请重新选择。");
      change(file ? { [role]: file } : {});
      setText(edit ? "" : original.prompt); setPreview(undefined);
      if (!edit) {
        setSelection({ ...selection, [isVideo ? "video_edit" : "video_generation"]: original.model_id });
        if (!isVideo) { setDuration(original.seconds); setSize(original.size); }
      }
    } catch (e) { setError(message(e)); }
    finally { setUploading(false); }
  }
  const roles = Object.keys(assets) as Role[];
  useEffect(() => {
    let active = true;
    const url = new URL(location.href);
    const id = url.searchParams.get("file");
    if (id && !url.searchParams.get("revision")?.startsWith("wb:image:")) {
      setUploading(true);
      request<ResourceFile>(mediaEndpoint(id, url.searchParams.get("revision") ?? undefined)).then(file => {
        if (!active) return;
        validate(file, "首帧");
        const revision = url.searchParams.get("revision");
        if ((revision && revision !== file.revision) || String(file.version) !== url.searchParams.get("version")) throw Error("图片已更新，请重新选择。");
        setAssets({ 首帧: file });
        url.searchParams.delete("file"); url.searchParams.delete("version"); url.searchParams.delete("revision");
        history.replaceState(history.state, "", url);
      }).catch(e => { if (active) setError(message(e)); }).finally(() => { if (active) setUploading(false); });
    }
    return () => { active = false; controller.current?.abort("pause"); };
  }, [account]);

  function change(next: Assets) {
    setUndo(assets); setAssets(next); setError(""); focus();
  }
  function remove(role: Role) {
    const next = { ...assets };
    delete next[role];
    change(next);
  }
  async function upload(file: File, role: Role) {
    if (uploading) return;
    const task = new AbortController();
    controller.current = task;
    setUploading(true); setError("");
    try {
      if (!file.type.startsWith(role === "原片" ? "video/" : "image/")) throw Error("文件类型不匹配，请重新选择。");
      const saved = await directUpload<ResourceFile>(file, account,
        { source: "video_asset", directory: "", conflict: "keep_both" }, task.signal, () => {});
      task.signal.throwIfAborted();
      validate(saved, role);
      change({ [role]: saved });
    } catch (e) { if (!task.signal.aborted) setError(message(e)); }
    finally { controller.current = null; setUploading(false); }
  }
  function capture() {
    const video = player.current;
    if (!video?.videoWidth || video.readyState < 2 || video.seeking) return setError("请等待视频画面加载后再取帧。");
    video.pause();
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (!context) return setError("当前浏览器无法提取画面。");
    context.drawImage(video, 0, 0);
    setUploading(true);
    canvas.toBlob(blob => {
      if (player.current !== video) return;
      if (!blob) { setUploading(false); setError("提取画面失败。"); return; }
      void upload(new File([blob], `首帧-${Date.now()}.png`, { type: "image/png" }), "首帧");
    }, "image/png");
  }
  function choose(role: Role, label: string) {
    return <StudioMenu label={label} disabled={busy} actionId={`video-${role}`} value="" options={sources}
      icon={role === "原片" ? <Pencil size={16}/> : <ImagePlus size={16}/>}
      onChange={value => {
        if (value === "library") return setPicker(role);
        const el = local.current!;
        el.dataset.role = role;
        el.accept = role === "原片" ? "video/*" : "image/*";
        el.click();
      }} />;
  }
  const started = !!work.target && !!historyState.items.length;
  const candidates = { account, kind: "video", selected: work.candidate, select: work.select, target: work.target, refresh: historyState.refresh };
  return <>{work.controls(started)}<div className="workspace-body image-studio video-studio">
    {work.browse ? work.gallery : <div className="studio-content" data-empty={!historyState.items.length}>
      {historyState.items.length ? <VideoHistory focus={candidates} history={historyState} disabled={locked} reuse={reuse}/> : <h2 className="studio-intro">从一个镜头开始</h2>}
      {picker && <Dialog wide title={picker === "原片" ? "选择要编辑的视频" : `选择${picker}`}
        onClose={() => setPicker(undefined)} restoreFocusSelector={`#video-${picker}`}>
        <Picker accept={picker === "原片" ? videos : images} select={async file => {
          validate(file, picker);
          change({ [picker]: file }); setPicker(undefined);
        }}/>
      </Dialog>}
      <section className="studio-composer" aria-label="视频创作">
        {work.proposal}
        <fieldset disabled={work.busy || uploading || historyState.pending}>
          <div className="studio-refs studio-tools">
            {roles.map(role => {
              const file = assets[role]!;
              const name = file.path.split("/").at(-1) || role;
              return <div className="video-asset" key={role} title={name}>
                {role === "原片" ? <video ref={player} crossOrigin="use-credentials" controls playsInline preload="metadata" aria-label={name}
                  onError={() => setError("原片无法预览，请检查视频格式或重新选择。")}
                  src={`${API_URL}${mediaEndpoint(file.id, file.revision)}/download?revision=${encodeURIComponent(file.revision)}`}/> :
                  <GeneratedImagePreview id={file.id} revision={file.revision} version={file.version} name={name}/>}
                {choose(role, role)}
                <button disabled={busy} aria-label={`移除${role}`} onClick={() => remove(role)}><X size={15}/></button>
              </div>;
            })}
            {undo && <button disabled={busy} onClick={() => { setAssets(undo); setUndo(undefined); setError(""); focus(); }}>撤销素材更改</button>}
          </div>
          <div className="studio-writing">
            <textarea aria-label="视频描述" ref={input} rows={preview === undefined ? 2 : 4} maxLength={12000}
              value={preview ?? text} readOnly={busy} onChange={e => preview === undefined ? setText(e.target.value) : setPreview(e.target.value)}
              placeholder={assets.原片 ? "想改动原片的哪些地方？哪些要保留？" :
                assets.首帧 ? "描述接下来的动作和镜头运动…" :
                assets.参考图 ? "描述要参考图片的哪些内容，以及它们如何出现在视频里…" : "描述画面、主体动作和镜头运动…"}/>
            <PromptAssist account={account} videoSource={source} text={text} references={roles.length} apply={setText}
              preview={preview} setPreview={setPreview} busy={busy} wait={setBusy} focus={focus}/>
          </div>
          <div className="studio-tools studio-sources">
            {work.assistButton(started)}
            <input hidden type="file" ref={local} onChange={e => {
              const file = e.target.files?.[0];
              if (file) void upload(file, e.target.dataset.role as Role);
              e.target.value = "";
            }}/>
            {!roles.length && model?.first_frame && choose("首帧", model.reference_image ? "添加首帧" : "添加图片")}
            {!roles.length && model?.reference_image && choose("参考图", "添加参考图")}
            {!roles.length && models?.some(m => m.capability === "video_edit") && choose("原片", "编辑视频")}
            {assets.原片 && <button disabled={busy} onClick={capture}>用当前帧作首帧</button>}
          </div>
          <div className="studio-toolbar">
            <StudioMenu label="视频模型" placeholder="选择模型" value={model?.model_id ?? ""} disabled={busy}
              options={choices.map(m => ({ value: m.model_id, label: m.name }))}
              onChange={id => {
                if (!assets.原片) { setSize(dimensions); setDuration(seconds); }
                setSelection({ ...selection, [capability]: id }); setError("");
              }}/>
            {!assets.原片 && <>
              <StudioMenu label="时长" value={String(seconds)} placeholder={seconds ? `${seconds} 秒（不可用）` : "选择时长"} disabled={busy || !durations.length}
                options={durations.map(n => ({ value: String(n), label: `${n} 秒` }))} onChange={v => setDuration(Number(v))}/>
              <StudioMenu label="画面尺寸" width={218} value={dimensions ?? ""} placeholder={dimensions && `${sizeLabel(dimensions)}（不可用）`} disabled={busy}
                options={sizes.map(s => ({ value: s, label: sizeLabel(s) }))} onChange={setSize}/>
            </>}
            <button className="studio-submit" disabled={!work.canSubmit || locked || !text.trim() || preview !== undefined || !quote?.credits}
              onClick={() => historyState.perform(JSON.stringify({ ...spec, target: work.target, prompt: text.trim(), confirmed_credits: quote?.credits }))}>
              {historyState.pending ? "正在提交…" : `生成视频${quote?.credits ? ` · ${Number(quote.credits)} 积分` : ""}`}
            </button>
          </div>
        </fieldset>
        {(issue || quote?.error) && <p role="status">{issue || quote?.error}</p>}
        {uploading && <p role="status">正在准备素材…</p>}
        {error && <p role="alert">{error}</p>}
      </section>
      {!work.legacy && !work.opened && !historyState.items.length && work.gallery}
    </div>}
  </div></>;
}
