import { Fragment, useEffect, useRef, useState } from "react";
import { Canvas, FabricImage, FabricObject, IText, Rect, Ellipse, PencilBrush, Path, filters, util, type TMat2D } from "fabric";
import { Dialog } from "../../components/ui/dialog";
import { FileReaderSession } from "../resources/file-preview-access";
import { message } from "./use-studio-task";

import { Brush, Check, ChevronDown, Circle, Columns2, Crop, Download, Ellipsis, Eraser, FlipHorizontal, FlipVertical,
  FolderOpen, ImagePlus, Maximize, Minus, Moon, MousePointer2, MoveRight, PanelRight, Plus, Redo2, RotateCcw,
  RotateCw, Save, Scan, Shapes, SlidersHorizontal, Square, Sun, Trash2, Type, Undo2 } from "lucide-react";
import { IconAction, Palette, Slider } from "./editor-controls";

const tools = [
  ["选择", MousePointer2, "V"], ["裁剪", Crop, "C"], ["旋转", RotateCw, "R"], ["画笔", Brush, "B"],
  ["橡皮擦", Eraser, "E"], ["文字", Type, "T"], ["形状", Shapes, "U"], ["调色", SlidersHorizontal, "A"],
] as const;
const shapes = [["矩形", Square], ["椭圆", Circle], ["直线", Minus], ["箭头", MoveRight]] as const;
const ratios = [["自由", 0], ["1:1", 1], ["4:3", 4/3], ["16:9", 16/9], ["9:16", 9/16]] as const;
const handles = { cornerColor: "#fff", cornerStrokeColor: "#333", borderColor: "#fff", transparentCorners: false };

type Props = {
  replace: (file: File) => void;
  source: File | { id: string; name: string; version: number };
  account: string; close: () => void; canUse: boolean;
  save: (file: File, use: boolean) => Promise<void>;
};
const initial = { brightness: 0, contrast: 0, saturation: 0 };
const adjustments = { brightness: "亮度", contrast: "对比度", saturation: "饱和度" };
type Frame = { json: string; w: number; h: number; tone: typeof initial };

function canDelete(target: FabricObject | undefined, crop: Rect | null): target is FabricObject {
  return !!target && target !== crop &&
    (target instanceof IText || target instanceof Rect || target instanceof Ellipse || target instanceof Path);
}

export default function ImageEditor({ source, account, close, save, canUse, replace }: Props) {
  const [host, mount] = useState<HTMLDivElement | null>(null);
  const area = useRef<HTMLDivElement>(null);
  const canvas = useRef<Canvas | null>(null);
  const history = useRef<Frame[]>([]);
  const cursor = useRef(-1);
  const tone = useRef(initial);
  const crop = useRef<Rect | null>(null);
  const [tool, choose] = useState("画笔");
  const [color, paint] = useState("#FFE4B5");
  const [width, size] = useState(12);
  const [alpha, opacity] = useState(92);
  const [smooth, smoothness] = useState(12);
  const [ratio, setRatio] = useState(0);
  const [panel, expand] = useState(true);
  const [dark, theme] = useState<boolean | undefined>(() => {
    const mode = localStorage.getItem("image-editor-theme");
    return mode === null ? undefined : mode === "dark";
  });
  const [mobile, setMobile] = useState(matchMedia("(max-width:760px)").matches);
  const more = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const query = matchMedia("(max-width:760px)");
    const change = () => setMobile(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  const [fitScale, fitTo] = useState(1);
  const picker = useRef<HTMLInputElement>(null);
  const held = useRef(false);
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
      scene.on("object:added", ({ target }) => {
        target.set(handles);
        // 新建和历史恢复的文字都在弹窗内接收输入，避免焦点被弹窗收回。
        if (target instanceof IText) target.hiddenTextareaContainer = host?.closest<HTMLElement>('[role="dialog"]');
      });
      scene.on("text:changed", render);
      original(src);
      snapshot();
      scene.on("object:modified", e => { if (e.target !== crop.current) snapshot(); });
      scene.on("path:created", ({ path }) => {
        path.set({ stroke: String(path.stroke).slice(0, 7), opacity: parseInt(String(path.stroke).slice(7), 16) / 255 });
        snapshot();
      });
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
      const style = getComputedStyle(box);
      const w = box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const h = box.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      const fitRatio = Math.max(.001, Math.min(w / c!.width, h / c!.height));
      fitTo(fitRatio);
      const factor = fitRatio * zoom;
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
    c.skipTargetFind = !["选择", "文字", "橡皮擦", "裁剪"].includes(tool);
    brush.decimate = smooth / 3;
    brush.width = width;
    brush.color = color + Math.round(alpha * 2.55).toString(16).padStart(2, "0");
    c.freeDrawingBrush = brush;
  }, [c, tool, color, width, alpha, smooth]);

  function select(next: string) {
    if (!c) return;
    c.uniformScaling = true;
    c.discardActiveObject();
    if (crop.current) c.remove(crop.current);
    crop.current = null;
    choose(next);
    c.requestRenderAll();
  }
  async function restore(step: -1 | 1) {
    if (text?.isEditing) text.exitEditing();
    const index = cursor.current + step;
    const frame = history.current[index];
    if (!c || !frame || busy) return;
    select(tool === "裁剪" ? "选择" : tool); wait(true);
    try {
      await c.loadFromJSON(frame.json);
      c.setDimensions({ width: frame.w, height: frame.h });
      cursor.current = index; tone.current = frame.tone;
      c.requestRenderAll();
    } catch { fail("恢复失败，请重新打开图片"); }
    finally { wait(false); }
  }
  function transform(matrix: TMat2D, w: number, h: number) {
    scale(1);
    for (const obj of c!.getObjects()) {
      util.addTransformToObject(obj, matrix); obj.setCoords();
    }
    c!.setDimensions({ width: w, height: h });
    c!.requestRenderAll(); snapshot();
  }
  function region(ratio: number) {
    select("裁剪"); setRatio(ratio);
    const w = Math.floor(.85 * Math.min(c!.width, c!.height * (ratio || c!.width / c!.height)));
    const h = Math.floor(w / (ratio || c!.width / c!.height));
    const box = new Rect({ width: w, height: h, fill: "#ffffff22", stroke: "#fff", strokeWidth: 1,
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
    select("选择"); fail("");
    transform([1, 0, 0, 1, -x, -y], w, h);
  }
  function add(kind: string) {
    select(kind === "文字" ? "文字" : "选择");
    const w = c!.width / 4, h = c!.height / 5;
    const style = { fill: "transparent", stroke: color, strokeWidth: width, opacity: alpha / 100 };
    const obj = kind === "文字" ? new IText("双击编辑文字", { fontSize: Math.max(10, w / 5), fontFamily: "sans-serif", fill: color })
      : kind === "矩形" ? new Rect({ ...style, width: w, height: h })
      : kind === "椭圆" ? new Ellipse({ ...style, rx: w / 2, ry: h / 2 })
      : new Path(`M 0 0 L ${w} 0` + (kind === "箭头" ? ` M ${w*.8} ${-w*.14} L ${w} 0 L ${w*.8} ${w*.14}` : ""), style);
    c!.add(obj); c!.centerObject(obj); c!.setActiveObject(obj);
    snapshot();
  }
  function update(obj: FabricObject, fields: Record<string, unknown>) {
    obj.set(fields); obj.setCoords(); c!.requestRenderAll(); render();
  }
  function adjust(v: typeof initial) {
    const image = c!.item(0) as FabricImage;
    tone.current = v;
    image.filters = [new filters.Brightness({ brightness: v.brightness / 100 }),
      new filters.Contrast({ contrast: v.contrast / 100 }), new filters.Saturation({ saturation: v.saturation / 100 })];
    image.applyFilters(); c!.requestRenderAll(); render();
  }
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
  const editable = !cropping && tool !== "橡皮擦" && canDelete(active, crop.current) ? active : undefined;
  const blocked = !url || busy || compare;
  function dismiss() {
    if (more.current?.matches(":popover-open")) more.current.hidePopover();
    else if (compare) show(false);
    else if (cropping) select("选择");
    else if (cursor.current <= 0 || window.confirm("放弃本次编辑并返回工作台？")) close();
  }
  function activate(name: string) {
    expand(true);
    if (name === "裁剪") region(0);
    else if (name === "文字") add(name);
    else select(name);
  }
  function remove(target = c?.getActiveObject()) {
    if (!c || blocked || cropping || !canDelete(target, crop.current)) return;
    c.discardActiveObject(); c.remove(target); snapshot();
    if (tool === "文字") select("选择");
  }
  useEffect(() => {
    if (!c || tool !== "橡皮擦" || blocked) return;
    return c.on("mouse:down", ({ target }) => { if (target) remove(target); });
  }, [c, tool, blocked]);
  useEffect(() => {
    function release() {
      if (held.current) { show(false); held.current = false; }
    }
    function keydown(e: KeyboardEvent) {
      if (busy || !url || e.isComposing || text?.isEditing || e.altKey) return;
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.matches("input,textarea,select,summary"))) return;
      const key = e.key.toUpperCase();
      if (compare) return;
      if (e.ctrlKey || e.metaKey) {
        if (key === "Z") { e.preventDefault(); void restore(e.shiftKey ? 1 : -1); }
        return;
      }
      if (key === " " && !e.repeat && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault(); held.current = true; show(true);
      }
      const match = tools.find(([, , shortcut]) => shortcut === key);
      if (match && !e.repeat) activate(match[0]);
      if (key === "DELETE" || key === "DEL") {
        if (!e.repeat && !cropping && canDelete(c?.getActiveObject(), crop.current)) {
          e.preventDefault();
          remove();
        }
      }
    }
    function finishText(e: KeyboardEvent) {
      if (e.key !== "Escape" || busy || compare || (!text && tool !== "文字") ||
          more.current?.matches(":popover-open") || !(e.target instanceof HTMLElement) ||
          e.target.matches("select,input:not([aria-label='文字内容'])")) return;
      // 先退出文字工具；输入法候选仍由输入法处理。
      e.stopPropagation();
      if (e.isComposing) return;
      e.preventDefault();
      area.current?.focus({ preventScroll: true });
      if (text?.isEditing) text.exitEditing();
      choose("选择");
      c?.requestRenderAll();
    }
    const keyup = (e: KeyboardEvent) => { if (e.key === " ") release(); };
    window.addEventListener("keydown", finishText, true);
    window.addEventListener("keydown", keydown);
    window.addEventListener("keyup", keyup);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", finishText, true);
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("keyup", keyup);
      window.removeEventListener("blur", release);
    };
  });
  const toggleTheme = () => {
    const next = !(dark ?? matchMedia("(prefers-color-scheme: dark)").matches);
    theme(next);
    localStorage.setItem("image-editor-theme", next ? "dark" : "light");
  };
  const openFile = <IconAction icon={FolderOpen} label="打开本地图片" onClick={() => picker.current?.click()}>{mobile && "打开本地图片"}</IconAction>;
  const settings = <>
    <IconAction icon={Sun} label="切换明暗" onClick={toggleTheme}><Moon size={18}/>{mobile && "切换明暗"}</IconAction>
    <IconAction icon={PanelRight} label="属性面板" aria-expanded={panel} onClick={() => expand(!panel)}>{mobile && (panel ? "收起属性面板" : "展开属性面板")}</IconAction>
    {!mobile && <i />}
    <label>{mobile && "导出格式"}<select aria-label="导出格式" value={format} onChange={e => type(e.target.value)}>
      <option value="png">PNG</option><option value="jpeg">JPEG</option>
    </select></label>
  </>;
  const bar = <fieldset className="editor-bar" disabled={busy} data-dark={dark}>
    <input ref={picker} type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={e => {
      const file = e.target.files?.[0]; e.target.value = "";
      if (file && (cursor.current <= 0 || window.confirm("放弃未保存的修改，打开新图片？"))) replace(file);
    }} />
    {!mobile && openFile}
    <b title={source.name}>{source.name}</b><small>{c?.width} × {c?.height}</small><i />
    <IconAction icon={Undo2} label="撤销" shortcut="Ctrl Z" disabled={blocked || cursor.current <= 0} onClick={() => restore(-1)} />
    <IconAction icon={Redo2} label="重做" shortcut="Ctrl Shift Z" disabled={blocked || cursor.current + 1 >= history.current.length} onClick={() => restore(1)} />
    <IconAction icon={Columns2} label={compare ? "返回编辑" : "对比原图"} shortcut="空格" disabled={!url} aria-pressed={compare}
      onClick={() => show(!compare)}><span>{compare ? "返回编辑" : "对比原图"}</span></IconAction>
    <div className="editor-space" />
    {mobile ? <>
      <button aria-label="更多" popoverTarget="editor-more"><Ellipsis /></button>
      <div id="editor-more" ref={more} popover="auto" onClick={e => {
        if ((e.target as HTMLElement).closest("button")) more.current?.hidePopover();
      }}>{openFile}{settings}</div>
    </> : settings}
    <IconAction icon={Download} label="下载" disabled={blocked || cropping} onClick={() => output("下载")} />
    {canUse && <IconAction icon={ImagePlus} label="用作参考图" disabled={blocked || cropping} onClick={() => output("用作参考图")}><span>用作参考图</span></IconAction>}
    <IconAction className="editor-save" icon={Save} label="保存副本" disabled={blocked || cropping} onClick={() => output("保存副本")}><span>保存副本</span></IconAction>
  </fieldset>;
  return <Dialog fullScreen title="编辑图片" busy={busy} headerActions={bar} restoreFocusSelector="#studio-edit"
    onClose={dismiss}>
    {error && <div className="editor-error" role="alert">{error}</div>}
    <fieldset className="photo-editor" disabled={blocked} data-panel={panel}>
      <div className="editor-tools">
        {tools.map(([name, Icon, key], i) => <Fragment key={name}>
          {(i === 3 || i === 7) && <i />}
          <IconAction icon={Icon} label={name} shortcut={key} side="right" aria-pressed={tool === name}
            onClick={() => activate(name)} />
        </Fragment>)}
      </div>
      <div className="editor-stage" ref={area} aria-busy={busy} onPointerDown={() => {
        if (!text?.isEditing) area.current?.focus({preventScroll:true});
      }} tabIndex={0}>
        <div ref={mount} hidden={compare} />
        {compare && <img src={url} alt="原图" />}
        {!url && !error && <span>打开图片中…</span>}
      </div>
      <fieldset className="editor-panel" hidden={!panel}
        data-stable={tool === "文字" || (tool === "选择" && (c?.size() ?? 0) > 1)} onFocus={() => {
        if (text?.isEditing) text.exitEditing();
      }}>
        <strong>{text ? "文字" : tool}</strong>
        {c && tool === "旋转" && <div className="editor-actions">
          <button aria-label="向左旋转" onClick={() => transform([0, -1, 1, 0, 0, c.width], c.height, c.width)}><RotateCcw/>向左</button>
          <button aria-label="向右旋转" onClick={() => transform([0, 1, -1, 0, c.height, 0], c.height, c.width)}><RotateCw/>向右</button>
          <button onClick={() => transform([-1, 0, 0, 1, c.width, 0], c.width, c.height)}><FlipHorizontal/>水平翻转</button>
          <button onClick={() => transform([1, 0, 0, -1, 0, c.height], c.width, c.height)}><FlipVertical/>垂直翻转</button>
        </div>}
        {cropping && <div className="editor-actions">
          {ratios.map(([name, r]) => <button key={name} aria-pressed={ratio === r} onClick={() => region(r)}>{name}</button>)}
          <button onClick={() => select("选择")}>取消裁剪</button><button onClick={trim}><Check/>应用裁剪</button>
        </div>}
        {tool === "形状" && <div className="editor-actions">{shapes.map(([name, Icon]) =>
          <button key={name} onClick={() => add(name)}><Icon/>{name}</button>)}</div>}
        {tool === "橡皮擦" && <p>点击文字、形状或笔迹，擦除整个对象。</p>}
        {tool === "调色" && <>
          <button onClick={() => { adjust(initial); snapshot(); }}><RotateCcw/>重置调色</button>
          {(Object.keys(initial) as (keyof typeof initial)[]).map(key =>
            <Slider key={key} label={adjustments[key]} min={-100} max={100} value={tone.current[key]}
              change={v => adjust({ ...tone.current, [key]: v })} commit={snapshot} />)}
        </>}
        {text && <>
          <input type="text" aria-label="文字内容" value={text.text}
            onChange={e => update(text, { text: e.target.value })} onBlur={snapshot}
            onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) area.current?.focus({ preventScroll:true }); }} />
          <label className="editor-row">字体<select value={text.fontFamily} onChange={e => { update(text, { fontFamily: e.target.value }); snapshot(); }}>
            <option value="sans-serif">黑体</option><option value="serif">宋体</option><option value="KaiTi, cursive">楷体</option>
          </select></label>
          <Slider label="字号" min={1} max={360} value={Math.round(text.fontSize)} unit="px" change={v => update(text, { fontSize: v })} commit={snapshot} />
        </>}
        {(editable || tool === "画笔" || tool === "形状") && <>
          <Palette value={String(text?.fill || editable?.stroke || color).slice(0,7)} change={v => {
            paint(v); if (editable) { update(editable, { [text ? "fill" : "stroke"]: v }); snapshot(); }
          }} />
          {!text && <Slider label="粗细" min={1} max={150} unit="px" value={Math.round(editable?.strokeWidth ?? width)}
            change={v => { size(v); if (editable) update(editable, { strokeWidth: v }); }} commit={editable ? snapshot : undefined} />}
          <Slider label="不透明度" min={1} max={100} unit="%" value={editable ? Math.round(editable.opacity * 100) : alpha}
            change={v => { opacity(v); if (editable) update(editable, { opacity: v / 100 }); }} commit={editable ? snapshot : undefined} />
        </>}
        {tool === "画笔" && <details open={!mobile}>
          <summary>笔刷设置<ChevronDown size={14}/></summary>
          <svg viewBox="0 0 220 70" aria-label="笔迹预览"><path d="M18 47 C54 38 111 -12 100 25 S50 76 111 46 S178 16 202 23"
            strokeLinecap="round" fill="none" stroke={color} strokeWidth={Math.min(35,width*.52)} opacity={alpha/100}/></svg>
          <Slider label="平滑" min={0} max={100} unit="%" value={smooth} change={smoothness} />
        </details>}
        {editable && <button onClick={() => remove()}><Trash2/>删除对象</button>}
        {tool === "选择" && !active && <p>点选画布上的笔迹、文字或形状。</p>}
        {tool === "文字" && !active && <button onClick={() => add("文字")}><Type/>添加文字</button>}
      </fieldset>
      <div className="editor-zoom">
        <IconAction icon={Minus} label="缩小" side="top" disabled={zoom <= Math.min(.2,1/fitScale)} onClick={() => scale(zoom / 1.2)} />
        <button title="实际大小" onClick={() => scale(1 / fitScale)}>{Math.round(zoom * fitScale * 100)}%</button>
        <IconAction icon={Plus} label="放大" side="top" disabled={zoom >= Math.max(12,1/fitScale)} onClick={() => scale(zoom * 1.2)} /><i />
        <IconAction icon={Scan} label="适应画布" side="top" onClick={() => scale(1)} />
        {document.fullscreenEnabled && <IconAction icon={Maximize} label="全屏" side="top" onClick={() => {
          void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => fail("无法切换全屏"));
        }} />}
      </div>
    </fieldset>
  </Dialog>;
}
