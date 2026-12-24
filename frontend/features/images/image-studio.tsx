"use client";

import { useEffect, useRef, useState } from "react";
import { ImagePlus, Layers, Ratio, SlidersHorizontal, X } from "lucide-react";
import { FilterMenu } from "../../components/ui/filter-menu";
import { request } from "../../lib/http/api";
import { uploadFile } from "../resources/willow/willow-api";
import { GeneratedImagePreview } from "./generated-image-preview";
import { ImageTaskActivity } from "./image-task-result";
import { message, useStudioTask } from "./use-studio-task";
import "./image-studio.css";

type Spec = { size: string; quality: string; max_count: number; max_references: number; ratio: boolean };
type Model = { operation: "generate" | "edit"; model_id: string; model_name: string; description: string; specs: Spec[]; is_default: boolean };
type Reference = { id: string; version: number; name: string };
const qualities: Record<string, string> = { low: "草稿", medium: "标准", standard: "标准", high: "高质量",
  xhigh: "超高质量", max: "最高质量", auto: "自动", native: "原生分辨率" };

export function ImageStudio({ account }: { account: string }) {
  const [models, setModels] = useState<Model[]>([]);
  const [selected, select] = useState("");
  const [choice, choose] = useState<Spec>();
  const [count, setCount] = useState(1);
  const [prompt, setPrompt] = useState("");
  const [refs, setRefs] = useState<Reference[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [expanded, expand] = useState(false);
  const [revision, reload] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const result = useRef<HTMLElement>(null);
  const editing = refs.length > 0;
  const choices = models.filter(item => item.operation === (editing ? "edit" : "generate"));
  const model = choices.find(item => item.model_id === selected);
  const specs = model?.specs ?? [];
  const spec = specs.find(s => s.size === choice?.size && s.quality === choice?.quality) ?? specs[0];
  const excess = spec ? refs.length - spec.max_references : 0;
  const specification = spec && !loading && !uploading && excess <= 0 ? JSON.stringify({
    model_id: model?.model_id, size: spec.size, quality: spec.quality, count,
    references: refs.map(({ id, version }) => ({ id, version })),
  }) : "";
  const state = useStudioTask(account, specification, prompt);
  const { task, quote } = state;
  const action = editing ? "编辑" : "生成";

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    request<{ models: Model[] }>("/image-studio/models").then(({ models }) => {
      if (!active) return;
      setModels(models);
      const available = models.filter(item => item.operation === "generate");
      select(old => old || (available.find(item => item.is_default) ?? available[0])?.model_id || "");
      choose(undefined);
      setCount(1);
    }).catch(cause => { if (active) setError(message(cause)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision]);

  useEffect(() => { result.current?.scrollIntoView({ block: "start" }); }, [task?.task_id]);

  function changeRefs(next: Reference[]) {
    if (!!next.length !== editing) {
      choose(undefined);
      setCount(1);
    }
    setRefs(next);
    setError("");
  }

  async function upload(files: File[]) {
    if (!files.length || uploading) return;
    const editors = models.filter(item => item.operation === "edit");
    const limit = Math.max(...editors.flatMap(item => item.specs.map(s => s.max_references)));
    if (files.length + refs.length > limit) return setError(`可用模型最多支持 ${limit} 张参考图，请减少后再选。`);
    if (files.some(file => !["image/png", "image/jpeg", "image/webp"].includes(file.type)))
      return setError("请选择 PNG、JPEG 或 WebP 图片。");
    if (files.some(file => file.size > 20 * 1024 * 1024)) return setError("单张参考图不能超过 20 MiB。");
    setUploading(true);
    const next = [...refs];
    try {
      for (const file of files) {
        const saved = await uploadFile(file, "", "keep_both");
        const { version } = await request<{ version: number }>(`/resources/${saved.id}`);
        next.push({ id: saved.id, version, name: file.name });
        changeRefs([...next]);
      }
    } catch (cause) { setError(message(cause)); }
    finally { setUploading(false); }
  }

  return <div className="workspace-body image-studio">
    <div className="studio-content">
      {task && <section ref={result} className="studio-result" aria-label="图片结果">
        <ImageTaskActivity key={task.task_id} initial={task} onUpdate={state.setTask}
          onReference={!uploading && !state.busy && models.some(m => m.operation === "edit") ? file => {
            if (refs.some(item => item.id === file.id)) return setError("这张图片已在参考图中。");
            changeRefs([...refs, { id: file.id, version: file.version, name: file.path.split("/").at(-1) || "图片" }]);
            input.current?.focus();
          } : undefined} />
      </section>}
      <section className="studio-composer" aria-label="图片创作">
        <fieldset disabled={!!state.busy || uploading || loading}>
          {!!refs.length && <div className="studio-refs">
            {refs.map((ref, i) => <div key={ref.id} className="studio-thumb">
              <GeneratedImagePreview id={ref.id} name={ref.name} />
              <span>图 {i + 1}</span>
              <button type="button" aria-label={`移除图 ${i + 1} ${ref.name}`}
                onClick={() => changeRefs(refs.filter(item => item.id !== ref.id))}><X size={15} /></button>
            </div>)}
          </div>}
          <textarea ref={input} aria-label={editing ? "修改要求" : "画面描述"} rows={task ? 2 : 4}
            placeholder={editing ? "描述要保留和修改的内容…" : "描述你想要的画面…"}
            value={prompt} maxLength={12000} onChange={event => setPrompt(event.target.value)} />
          <div className="studio-tools">
            <input ref={fileInput} hidden type="file" multiple accept="image/png,image/jpeg,image/webp"
              onChange={event => { void upload(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
            <button type="button" className="studio-add" disabled={!models.some(m => m.operation === "edit")}
              onClick={() => fileInput.current?.click()}><ImagePlus size={17} />{uploading ? "正在上传…" : "添加参考图"}</button>
            {editing && spec && <span>参考图 {refs.length}/{spec.max_references}</span>}
            {spec && <button className="studio-toggle" aria-expanded={expanded} onClick={() => expand(!expanded)}>
              <SlidersHorizontal size={16} />规格 · {count} 张</button>}
          </div>
          <div className="studio-toolbar">
            {!!choices.length && <FilterMenu label="模型" width={260} value={model?.model_id ?? ""}
              options={[...(!model ? [{ value: "", label: `选择${action}模型` }] : []),
                ...choices.map(m => ({ value: m.model_id, label: m.model_name }))]}
              onChange={id => { select(id); choose(undefined); setCount(1); setError(""); state.clearError(); }} />}
            {spec && <div className="studio-specs" data-expanded={expanded}>
              <FilterMenu label={spec.ratio ? "宽高比" : "尺寸"} icon={<Ratio size={15} />} value={spec.size}
                options={[...new Set(specs.map(s => s.size))].map(value => ({ value, label: value.replace(/(\d)x(\d)/, "$1 × $2") }))}
                onChange={size => { choose(specs.find(s => s.size === size && s.quality === spec.quality) ?? specs.find(s => s.size === size)); setCount(1); }} />
              <FilterMenu label={spec.ratio ? "分辨率" : "质量"} value={spec.quality}
                options={specs.filter(s => s.size === spec.size).map(s => ({ value: s.quality, label: qualities[s.quality] ?? s.quality }))}
                onChange={quality => { choose(specs.find(s => s.quality === quality && s.size === spec.size)); setCount(1); }} />
              <FilterMenu label="张数" value={String(count)} icon={<Layers size={15} />}
                options={Array.from({ length: spec.max_count }, (_, i) => ({ value: String(i + 1), label: `${i + 1} 张` }))}
                onChange={value => setCount(Number(value))} />
            </div>}
            <button className="studio-submit" disabled={!quote?.credits || !prompt.trim() || state.blocked || !specification}
              onClick={() => void state.submit()}>
              {state.busy || (state.blocked ? "等待任务结果" : quote?.credits ?
                `确认${action} · 共 ${quote.credits} 积分` : specification && !quote?.error ? "正在计算费用…" : `确认${action}`)}
            </button>
          </div>
        </fieldset>
        {loading ? <p role="status">正在加载模型…</p> : !model && !error &&
          <p role="status">{choices.length ? `请选择支持${action}的模型。` : `暂无可用的${action}模型，请联系管理员。`}</p>}
        {excess > 0 && <p role="alert">请移除 {excess} 张参考图，或选择支持更多参考图的模型。</p>}
        {(error || state.error || quote?.error) && <p role="alert">{error || state.error || quote?.error}{" "}
          {quote?.error && <button onClick={state.retryQuote}>重新报价</button>}
          {!state.recover && (!model || state.error || quote?.error) && <button onClick={() => { state.clearError(); reload(n => n + 1); }}>刷新模型</button>}
        </p>}
        {state.recover && <button onClick={state.recover}>查询原任务</button>}
      </section>
    </div>
  </div>;
}
