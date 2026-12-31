"use client";

import { mediaEndpoint } from "../resources/file-preview-access";
import { useCallback, useEffect, useRef, useState } from "react";
import { ImagePlus, Layers, Pencil, Ratio, SlidersHorizontal, X, ArrowUp } from "lucide-react";
import { StudioMenu as FilterMenu } from "./studio-menu";
import { Dialog } from "../../components/ui/dialog";
import "@svar-ui/react-filemanager/all.css";
import "../resources/willow/willow.css";
import "../resources/willow/willow-menu.css";
import { request } from "../../lib/http/api";
import { directUpload } from "../resources/direct-upload";
import { LocalReference, isReady, type Reference, type Resource, type UploadResult } from "./local-reference";
import { GeneratedImagePreview } from "./generated-image-preview";
import { qualities, StudioBoard } from "./studio-board";
import { message, useStudioTask, type Settings } from "./use-studio-task";
import "./image-studio.css";
import "./image-editor.css";
import { PromptAssist } from "./prompt-assist";
import dynamic from "next/dynamic";
import { useMediaWork } from "../workspace/media-work";
const ImageEditor = dynamic(() => import("./image-editor"), { ssr: false });
const ResourcePicker = dynamic(() => import("../resources/willow/willow-explorer").then(m => m.WillowExplorer),
  { ssr: false, loading: () => <p role="status">正在打开文件选择器…</p> });
const formats = ["image/png", "image/jpeg", "image/webp"];
const sources = [{value:"local", label:"从本地选择"}, {value:"library", label:"从已有文件选择"}];

type Spec = { size: string; quality: string; max_count: number; max_references: number; ratio: boolean };
type Model = { operation: "generate" | "edit"; model_id: string; model_name: string; description: string; specs: Spec[]; is_default: boolean };
type Draft = { selected: string; choice?: Pick<Spec, "size" | "quality">; count: number; prompt: string; refs: Reference[] };
const blank: Draft = { selected: "", count: 1, prompt: "", refs: [] };

function resolve(models: Model[], draft: Draft) {
  const choices = models.filter(m => m.operation === (draft.refs.length ? "edit" : "generate"));
  const model = choices.find(m => m.model_id === draft.selected);
  const specs = model?.specs ?? [];
  const spec = draft.choice ? specs.find(s => s.size === draft.choice?.size && s.quality === draft.choice?.quality) : specs[0];
  const excess = spec ? draft.refs.length - spec.max_references : 0;
  const settings: Settings | undefined = draft.refs.every(isReady) && model && spec && excess <= 0 && draft.count <= spec.max_count ? {
    model_id: model.model_id, size: spec.size, quality: spec.quality, count: draft.count,
    prompt: draft.prompt.trim(), references: draft.refs.map(({ id, version, revision }) => ({ id, version, revision })),
  } : undefined;
  return { model, choices, spec, specs, excess, settings };
}

export function ImageStudio({ account, workId }: { account: string; workId?: string }) {
  const [models, setModels] = useState<Model[]>([]);
  const [draft, setDraft] = useState<Draft>(blank);
  const [quantity, setQuantity] = useState(1);
  const [filter, setFilter] = useState("全部");
  const { count, prompt, refs } = draft;
  function change(fields: Partial<Draft>) {
    setDraft(old => ({ ...old, ...fields }));
    setError("");
  }
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const uploadController = useRef<AbortController | null>(null);
  useEffect(() => () => uploadController.current?.abort("pause"), [account]);
  const [error, setError] = useState("");
  const [expanded, expand] = useState(false);
  const [revision, reload] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const [preview, setPreview] = useState<string>();
  const [assisting, wait] = useState(false);
  const reviewing = preview !== undefined;
  const fileInput = useRef<HTMLInputElement>(null);
  const [picker, pick] = useState<"edit" | "reference">();
  const local = useRef<HTMLInputElement>(null);
  const [editorKey, restart] = useState(0);
  const [editor, setEditor] = useState<{ source: File | Resource; position: number }>();
  function open(source: File | Resource, position = source instanceof File ? -1 : refs.findIndex(r => r.id === source.id)) {
    setEditor({ source, position });
  }
  const finishReference = useCallback((key: string, result: UploadResult) => {
    setDraft(old => ({ ...old, refs: old.refs.map(ref => {
      if (ref.local?.key !== key) return ref;
      if (typeof result === "object") return { ...result, local: ref.local };
      return { name: ref.name, local: ref.local, failed: result === "failed" };
    }) }));
  }, []);
  const editing = refs.length > 0;
  const { choices, model, specs, spec, excess, settings } = resolve(models, draft);
  const [selectedRef, selectRef] = useState("");
  const savedRefs = refs.filter(isReady).map(({ id, version, revision, name }) => ({ id, version, revision, name }));
  const choice = draft.choice ?? spec;
  const work = useMediaWork({ account, kind: "image", label: "图片", workId, hasFile: !!savedRefs.length,
    state: { prompt, selected: draft.selected, count, quantity, refs: savedRefs,
      choice: choice && { size: choice.size, quality: choice.quality } },
    selection: savedRefs.some(item => item.id === selectedRef) ? { reference_id: selectedRef } : undefined,
    blocked: uploading || assisting || reviewing || !refs.every(isReady),
    restore: ({ quantity, ...value }) => { selectRef(""); setDraft(value); setQuantity(quantity); setPreview(undefined); },
    clear: () => { setDraft({ ...blank, selected: models.find(m => m.operation === "generate")?.model_id ?? "" }); setQuantity(1); },
    adopt: prompt => change({ prompt }),
  });
  const state = useStudioTask(account, !loading && !uploading && settings ? Array.from({ length: quantity }, () => settings) : [],
    work.target, work.taskId, work.legacy);
  const { quote } = state;
  const action = editing ? "编辑" : "生成";
  const limit = Math.max(0, ...models.filter(m => m.operation === "edit").flatMap(m => m.specs.map(s => s.max_references)));
  const limitError = `可用模型最多支持 ${limit} 张参考图，请先移除部分图片。`;
  function closePicker() {
    pick(undefined);
  }

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    request<{ models: Model[] }>("/image-studio/models").then(async ({ models }) => {
      if (!active) return;
      setModels(models);
      const available = models.filter(item => item.operation === "generate");
      const selected = (available.find(item => item.is_default) ?? available[0])?.model_id || "";
      setDraft(d => d.selected ? d : { ...d, selected });
      const url = new URL(window.location.href);
      const action = url.searchParams.get("action"), id = url.searchParams.get("file");
      if (!id || (action !== "edit" && action !== "reference")) return;
      const file = await request<{ id: string; version: number; revision: string; path: string; content_type: string; size_bytes: number; availability: string }>(
        mediaEndpoint(id, url.searchParams.get("revision") ?? undefined));
      if (!active) return;
      if (file.availability !== "available" || !formats.includes(file.content_type)) throw Error("图片暂不可用，请重新选择素材。");
      if (url.searchParams.has("version") && String(file.version) !== url.searchParams.get("version")) throw Error("图片已更新，请重新选择素材。");
      const ref = { id: file.id, version: file.version, revision: file.revision, name: file.path.split("/").at(-1) || file.path };
      if (action === "edit") open(ref);
      else {
        if (file.size_bytes > 20 * 1024 * 1024) throw Error("单张参考图不能超过 20 MiB。");
        const model = models.find(item => item.operation === "edit" && item.specs.some(spec => spec.max_references > 0));
        if (!model) throw Error("暂无支持参考图的模型。");
        setDraft(d => ({ ...d, refs: [ref], selected: model.model_id, choice: model.specs.find(spec => spec.max_references > 0) }));
      }
      for (const key of ["file", "version", "action"]) url.searchParams.delete(key);
      window.history.replaceState(window.history.state, "", url);
    }).catch(cause => { if (active) setError(message(cause)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision]);

  function changeRefs(next: Reference[]) {
    change({ refs: next, ...(!!next.length !== editing ? { choice: undefined, count: 1 } : {}) });
  }

  async function saveImage(file: File, deliver = false): Promise<Resource> {
    const controller = new AbortController();
    uploadController.current = controller;
    try {
      const saved = await directUpload<{ id: string; version: number; revision: string; path: string }>(
        file, account, { source: deliver ? "resource_upload" : "image_asset", directory: "", conflict: "keep_both" },
        controller.signal, () => {},
      );
      controller.signal.throwIfAborted();
      return { id: saved.id, version: saved.version, revision: saved.revision, name: saved.path.split("/").at(-1) || file.name };
    } finally {
      uploadController.current = null;
    }
  }

  async function upload(files: File[]) {
    if (!files.length || uploading) return;
    if (files.length + refs.length > limit) return setError(`可用模型最多支持 ${limit} 张参考图，请减少后再选。`);
    if (files.some(file => !formats.includes(file.type)))
      return setError("请选择 PNG、JPEG 或 WebP 图片。");
    if (files.some(file => file.size > 20 * 1024 * 1024)) return setError("单张参考图不能超过 20 MiB。");
    setError("");
    setUploading(true);
    try {
      for (const file of files) {
        const item = await saveImage(file);
        setDraft(old => ({ ...old, refs: [...old.refs, item], ...(!old.refs.length ? { choice: undefined, count: 1 } : {}) }));
      }
    } catch (cause) { setError(message(cause)); }
    finally { setUploading(false); }
  }

  const started = !!work.target && !!state.tasks.length;
  const focus = { account, kind: "image", selected: work.candidate, select: work.select, target: work.target, refresh: state.refresh };
  return <>{work.controls(started)}<div className="workspace-body image-studio">
    {work.browse ? work.gallery : <div className="studio-content" data-empty={!state.tasks.length}>
      {!state.tasks.length && <h2 className="studio-intro">从一个画面开始</h2>}
      {picker && <Dialog title={picker === "edit" ? "选择要编辑的图片" : "添加参考图"} wide
        onClose={closePicker} restoreFocusSelector={`#studio-${picker}`}>
        <ResourcePicker select={async file => {
          if (!formats.includes(file.content_type)) throw Error("请选择 PNG、JPEG 或 WebP 图片。");
          const item = { id: file.id, version: file.version, revision: file.revision, name: file.path.split("/").at(-1) || file.path };
          if (picker === "edit") open(item);
          else {
            if (refs.some(ref => ref.id === item.id)) throw Error("这张图片已在参考图中。");
            if (refs.length >= limit) throw Error(limitError);
            if (file.size_bytes > 20 * 1024 * 1024) throw Error("单张参考图不能超过 20 MiB。");
            changeRefs([...refs, item]);
          }
          closePicker();
        }} />
      </Dialog>}
      {editor && <ImageEditor key={editorKey} replace={file => { restart(n => n + 1); open(file, editor.position); }}
        source={editor.source} account={account} close={() => setEditor(undefined)}
        canUse={models.some(m => m.operation === "edit")} save={async (file, use) => {
          if (use) {
            const { position } = editor;
            if (position < 0 && refs.length >= limit) throw Error(limitError);
            if (file.size > 20 * 1024 * 1024) throw Error("单张参考图不能超过 20 MiB。");
            const item = { name: file.name, local: { key: crypto.randomUUID(), file } };
            setDraft(old => ({ ...old, ...(!old.refs.length ? { choice: undefined, count: 1 } : {}),
              refs: position < 0 ? [...old.refs, item] : old.refs.map((r, i) => i === position ? item : r) }));
            setError("");
            setQuantity(1);
          } else await saveImage(file, true);
          setEditor(undefined);
        }} />}
      <section className="studio-composer" aria-label="图片创作">
        {work.proposal}
        <fieldset disabled={work.busy || !!state.busy || uploading || loading}>
          {!!refs.length && <div className="studio-refs">
            {refs.map((ref, i) => <div key={ref.local?.key ?? ref.id} className="studio-thumb">
              {ref.local ? <LocalReference local={ref.local} account={account} finish={finishReference} />
                : isReady(ref) && <GeneratedImagePreview id={ref.id} revision={ref.revision} name={ref.name} />}
              {work.target && isReady(ref) ? <button type="button" aria-label={`协作引用图 ${i + 1}`}
                aria-pressed={selectedRef === ref.id} onClick={() => selectRef(selectedRef === ref.id ? "" : ref.id)}>
                {selectedRef === ref.id ? "已引用" : "引用"}图 {i + 1}</button> : <span>图 {i + 1}</span>}
              <button aria-label={`编辑图 ${i + 1}`} onClick={() => { if (ref.local) open(ref.local.file, i); else if (isReady(ref)) open(ref, i); }}>编辑</button>
              <button type="button" aria-label={`移除图 ${i + 1} ${ref.name}`}
                onClick={() => changeRefs(refs.filter((_, index) => index !== i))}><X size={15} /></button>
            </div>)}
          </div>}
          <div className="studio-writing"><textarea ref={input} aria-label={reviewing ? "提示词预览" : editing ? "修改要求" : "画面描述"} rows={reviewing ? 4 : 2}
            placeholder={editing ? "描述要保留和修改的内容…" : "描述你想要的画面…"}
            value={preview ?? prompt} readOnly={assisting} maxLength={12000}
            onChange={event => reviewing ? setPreview(event.target.value) : change({ prompt: event.target.value })} />
            <PromptAssist account={account} text={prompt} references={refs.length} apply={prompt => change({ prompt })}
              preview={preview} setPreview={setPreview} busy={assisting} wait={wait}
              focus={() => requestAnimationFrame(() => input.current?.focus({preventScroll:true}))} />
          </div>
          <div className="studio-tools studio-sources">
            {work.assistButton(started)}
            <input hidden ref={local} type="file" accept={formats.join(",")}
              onChange={event => { const file = event.target.files?.[0]; if (file) open(file); event.target.value = ""; }} />
            <input ref={fileInput} hidden type="file" multiple accept={formats.join(",")}
              onChange={event => { void upload(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
            <FilterMenu actionId="studio-edit" label="编辑图片" value="" options={sources} icon={<Pencil size={17}/>}
              onChange={v => v === "local" ? local.current?.click() : pick("edit")} />
            <FilterMenu actionId="studio-reference" label={uploading ? "正在上传…" : "添加参考图"} disabled={!limit}
              value="" options={sources} icon={<ImagePlus size={17}/>}
              onChange={v => v === "local" ? fileInput.current?.click() : pick("reference")} />
            {editing && spec && <span>参考图 {refs.length}/{spec.max_references}</span>}
            {spec && <button className="studio-toggle" aria-expanded={expanded} onClick={() => expand(!expanded)}>
              <SlidersHorizontal size={16} />规格 · {count} 张</button>}
          </div>
          <div className="studio-toolbar">
            {!!choices.length && <FilterMenu label="模型" width={260} value={model?.model_id ?? ""}
              options={[...(!model ? [{ value: "", label: `选择${action}模型` }] : []),
                ...choices.map(m => ({ value: m.model_id, label: m.model_name }))]}
              onChange={selected => change({ selected, choice: undefined, count: 1 })} />}
            <FilterMenu label="任务数量" value={String(quantity)} options={Array.from({length: 8}, (_, i) =>
              ({ value: String(i + 1), label: `${i + 1} 个任务` }))} onChange={value => setQuantity(Number(value))} />
            {spec && <div className="studio-specs" data-expanded={expanded}>
              <FilterMenu label={spec.ratio ? "宽高比" : "尺寸"} icon={<Ratio size={15} />} value={spec.size}
                options={[...new Set(specs.map(s => s.size))].map(value => ({ value, label: value.replace(/(\d)x(\d)/, "$1 × $2") }))}
                onChange={size => change({ choice: specs.find(s => s.size === size && s.quality === spec.quality) ?? specs.find(s => s.size === size), count: 1 })} />
              <FilterMenu label={spec.ratio ? "分辨率" : "质量"} value={spec.quality}
                options={specs.filter(s => s.size === spec.size).map(s => ({ value: s.quality, label: qualities[s.quality] ?? s.quality }))}
                onChange={quality => change({ choice: { quality, size: spec.size }, count: 1 })} />
              <FilterMenu label="每个任务张数" value={String(count)} icon={<Layers size={15} />}
                options={Array.from({ length: spec.max_count }, (_, i) => ({ value: String(i + 1), label: `${i + 1} 张/任务` }))}
                onChange={value => change({ count: Number(value) })} />
            </div>}
            <button className="studio-submit" disabled={!work.canSubmit || assisting || reviewing || !quote || !settings?.prompt || state.busy || !!state.pending}
              onClick={async () => { if (await state.submit()) {
                setFilter("全部");
                const studio = input.current?.closest(".image-studio");
                studio?.scrollTo(0, 0);
                studio?.querySelector(".studio-result")?.scrollTo(0, 0);
              } }}>
              {state.pending ? "正在确认任务" : refs.some(r => r.failed) ? "请重试或移除失败的参考图" :
                !refs.every(isReady) ? "等待参考图就绪" : quote ?
                <>确认{action} · {quote.total_credits} 积分 <ArrowUp size={15}/></> :
                settings && !state.error && !uploading && !loading ? "正在计算费用…" : "确认提交"}
            </button>
          </div>
        </fieldset>
        {loading ? <p role="status">正在加载模型…</p> : !model && !error &&
          <p role="status">{choices.length ? `请选择支持${action}的模型。` : `暂无可用的${action}模型，请联系管理员。`}</p>}
        {excess > 0 && <p role="alert">请移除 {excess} 张参考图，或选择支持更多参考图的模型。</p>}
        {model && (!spec || count > spec.max_count) && <p role="alert">原规格已不可用。<button onClick={() => change({ choice: undefined, count: 1 })}>使用默认规格</button></p>}
        {(error || state.error) && <p role="alert">{error || state.error}{" "}
          {!state.recover && state.error && <button onClick={state.retryQuote}>重新报价</button>}
          {!state.recover && (!model || state.error) && <button onClick={() => { state.retryQuote(); reload(n => n + 1); }}>刷新模型</button>}
        </p>}
        {state.recover && !state.busy && <button onClick={state.recover}>查询原任务</button>}
      </section>
      {!!state.tasks.length && <StudioBoard focus={focus} account={account} tasks={state.tasks} update={state.update} filter={filter} setFilter={setFilter}
        loadMore={state.loadMore} loadingMore={state.loadingMore}
        edit={file => open({ id: file.id, version: file.version, revision: file.revision, name: file.path.split("/").at(-1) || "图片" })}
        disabled={uploading || loading || state.busy || assisting || reviewing} canEdit={models.some(m => m.operation === "edit")}
        reuse={s => {
          setQuantity(1);
          change({ selected: s.model_id, choice: { size: s.size, quality: s.quality }, count: s.count,
            prompt: s.prompt, refs: s.references.map((r, i) => ({ ...r, name: `参考图 ${i + 1}` })) });
          input.current?.focus();
        }}
        onReference={file => {
          if (refs.some(item => item.id === file.id)) setError("这张图片已在参考图中。");
          else if (refs.length >= limit) setError(limitError);
          else changeRefs([...refs, { id: file.id, version: file.version, revision: file.revision, name: file.path.split("/").at(-1) || "图片" }]);
          input.current?.focus();
        }} />}
      {!work.legacy && !work.opened && !state.tasks.length && work.gallery}
    </div>}
  </div></>;
}
