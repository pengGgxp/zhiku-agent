import { useEffect, useRef, useState } from "react";
import { ArrowLeft, AudioLines, Star, Download, Play, Pause, SlidersHorizontal, Check, Search, Plus, MessageCirclePlus } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { ChoiceMenu } from "../../components/ui/choice-menu";
import { API_URL, request } from "../../lib/http/api";
import { audioMeters } from "../models/unified-types";
import { VoiceAssist } from "./voice-assist";
import { Reference, Recording, Ribbon } from "./reference";
import { stageWork } from "../workspace/work-reference";
import "./studio.css";

type Voice = {
  voice_id: string;
  name: string;
  kind: "preset" | "clone" | "design";
  favorite: boolean;
  sample?: string;
  dialogue?: boolean;
  description?: string;
  models: Record<string, string>;
  rate: number;
  pitch: number;
};
type Model = {
  id: string;
  name: string;
  instant: boolean;
  design: boolean;
  prices: Record<string, { specs: { key: string; unit_size: number; credits_per_unit: string }[] }>;
};
export type Library = { models: Model[]; voices: Voice[]; dialogues?: (Pick<Model,"id"|"prices"> & {max_references:number})[] };
export function speechPrice(model?: Pick<Model,"prices">) {
  return model?.prices.speech_synthesis?.specs
    .map(s => `${audioMeters[s.key]} ${s.credits_per_unit} 积分 / ${s.unit_size}`).join(" · ");
}
export type Task = {
  task_id: string;
  work_id: string;
  status: string;
  error?: string;
  download_url?: string;
  terminal: boolean;
  credits?: string;
  request: { model_id?: string; capability: string; text: string; parameters: { description?: string; voice_id?: string } };
};
type Work = { work_id: string; title: string };
const labels = { preset: "预设", clone: "复刻", design: "设计" };
const example = "风穿过树梢，远处的灯火一盏接一盏亮了起来。";
export function post<T>(path: string, data: object, key?: string) {
  return request<T>(`/audio/${path}`, {
    method: "POST",
    body: JSON.stringify(data),
    headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
  });
}

type Picker = {
  script?: string;
  dialogue?: { role:string; count:number; used:Map<string,string> };
  anchor?: HTMLElement;
  onAssist?: (voice: Voice) => void;
  standalone?: boolean;
  current: string;
  onPick: (voice: Voice | undefined, library: Library) => void;
  onClose: () => void;
};
export function voiceArt(id: string) {
  const seed = Array.from(id).reduce((a,b) => (a*31+b.charCodeAt(0))%6,0);
  return { backgroundImage: `url(/audio-art/art-${seed+3}.webp)` };
}

export function voiceSettings(v?: Voice, models: Model[] = [], preferred?: string | null) {
  const available = models.filter(m => v?.models[m.id] && v.models[m.id] !== "register");
  const model = available.find(m => m.id === preferred) ?? available[0];
  return { voice_id: v?.voice_id ?? "", model_id: model?.id ?? null, rate: v?.rate ?? 1, pitch: model?.instant ? 1 : v?.pitch ?? 1 };
}

export function AudioStudio({ account, picker }: { account: string; picker?: Picker }) {
  const [browse, setBrowse] = useState(!!picker);
  const [query,setQuery] = useState("");
  const [category,setCategory] = useState(0);
  const standalone = picker?.standalone;
  function voiceAssist(v: Voice) {
    return picker?.onAssist && <button className="au-assist" title="Agent 协助" aria-label={`Agent 协助：${v.name}`}
      onClick={()=>picker.onAssist?.(v)}><MessageCirclePlus size={16}/></button>;
  }
  const player = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState("");
  const [library, setLibrary] = useState<Library>({ models: [], voices: [] });
  const [history, setHistory] = useState<Work[]>([]);
  const [selected, setSelected] = useState("");
  const [filter, setFilter] = useState("");
  const [tab, setTab] = useState("配音");
  const design = tab === "声音设计";
  const room = !browse && (tab === "声音复刻" || !!picker && design);
  const roomRef = useRef<HTMLDivElement>(null);
  const [cloneLocked,setCloneLocked] = useState(false);
  const [suggestion,setSuggestion] = useState<string>();
  const [sampleName,setSampleName] = useState("");
  const [script] = useState(()=>Array.from(picker?.script?.trim() || "").slice(0,100).join(""));
  const panel = useRef<HTMLDivElement>(null);
  const libraryTrigger = useRef("");
  const modal = !!picker && !room && !(standalone && browse);
  const focusTarget = browse ? ".au-search input" : "textarea";
  useEffect(() => {
    if (browse && libraryTrigger.current) {
      panel.current?.querySelector<HTMLElement>(`[data-voice-source="${CSS.escape(libraryTrigger.current)}"]`)?.focus();
      libraryTrigger.current = "";
    } else if (modal) panel.current?.querySelector<HTMLElement>(focusTarget)?.focus({preventScroll:true});
  }, [modal, focusTarget, browse]);
  const [text, setText] = useState("");
  const [description, setDescription] = useState("");
  const [preview, setPreview] = useState(example);
  const [name, setName] = useState("");
  const [rate, setRate] = useState(1);
  const [pitch, setPitch] = useState(1);
  const [task, setTask] = useState<Task>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const last = useRef({ body: "", key: "" });
  const [lastDesign,setLastDesign] = useState<Task>();
  const [lastClone,setLastClone] = useState<Task>();
  useEffect(()=>{
    if(task?.terminal) (task.request.capability==="voice_design"?setLastDesign:setLastClone)(task);
  },[task]);
  const revealSample = useRef(false);
  useEffect(() => {
    if (!revealSample.current || !task?.terminal) return;
    revealSample.current = false;
    panel.current?.querySelector<HTMLElement>(".au-design section")?.scrollIntoView({block:"nearest"});
  }, [task]);
  const voice = library.voices.find((v) => v.voice_id === selected);
  const choices = library.models.filter((m) => (design ? m.design : !voice || voice.models[m.id]));
  const model = choices.find((m) => m.id === filter) ?? choices[0];
  const method = model && voice?.models[model.id];
  const cap = design ? "voice_design" : method === "register" ? "voice_cloning" : "speech_synthesis";
  const storageKey = picker ? `voice-library:${account}` : `audio:${account}`;
  const libraryPreview = useRef<string | undefined>(undefined);
  const running = !!task && !task.terminal;
  const disabled = busy || running;
  function select(v: Voice) {
    setSelected(v.voice_id);
    setName("");
    setRate(v.rate);
    setPitch(v.pitch);
    if (!v.models[filter]) setFilter("");
  }
  async function refresh(key?: string) {
    const [data, works] = await Promise.all([
      request<Library>("/audio/voices"),
      picker ? { items: [] } : request<{ items: Work[] }>("/audio/works"),
    ]);
    setLibrary(data);
    setHistory(works.items);
    setLoaded(true);
    const next = data.voices.find((v) => v.voice_id === key);
    if (next) select(next);
    return data;
  }
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void act(async () => {
      let draft;
      try {
        draft = JSON.parse(localStorage.getItem(storageKey) || "{}");
      } catch {
        draft = {};
      }
      setText(draft.text ?? (picker ? example : ""));
      setDescription(draft.description ?? "");
      libraryPreview.current=draft.preview;
      setPreview(script || draft.preview || "海边的灯塔亮了。沿着这条小路走，就能听见潮水的声音。");
      await refresh(draft.selected);
      const id = (!picker && new URLSearchParams(location.search).get("task")) || draft.task;
      if (id) setTask(await request<Task>(`/audio/tasks/${encodeURIComponent(id)}`));
    });
  }, [account]);
  useEffect(() => {
    try {
      if (loaded)
        localStorage.setItem(
          storageKey,
          JSON.stringify({ text, description, preview:script ? libraryPreview.current : preview, selected, task: task?.task_id }),
        );
    } catch {
      /* 存储不可用时仍可在当前页面创作。 */
    }
  }, [loaded, text, description, preview, selected, task, storageKey]);
  useEffect(() => {
    if (!task || task.terminal) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await request<Task>(`/audio/tasks/${task.task_id}`);
        if (stopped) return;
        setTask(result);
        if (result.terminal) await refresh();
      } catch (e) {
        if (!stopped) {
          setError((e as Error).message);
          timer = setTimeout(poll, 4000);
        }
      }
    };
    timer = setTimeout(poll, 1200);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [task]);
  async function save(dataForSave: object) {
    const item = await post<{ voice_id: string }>("voices", dataForSave);
    const data = await refresh(item.voice_id);
    if ((dataForSave as {action:string}).action === "save_design") {
      setTask(undefined); setLastDesign(undefined); setSampleName(""); setSuggestion(undefined);
    }
    setTab("配音");
    setFilter("");
    const created = data.voices.find(v => v.voice_id === item.voice_id);
    if (picker && created && !standalone && ["save_design","reference"].includes((dataForSave as {action:string}).action)) {
      if (picker.dialogue ? created.dialogue : voiceSettings(created,data.models).model_id) picker.onPick(created,data);
      else setBrowse(false);
    } else if (picker) { setBrowse(true);setQuery("");setCategory(0); }
  }
  function generate(script: string) {
    if (!model) return;
    void act(async () => {
      const body = {
        operation: "generate",
        model_id: model.id,
        capability: cap,
        title: cap === "voice_cloning" ? `适配 · ${voice?.name}` : script.trim().slice(0, 42),
        text: cap === "voice_cloning" ? "" : script,
        parameters: design ? { description } : { voice_id: selected, rate, pitch: model.instant ? 1 : pitch },
      };
      const signature = JSON.stringify(body);
      if (last.current.body !== signature) last.current = { body: signature, key: crypto.randomUUID() };
      const result = await post<Task>("tasks", body, last.current.key);
      revealSample.current = design;
      last.current.body = "";
      setTask(result);
      if (result.terminal) await refresh();
    });
  }
  const list = library.voices
    .filter(v => !picker?.dialogue || v.dialogue)
    .filter((v) => !filter || v.models[filter])
    .filter(v => [true,v.kind!=="preset",v.favorite,v.kind==="preset"][category]
      && `${v.name} ${v.description??""}`.toLowerCase().includes(query.toLowerCase().trim()))
    .sort((a, b) => Number(b.favorite) - Number(a.favorite));
  function manage(v: Voice) {
    select(v);setTab("配音");setBrowse(false);setPlaying("");
  }
  function listen(v: Voice) {
    if (!v.sample) return manage(v);
    const audio = player.current!;
    if (playing === v.voice_id) { audio.pause(); return; }
    audio.src = API_URL + v.sample;
    void audio.play().then(() => setPlaying(v.voice_id)).catch(e => {
      if (e.name !== "AbortError") setError("样音暂时无法播放");
    });
  }
  function begin(t: string) {
    player.current?.pause();
    setTab(t); setFilter(""); setBrowse(false); setPlaying("");
  }
  const mine = library.voices.filter(v=>v.kind!=="preset");
  function back() {
    setTab("配音"); setBrowse(!!picker); setError(""); setFilter(""); setSuggestion(undefined);
  }
  useEffect(()=>{
    if (!room || !standalone || cloneLocked || busy) return;
    function escape(e:KeyboardEvent) {
      if(e.key==="Escape" && !e.defaultPrevented && !document.querySelector('[role="dialog"],dialog[open],:popover-open')) back();
    }
    document.addEventListener("keydown",escape,true);
    return ()=>document.removeEventListener("keydown",escape,true);
  },[room,standalone,cloneLocked,busy]);
  const create = <button data-voice-source="create" disabled={!loaded || busy} className={standalone?"au-primary":""}
    onClick={()=>{libraryTrigger.current="create";begin("声音复刻");}}><Plus size={17}/>创建声音</button>;
  const visibleTask = design && task?.request.capability!=="voice_design" ? lastDesign : task;
  function content(background = false) {
    const task = visibleTask;
    const stale = picker && design && task?.download_url && (task.request.text!==preview ||
      task.request.parameters.description!==description || task.request.model_id && task.request.model_id!==model?.id);
    return (
    <div ref={background ? undefined : panel} className={picker ? "au-picker" : "workspace-body au-studio"}>
      <div className="au-layout">
        {!browse && !background && <main className={design ? "au-design" : undefined}>
          {picker ? design ? null : <div className="au-row">
            <button disabled={busy} onClick={() => { setBrowse(true); setFilter(""); }}><ArrowLeft size={16}/>返回</button>
            {tab === "配音" && <strong>{voice?.name}</strong>}
          </div> : <nav className="au-row" aria-label="创作方式">
            {["配音", "声音复刻", "声音设计"].map((t) => (
              <button
                key={t}
                aria-pressed={tab === t}
                onClick={() => {
                  setTab(t);
                  setFilter("");
                  setName("");
                }}
              >
                {t}
              </button>
            ))}
          </nav>}
              {design && <>
                <textarea aria-label="声音描述" value={description} rows={2} maxLength={500}
                  onChange={e=>setDescription(e.target.value)} placeholder="例如：温暖的中年男声，语气松弛，像在读一封家书"/>
                <div className="au-tags">{["温暖松弛","低沉","有颗粒感","娓娓道来"].map(tag=>{
                  const parts=description.split("，");
                  const selected=parts.includes(tag);
                  const next=selected?parts.filter(p=>p!==tag).join("，"):description+(description && !description.endsWith("，")?"，":"")+tag;
                  return <button key={tag} aria-pressed={selected} disabled={next.length>500}
                    onClick={()=>setDescription(next)}>{selected?<Check size={14}/>:<Plus size={14}/>}{tag}</button>;
                })}</div>
              </>}
              <label>
                {design ? "试读文案" : picker ? "试听文案" : "配音文稿"}
                <textarea
                  rows={design ? 2 : picker ? 3 : 7}
                  maxLength={50000}
                  value={design ? preview : text}
                  onChange={(e) => (design ? setPreview : setText)(e.target.value)}
                  placeholder="写下想让声音读出来的话…"
                />
              </label>
              {(!design || choices.length !== 1) && <div className="au-row">
                {!design && !picker && <strong>{voice?.name || "先从声音库选择声音"}</strong>}
                {choices.length ? <ChoiceMenu label="配音模型" width={300} triggerClass="au-model"
                  value={model?.id ?? ""} onChange={setFilter}
                  options={choices.map(m => ({ value: m.id, label: m.name }))}/> : <small>{design?"声音设计暂未开通":"暂无兼容模型"}</small>}
              </div>}
              {!design && voice && (
                <>
                  <div className="au-row">
                    {[
                      ["语速", rate, setRate],
                      ["音调", pitch, setPitch],
                    ].map(([title, value, set], i) =>
                      i && model?.instant ? null : (
                        <label key={String(title)}>
                          {String(title)} · {Number(value).toFixed(1)}
                          <input
                            type="range"
                            min="0.5"
                            max="2"
                            step="0.1"
                            value={Number(value)}
                            onChange={(e) => (set as typeof setRate)(Number(e.target.value))}
                          />
                        </label>
                      ),
                    )}
                  </div>
                  <details>
                    <summary>管理声音</summary>
                    <div className="au-row">
                      <input
                        aria-label="声音名称"
                        value={name}
                        maxLength={80}
                        placeholder="新名称"
                        onChange={(e) => setName(e.target.value)}
                      />
                      <button
                        disabled={busy || !name.trim()}
                        onClick={() => void act(() => save({ action: "rename", name, voice_id: selected }))}
                      >
                        重命名
                      </button>
                      <button
                        disabled={busy || !name.trim()}
                        onClick={() =>
                          void act(() =>
                            save({
                              action: "copy",
                              name,
                              voice_id: selected,
                              rate,
                              pitch: model?.instant ? 1 : pitch,
                            }),
                          )
                        }
                      >
                        调整后另存
                      </button>
                    </div>
                  </details>
                  {voice.description && (
                    <button
                      onClick={() => {
                        setDescription(voice.description!);
                        setTab("声音设计");
                        setFilter("");
                      }}
                    >
                      沿用描述设计新声音
                    </button>
                  )}
                </>
              )}
              <div className="au-row">
              <p>
                {model?.prices[cap]?.specs
                  .map((s) => `${audioMeters[s.key]} ${s.credits_per_unit} 积分 / ${s.unit_size}`)
                  .join(" · ")}
              </p>
              {cap === "voice_cloning" && <p>首次使用需在此模型注册声音，注册后再生成配音。</p>}

                {!picker && !design && method && method !== "register" && (
                  <button disabled={disabled} onClick={() => generate(example)}>
                    生成试听
                  </button>
                )}
                <button
                  className="au-primary"
                  disabled={
                    disabled ||
                    !model ||
                    (design
                      ? !description.trim() || !preview.trim()
                      : !method || (method !== "register" && !text.trim()))
                  }
                  onClick={() => generate(design ? preview : text)}
                >
                  <AudioLines size={17} />
                  {design ? running ? "正在生成…" : task?.download_url ? "重新生成" : "生成样音" : method === "register" ? "注册声音" : picker ? "生成试听" : "生成配音"}
                </button>
              </div>
          {error && <p role="alert">{error}</p>}
          {task && (!picker || design === (task.request.capability === "voice_design")) && tab!=="声音复刻" && (
            <section aria-live="polite">
              <h3>
                {task.error ||
                  (running
                    ? "正在处理…"
                    : task.status === "cancelled"
                      ? "已取消"
                      : task.request.capability === "voice_cloning"
                        ? "声音已注册"
                        : design ? "试听样音" : "试听结果")}
              </h3>
              {!picker && task.work_id && <button type="button" disabled={disabled} onClick={() => void act(async () => {
                const work = await request<Work & { version: number }>(`/audio/works/${encodeURIComponent(task.work_id)}`);
                location.assign(stageWork(account, { label: `${work.title} · 音频任务`, reference: {
                  kind: "audio", work_id: work.work_id, version: work.version, task_id: task.task_id,
                } }));
              })}>Agent 协助</button>}
              {task.download_url && (
                <>
                  {(!design || task.request.text !== preview) && <p>{task.request.text}</p>}
                  {design && picker ? <>
                    <Recording label="" url={task.download_url}/>
                    {stale && <div className="au-row"><small role="status">当前设置与样音不同，请重新生成或恢复原设置。</small>
                      <button disabled={disabled} onClick={()=>{
                        setDescription(task.request.parameters.description ?? "");setPreview(task.request.text);setFilter(task.request.model_id ?? "");
                      }}>恢复样音设置</button></div>}
                  </> : <div className="au-row">
                    <audio controls preload="none" src={`${API_URL}${task.download_url}?inline=true`} />
                    <a href={API_URL + task.download_url}>
                      <Download size={16} /> 下载
                    </a>
                    {task.credits && <small>{task.credits} 积分</small>}
                  </div>}
                  {task.request.capability === "voice_design" && (
                    <form key={task.task_id}
                      className="au-row"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if(stale || disabled || !sampleName.trim())return;
                        const value = sampleName.trim();
                        void act(() => save({ action: "save_design", task_id: task.task_id, name: value }));
                      }}
                    >
                      <Ribbon cover/>
                      <input value={sampleName} onChange={e=>setSampleName(e.target.value)}
                        name="title"
                        aria-label="新声音名称"
                        required
                        maxLength={80}
                        placeholder="为样音命名"
                      />
                      <button className="au-primary" disabled={disabled || !!stale || !sampleName.trim()}><Check size={16}/>{picker&&!standalone?"保存并选用":"保存到声音库"}</button>
                    </form>
                  )}
                </>
              )}
              {["queued", "failed", "save_failed"].includes(task.status) && (
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(async () =>
                      setTask(
                        await post<Task>("tasks/control", {
                          task_id: task.task_id,
                          action: running ? "cancel" : "retry",
                        }),
                      ),
                    )
                  }
                >
                  {running ? "取消排队" : "重试"}
                </button>
              )}
              {task.status === "uncertain" &&
                (task.request.capability === "voice_cloning" ? (
                  <button
                    disabled={busy}
                    onClick={() =>
                      void act(async () =>
                        setTask(
                          await post<Task>("tasks/control", { task_id: task.task_id, action: "retry" }),
                        ),
                      )
                    }
                  >
                    查询注册结果
                  </button>
                ) : (
                  <p>请联系管理员核对，勿重复生成。</p>
                ))}
            </section>
          )}
          {!!history.length && (
            <section>
              <h3>最近创作</h3>
              {history.map((w) => (
                <button
                  key={w.work_id}
                  disabled={disabled}
                  onClick={() =>
                    void act(async () => {
                      const work = await request<{ tasks: Task[] }>(`/audio/works/${w.work_id}`);
                      setTask(work.tasks.at(-1));
                    })
                  }
                >
                  {w.title}
                </button>
              ))}
            </section>
          )}
        </main>}
        {(!picker || browse || background) && <aside onClickCapture={e => {
          if (standalone && e.target instanceof Element) libraryTrigger.current =
            e.target.closest<HTMLElement>("[data-voice-source]")?.dataset.voiceSource ?? "";
        }}>
          {!picker && <h2>声音库</h2>}
          {standalone && <>
            <div className="au-row"><h1>声音库</h1>{create}</div>
            {!!mine.length && <><h3>我的声音</h3><div className="au-deck">{mine.map(v=><div key={v.voice_id}>
              <button className="au-card" data-voice-source={`card:${v.voice_id}`} style={voiceArt(v.voice_id)} onClick={()=>listen(v)}
                aria-label={`${v.sample?"试听":"管理"}${v.name}`}>
                {v.sample?playing===v.voice_id?<Pause/>:<Play/>:<AudioLines/>}</button>
              <div className="au-row"><strong>{v.name}</strong>{voiceAssist(v)}<button data-voice-source={`settings:${v.voice_id}`} aria-label={`设置${v.name}`} onClick={()=>manage(v)}><SlidersHorizontal size={16}/></button></div>
              <small>{labels[v.kind]}{v.description && ` · ${v.description}`}</small>
            </div>)}</div></>}
          </>}
          {picker && <><div className="au-search">{standalone&&<h3>浏览声音</h3>}
            <label><Search size={16}/><input type="search" aria-label="搜索声音" placeholder="搜索声音、风格" value={query} onChange={e=>setQuery(e.target.value)}/></label>
          </div>{picker.dialogue ? <div className="au-row"><button aria-pressed={!picker.current} onClick={()=>picker.onPick(undefined, library)}>
            {!picker.current && <Check size={15}/>}自动配声</button><small>不固定音色</small></div> : <div className="sound-filters">{["全部","我的声音","收藏","系统预设"].map((name,i)=>
            <button key={name} aria-current={category===i} onClick={()=>setCategory(i)}>{name}</button>)}</div>}</>}
          <div className="au-row">
            {!picker&&<ChoiceMenu label="按模型筛选声音" triggerClass="au-model" width={300}
              value={filter || "all"} options={[{ label: "全部模型", value: "all" },
                ...library.models.map(m => ({ label: m.name, value: m.id }))]}
              onChange={id => {
                setFilter(id === "all" ? "" : id);
                if (!picker && id !== "all" && !voice?.models[id]) setSelected("");
              }}/>}
            {picker?.current && !picker.dialogue && <button onClick={() => picker.onPick(undefined, library)}>清除选择</button>}
          </div>
          {picker && error && <p role="alert">{error}</p>}
          {picker && !picker.dialogue && task && <button onClick={() => {
            setTab(task.request.capability === "voice_design" ? "声音设计" : "配音");
            setBrowse(false);
          }}>{running ? "查看处理中任务" : "查看上次结果"}</button>}
          {!loaded && !error && <p role="status">正在加载声音…</p>}
          <audio ref={player} onEnded={() => setPlaying("")} onPause={() => setPlaying("")}
            onError={() => { setPlaying(""); setError("样音暂时无法播放"); }}/>
          {loaded && !list.length && (
            <p>
              {picker?.dialogue ? query.trim()?"没有匹配的样音":"还没有可用的固定样音。可以自动配声，或创建声音。" : library.models.length
                ? query.trim() ? "没找到匹配的声音，试试其他关键词。" : "这里还没有声音。"
                : "暂时无法配音，仍可保存自己的录音。"}
            </p>
          )}
          {list.map((v) => picker ? (
            <div className="au-choice" key={v.voice_id} data-picked={picker.current === v.voice_id}>
              <button className="au-wave" data-voice-source={`listen:${v.voice_id}`} style={voiceArt(v.voice_id)} aria-label={`${!v.sample?"试听设置":playing===v.voice_id?"暂停":"试听"}${v.name}`}
                onClick={()=>listen(v)}>{!v.sample?<AudioLines size={18}/>:playing===v.voice_id?<Pause size={16}/>:<Play size={16}/>}</button>
              <div><strong>{v.name}</strong><small>{labels[v.kind]}{picker.dialogue?.used.has(v.voice_id) ? ` · ${picker.dialogue.used.get(v.voice_id)} 在用` : v.description && ` · ${v.description}`}</small></div>
              {picker.dialogue ? <span/> : <button data-voice-source={`manage:${v.voice_id}`} aria-label={`管理${v.name}`} title="试听与管理" onClick={() => {
                select(v); setTab("配音"); setBrowse(false); setPlaying("");
              }}><SlidersHorizontal size={16}/></button>}
              <button aria-label={`${v.favorite ? "取消收藏" : "收藏"}${v.name}`} disabled={busy}
                onClick={() => void toggleFavorite(v)}><Star size={16} fill={v.favorite ? "currentColor" : "none"}/></button>
              {voiceAssist(v)}
              <button className="au-use" data-voice-source={`use:${v.voice_id}`} disabled={busy} onClick={() => {
                if (picker.current === v.voice_id) picker.onClose();
                else if (picker.dialogue || voiceSettings(v, library.models).model_id) picker.onPick(v, library);
                else { select(v); setTab("配音"); setBrowse(false); setPlaying(""); }
              }}>{picker.current === v.voice_id ? <><Check size={14}/>已选用</> :
                picker.dialogue || voiceSettings(v, library.models).model_id ? standalone?"用于作品":"用此声音" : "适配声音"}</button>
            </div>
          ) : (
            <div className="au-voice" key={v.voice_id}>
              <div className="au-row">
                <button
                  aria-pressed={selected === v.voice_id}
                  onClick={() => {
                    select(v);
                    setTab("配音");
                  }}
                >
                  {v.name}
                  <small>{labels[v.kind]}</small>
                </button>
                <button
                  aria-label={`${v.favorite ? "取消收藏" : "收藏"}${v.name}`}
                  disabled={busy}
                  onClick={() => void toggleFavorite(v)}
                >
                  <Star size={16} fill={v.favorite ? "currentColor" : "none"} />
                </button>
              </div>
              {selected === v.voice_id && v.sample && (
                <audio controls preload="none" src={API_URL + v.sample} />
              )}
            </div>
          ))}
          {picker && !standalone && <footer>{create}</footer>}
        </aside>}
      </div>
    </div>
  ); }
  function toggleFavorite(v: Voice) {
    return act(async () => {
      await post("voices", { action: "favorite", voice_id: v.voice_id, favorite: !v.favorite });
      await refresh();
    });
  }
  if (room) {
    const body=<div className="voice-room" ref={roomRef}>
      <button className="voice-back" disabled={busy || cloneLocked} onClick={back}><ArrowLeft size={16}/>返回声音库</button>
      {!picker?.dialogue && <nav aria-label="创建方式">{["声音复刻","声音设计"].map(t=>
        <button key={t} aria-pressed={tab===t} disabled={disabled || cloneLocked} onClick={()=>{
          roomRef.current?.querySelectorAll("audio").forEach(a=>a.pause());
          setTab(t);setError("");
        }}>{t}</button>)}</nav>}
      <div hidden={design}><Reference account={account} library={library} refresh={refresh} setLocked={setCloneLocked}
        script={script} useSample={picker?.dialogue?picker.onPick:undefined}
        task={task?.request.capability==="voice_design"?lastClone:task} setTask={setTask} pending={running} error={error} setError={setError}
        pick={v=>{if (picker) picker.onPick(v,library); else {select(v);back();}}}/></div>
      {!picker?.dialogue && <div hidden={!design}>
        <div className="voice-heading"><strong>想听见怎样的声音？</strong>
          <VoiceAssist account={account} inline={!!standalone} description={description} preview={preview} suggest={setSuggestion}/></div>
        {suggestion!==undefined && <div className="voice-suggestion">
          <strong>Agent 建议</strong>
          <textarea aria-label="Agent 建议" value={suggestion} rows={3} onChange={e=>setSuggestion(e.target.value)}/>
          <small>{suggestion.length} / 500</small><button onClick={()=>setSuggestion(undefined)}>取消</button>
          <button disabled={!suggestion.trim() || suggestion.length>500} onClick={()=>{
            setDescription(suggestion.trim());setSuggestion(undefined);panel.current?.querySelector("textarea")?.focus();
          }}>采用描述</button></div>}
        {design && content()}
      </div>}
    </div>;
    return standalone ? body : <Dialog title="创建声音" fullScreen restoreTrigger busy={busy || cloneLocked}
      initialFocusSelector=".clone-record" onClose={back}>{body}</Dialog>;
  }
  if (!picker || !modal) return content();
  return <>{standalone && content(true)}<Dialog title={browse?picker.dialogue?`给${picker.dialogue.role}选声音`:"选择朗读声音":tab==="配音"?"试听与管理":tab}
    subtitle={browse && picker.dialogue ? `共 ${picker.dialogue.count} 句 · 30 秒内的 WAV、MP3` : undefined}
    anchor={browse && window.innerWidth>640 ? picker.anchor : undefined} anchorWidth={430}
    restoreTrigger initialFocusSelector={focusTarget}
    busy={busy} onClose={()=>standalone ? setBrowse(true) : picker.onClose()}>{content()}</Dialog></>;
}
