import { useEffect, useRef, useState } from "react";
import { Canvas, FabricImage, FabricObject, IText, Rect, Ellipse, PencilBrush, Path, filters, util, type TMat2D } from "fabric";
import { Dialog } from "../../components/ui/dialog";
import { FileReaderSession } from "../resources/file-preview-access";
import { message } from "./use-studio-task";

type Props = {
  source: File | { id: string; name: string; version: number };
  account: string; close: () => void; canUse: boolean;
  save: (file: File, use: boolean) => Promise<void>;
};
const initial = { brightness: 0, contrast: 0, saturation: 0 };
const adjustments = { brightness: "亮度", contrast: "对比度", saturation: "饱和度" };
type Frame = { json: string; w: number; h: number; tone: typeof initial };

export default function ImageEditor({ source, account, close, save, canUse }: Props) {
  const [host, mount] = useState<HTMLDivElement | null>(null);
  const area = useRef<HTMLDivElement>(null);
  const canvas = useRef<Canvas | null>(null);
  const history = useRef<Frame[]>([]);
  const cursor = useRef(-1);
  const tone = useRef(initial);
  const crop = useRef<Rect | null>(null);
  const [tool, choose] = useState("选择");
  const [color, paint] = useState("#2266ee");
  const [width, size] = useState(8);
  const [alpha, opacity] = useState(100);
  const [font, family] = useState("sans-serif");
  const [zoom, scale] = useState(1);
  const [url, original] = useState("");
  const [compare, show] = useState(false);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [format, type] = useState("png");
  const [, refresh] = useState(0);
  const render = () => refresh(n => n + 1);
  const c = canvas.current;
  const active = c?.getActiveObject();

  function snapshot() {
    const scene = canvas.current!;
    const frame = { json: JSON.stringify(scene.toObject(["selectable", "evented", "globalCompositeOperation"])),
      w: scene.width, h: scene.height, tone: tone.current };
    if (history.current[cursor.current]?.json === frame.json && history.current[cursor.current]?.w === frame.w &&
        history.current[cursor.current]?.h === frame.h) return;
    history.current.splice(++cursor.current, Infinity, frame);
    render();
  }
  useEffect(() => {
    if (!host) return;
    const controller = new AbortController();
    const element = document.createElement("canvas");
    host.append(element);
    const scene = new Canvas(element, { enableRetinaScaling: false, selection: false, preserveObjectStacking: true });
    canvas.current = scene;
    let src = "";
    async function load() {
      const blob = source instanceof File ? source : await new FileReaderSession(
        { type: "resource", id: source.id, name: source.name }, account, controller.signal).read();
      controller.signal.throwIfAborted();
      if (!["image/png", "image/jpeg", "image/webp"].includes(blob.type)) throw Error("请选择 PNG、JPEG 或 WebP 图片");
      src = URL.createObjectURL(blob);
      const image = await FabricImage.fromURL(src, { signal: controller.signal });
      controller.signal.throwIfAborted();
      image.set({ selectable: false, evented: false });
      scene.setDimensions({ width: image.width, height: image.height });
      scene.add(image);
      size(Math.max(2, Math.round(image.width / 120)));
      original(src);
      snapshot();
      scene.on("object:modified", e => { if (e.target !== crop.current) snapshot(); });
      scene.on("path:created", snapshot);
      scene.on("selection:created", render);
      scene.on("selection:updated", render);
      scene.on("selection:cleared", render);
    }
    load().catch(e => { if (!controller.signal.aborted) fail(message(e)); });
    return () => { controller.abort(); URL.revokeObjectURL(src); void scene.dispose(); element.remove(); };
  }, [source, account, host]);

  useEffect(() => {
    if (!c || !url) return;
    const box = area.current!;
    function fit() {
      const factor = Math.min((box.clientWidth - 32) / c!.width, (box.clientHeight - 32) / c!.height) * zoom;
      c!.setDimensions({ width: `${Math.max(1, c!.width * factor)}px`, height: `${Math.max(1, c!.height * factor)}px` }, { cssOnly: true });
      c!.calcOffset();
    }
    const observer = new ResizeObserver(fit);
    observer.observe(box); fit();
    return () => observer.disconnect();
  }, [c, url, zoom, c?.width, c?.height, cursor.current]);

  useEffect(() => {
    if (!c) return;
    c.isDrawingMode = tool === "画笔";
    const brush = new PencilBrush(c);
    brush.width = width;
    brush.color = color + Math.round(alpha * 2.55).toString(16).padStart(2, "0");
    c.freeDrawingBrush = brush;
  }, [c, tool, color, width, alpha]);

  function select(next: string) {
    if (!c) return;
    c.uniformScaling = true;
    c.discardActiveObject();
    if (crop.current) c.remove(crop.current);
    crop.current = null;
    choose(next);
    c.requestRenderAll();
  }
  async function restore(index: number) {
    const frame = history.current[index];
    if (!c || !frame || busy) return;
    select("选择"); wait(true);
    try {
      await c.loadFromJSON(frame.json);
      c.setDimensions({ width: frame.w, height: frame.h });
      cursor.current = index; tone.current = frame.tone;
      c.requestRenderAll();
    } catch { fail("恢复失败，请重新打开图片"); }
    finally { wait(false); }
  }
  function transform(matrix: TMat2D, w: number, h: number) {
    select("选择");
    for (const obj of c!.getObjects()) {
      util.addTransformToObject(obj, matrix); obj.setCoords();
    }
    c!.setDimensions({ width: w, height: h });
    c!.requestRenderAll(); snapshot();
  }
  function region(ratio: number) {
    select("裁剪");
    const w = Math.floor(.85 * Math.min(c!.width, c!.height * (ratio || c!.width / c!.height)));
    const h = Math.floor(w / (ratio || c!.width / c!.height));
    const box = new Rect({ width: w, height: h, fill: "#ffffff22", stroke: "#2266ee", strokeWidth: 1,
      lockRotation: true, lockScalingFlip: true, excludeFromExport: true });
    box.setControlsVisibility({ mtr: false, mt: !ratio, mb: !ratio, ml: !ratio, mr: !ratio });
    c!.uniformScaling = !!ratio;
    crop.current = box;
    c!.add(box); c!.centerObject(box); c!.setActiveObject(box);
  }
  function trim() {
    const bounds = crop.current!.getBoundingRect();
    const x = Math.max(0, Math.round(bounds.left)), y = Math.max(0, Math.round(bounds.top));
    const w = Math.min(c!.width, Math.round(bounds.left + bounds.width)) - x;
    const h = Math.min(c!.height, Math.round(bounds.top + bounds.height)) - y;
    if (w < 1 || h < 1) return fail("请将选区移回图片内");
    transform([1, 0, 0, 1, -x, -y], w, h);
  }
  function add(kind: string) {
    select("选择");
    const w = c!.width / 4, h = c!.height / 5;
    const style = { fill: "transparent", stroke: color, strokeWidth: width, opacity: alpha / 100 };
    const obj = kind === "文字" ? new IText("双击编辑文字", { fontSize: Math.max(10, w / 5), fontFamily: font, fill: color })
      : kind === "矩形" ? new Rect({ ...style, width: w, height: h })
      : kind === "椭圆" ? new Ellipse({ ...style, rx: w / 2, ry: h / 2 })
      : new Path(`M 0 0 L ${w} 0` + (kind === "箭头" ? ` M ${w*.8} ${-w*.14} L ${w} 0 L ${w*.8} ${w*.14}` : ""), style);
    c!.add(obj); c!.centerObject(obj); c!.setActiveObject(obj);
    snapshot();
  }
  function update(obj: FabricObject, fields: Record<string, unknown>) {
    obj.set(fields); obj.setCoords(); c!.requestRenderAll(); snapshot();
  }
  function adjust(key: keyof typeof initial, value: number) {
    const image = c!.item(0) as FabricImage;
    const v = tone.current = { ...tone.current, [key]: value };
    image.filters = [new filters.Brightness({ brightness: v.brightness / 100 }),
      new filters.Contrast({ contrast: v.contrast / 100 }), new filters.Saturation({ saturation: v.saturation / 100 })];
    image.applyFilters(); c!.requestRenderAll(); snapshot();
  }
  useEffect(() => {
    if (!c || tool !== "橡皮擦") return;
    return c.on("mouse:down", ({ target }) => {
      if (target instanceof Path) {
        c.discardActiveObject(); c.remove(target); snapshot();
      }
    });
  }, [c, tool]);

  async function output(action: string) {
    if (!c || busy) return;
    wait(true); fail("");
    try {
      c.discardActiveObject();
      const out = c.toCanvasElement();
      if (format === "jpeg") {
        const context = out.getContext("2d")!;
        context.globalCompositeOperation = "destination-over";
        context.fillStyle = "white"; context.fillRect(0, 0, out.width, out.height);
      }
      const blob = await new Promise<Blob | null>(resolve => out.toBlob(resolve, `image/${format}`, .95));
      if (!blob) throw Error("图片导出失败，请缩小画布后重试");
      const file = new File([blob], `${source.name.replace(/\.[^.]+$/, "")}-编辑.${format}`, { type: blob.type });
      if (action === "下载") {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(file); a.download = file.name; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1500);
      } else await save(file, action === "用作参考图");
    } catch (e) { fail(message(e)); }
    finally { wait(false); }
  }
  const cropping = tool === "裁剪";
  const text = active instanceof IText ? active : null;
  return <Dialog fullScreen title="编辑图片" busy={busy}
    onClose={() => { if (cursor.current <= 0 || window.confirm("放弃本次编辑并返回工作台？")) close(); }}>
    {error && <div className="editor-error" role="alert">{error}</div>}
    <fieldset className="photo-editor" disabled={!url || busy} onKeyDown={e => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || text?.isEditing) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault(); void restore(cursor.current + (e.shiftKey ? 1 : -1));
      }
      if (e.key === "Delete" && active && !cropping && !busy) { c!.remove(active); snapshot(); }
    }}>
      <div className="editor-bar">
        <button disabled={cursor.current <= 0} onClick={() => restore(cursor.current - 1)}>撤销</button>
        <button disabled={cursor.current + 1 >= history.current.length} onClick={() => restore(cursor.current + 1)}>重做</button>
        <button aria-pressed={compare} onClick={() => show(!compare)}>{compare ? "返回编辑" : "对比原图"}</button>
        <select aria-label="导出格式" value={format} onChange={e => type(e.target.value)}>
          <option value="png">PNG</option><option value="jpeg">JPEG</option>
        </select>
        {["下载", "保存副本", ...(canUse ? ["用作参考图"] : [])].map(action =>
          <button key={action} disabled={cropping || compare} onClick={() => output(action)}>{action}</button>)}
      </div>
      <div className="editor-tools">
        {["选择", "裁剪", "旋转", "画笔", "橡皮擦", "文字", "形状", "调色"].map(name =>
          <button key={name} disabled={compare} aria-pressed={text ? name === "文字" : tool === name}
            onClick={() => name === "裁剪" ? region(0) : name === "文字" ? add(name) : select(name)}>{name}</button>)}
      </div>
      <div className="editor-stage" ref={area} aria-busy={busy} data-compare={compare}>
        <div ref={mount} hidden={compare} />
        {compare && <img src={url} alt="原图" />}
        {!url && !error && <span>打开图片中…</span>}
      </div>
      <fieldset className="editor-panel" disabled={compare}>
        <strong>{text ? "文字" : tool}</strong>
        {c && tool === "旋转" && <>
          <button onClick={() => transform([0, 1, -1, 0, c.height, 0], c.height, c.width)}>向右旋转</button>
          <button onClick={() => transform([0, -1, 1, 0, 0, c.width], c.height, c.width)}>向左旋转</button>
          <button onClick={() => transform([-1, 0, 0, 1, c.width, 0], c.width, c.height)}>水平翻转</button>
          <button onClick={() => transform([1, 0, 0, -1, 0, c.height], c.width, c.height)}>垂直翻转</button>
        </>}
        {cropping && <>
          {["自由", "1:1", "4:3", "16:9", "9:16"].map((name, i) =>
            <button key={name} onClick={() => region([0, 1, 4/3, 16/9, 9/16][i])}>{name}</button>)}
          <button onClick={trim}>应用裁剪</button><button onClick={() => select("选择")}>取消裁剪</button>
        </>}
        {tool === "形状" && ["矩形", "椭圆", "直线", "箭头"].map(name =>
          <button key={name} onClick={() => add(name)}>{name}</button>)}
        {tool === "橡皮擦" && <span>点按笔迹或线条，擦除整笔。</span>}
        {tool === "调色" && (Object.keys(initial) as (keyof typeof initial)[]).map(key =>
          <label key={key}>{adjustments[key]} {tone.current[key]}
            <input type="range" min="-100" max="100" value={tone.current[key]} onChange={e => adjust(key, +e.target.value)} /></label>)}
        {text && <>
          <input aria-label="文字内容" value={text.text} onChange={e => update(text, { text: e.target.value })} />
          <select aria-label="字体" value={text.fontFamily} onChange={e => { family(e.target.value); update(text, { fontFamily: e.target.value }); }}>
            <option value="sans-serif">黑体</option><option value="serif">宋体</option><option value="KaiTi, cursive">楷体</option>
          </select>
          <label>字号<input type="number" min={1} value={Math.round(text.fontSize)}
            onChange={e => update(text, { fontSize: Math.max(1, +e.target.value) })} /></label>
        </>}
        {!cropping && (active || tool === "画笔" || tool === "形状") && <>
          <label>颜色<input type="color" value={String(text?.fill || active?.stroke || color).slice(0, 7)}
            onChange={e => { paint(e.target.value); if (active) update(active, { [text ? "fill" : "stroke"]: e.target.value }); }} /></label>
          {!text && <label>粗细<input type="range" min="1" max="150" value={active?.strokeWidth ?? width}
            onChange={e => { size(+e.target.value); if (active) update(active, { strokeWidth: +e.target.value }); }} /></label>}
          <label>不透明度<input type="range" min="1" max="100" value={active ? active.opacity * 100 : alpha}
            onChange={e => { opacity(+e.target.value); if (active) update(active, { opacity: +e.target.value / 100 }); }} /></label>
        </>}
        {active && !cropping && <button onClick={() => { c!.remove(active); snapshot(); }}>删除对象</button>}
        {tool === "选择" && !active && <span>选择文字、形状或笔迹后可移动、缩放和旋转。</span>}
      </fieldset>
      <div className="editor-zoom">
        <span>{c?.width} × {c?.height}</span>
        <button aria-label="缩小" onClick={() => scale(Math.max(.25, zoom - .25))}>−</button>
        {Math.round(zoom * 100)}%
        <button aria-label="放大" onClick={() => scale(Math.min(5, zoom + .25))}>＋</button>
        <button onClick={() => scale(1)}>适应画布</button>
      </div>
    </fieldset>
  </Dialog>;
}
