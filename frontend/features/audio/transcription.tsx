import { useEffect, useRef, useState } from "react";
import { Copy, Download, FileAudio, Folder, MessageCirclePlus, Pencil, Upload, X } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { API_URL, request } from "../../lib/http/api";
import { directUpload } from "../resources/direct-upload";
import { ResourceLibrary } from "../resources/resource-library";
import "./transcription.css";

type Config = {model_id: string | null; price?: {specs: {key:string; credits_per_unit:string; unit_size:number}[]}};
type Recording = {name:string; file?:File; resource_id?:string; upload_id?:string};
const formats = ".mp3,.wav,.m4a,.aac,.flac,.ogg,.opus";

export function Transcribe({account, open, busy, setBusy}: {
  account:string; open:(id:string)=>void; busy:boolean; setBusy:(busy:boolean)=>void;
}) {
  const [config,setConfig] = useState<Config>();
  const [source,setSource] = useState<Recording>();
  const [picker,setPicker] = useState(false);
  const [separate,setSeparate] = useState(false);
  const [error,setError] = useState("");
  const [progress,setProgress] = useState<number>();
  const [preview,setPreview] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const transfer = useRef<AbortController | undefined>(undefined);
  const attempt = useRef({key:"",body:""});
  useEffect(()=>{
    const controller = new AbortController();
    request<Config>("/audio/transcription",{signal:controller.signal}).then(setConfig)
      .catch(e=>{if(!controller.signal.aborted) setError(e.message);});
    return ()=>{controller.abort(); transfer.current?.abort(); setBusy(false);};
  },[setBusy]);
  useEffect(()=>{
    const url = source?.file ? URL.createObjectURL(source.file) : "";
    setPreview(url);
    return ()=>URL.revokeObjectURL(url);
  },[source?.file]);
  function choose(recording:Recording,size:number) {
    const suffix = recording.name.slice(recording.name.lastIndexOf(".")).toLowerCase();
    const reason = !size || size>2*1024**3 ? "请选择非空且不超过 2 GB 的录音" :
      !formats.split(",").includes(suffix) ? "暂不支持这种录音格式" : "";
    setError(reason);
    setSource(reason ? undefined : recording);
    attempt.current={key:"",body:""};
    return !reason;
  }
  async function start() {
    if(!source || !config?.model_id || busy) return;
    const controller = new AbortController();
    transfer.current = controller;
    setError("");
    setBusy(true);
    try {
      let upload_id = source.upload_id;
      const file = source.file;
      if(file && !upload_id) {
        setProgress(0);
        const result = await directUpload<{upload_id:string}>(file,account,{source:"audio_transcription"},
          controller.signal,bytes=>setProgress(Math.floor(100*bytes/file.size)),()=>setProgress(undefined));
        controller.signal.throwIfAborted();
        upload_id=result.upload_id;
        setSource({...source,upload_id});
      }
      const body = JSON.stringify({operation:"generate",capability:"speech_recognition",model_id:config.model_id,
        title:Array.from(source.name).slice(0,120).join(""),resource_id:source.resource_id,upload_id,
        parameters:{diarization_enabled:separate}});
      if(attempt.current.body!==body) attempt.current={body,key:crypto.randomUUID()};
      const result = await request<{work_id:string}>("/audio/tasks",{method:"POST",body,
        headers:{"Content-Type":"application/json","Idempotency-Key":attempt.current.key}});
      if(!controller.signal.aborted) open(result.work_id);
    } catch(e) { if(!controller.signal.aborted) setError((e as Error).message); }
    finally { setBusy(false); setProgress(undefined); }
  }
  return <section className="transcribe">
    <input hidden type="file" ref={input} accept={formats} onChange={e=>{
      const file=e.target.files?.[0];
      if(file) choose({name:file.name,file},file.size);
      e.target.value="";
    }}/>
    <div className="recording-drop" onDragOver={e=>e.preventDefault()} onDrop={e=>{
      e.preventDefault();
      const file=e.dataTransfer.files[0];
      if(file && !busy) choose({name:file.name,file},file.size);
    }}>
      {source ? <>
        <div className="sound-row"><FileAudio size={20}/><strong>{source.name}</strong>
          <button disabled={busy} aria-label="移除录音" onClick={()=>setSource(undefined)}><X size={16}/></button></div>
        {preview && <audio controls preload="metadata" src={preview}/>}
        {source.resource_id && <small>作品将保留独立的录音副本</small>}
      </> : <>
        <strong>拖入会议、采访或课堂录音</strong>
        <small>MP3、WAV、M4A、AAC、FLAC、OGG、Opus · 最大 2 GB</small>
        <div className="sound-row">
          <button onClick={()=>input.current?.click()}><Upload size={16}/>上传录音</button>
          <button onClick={()=>setPicker(true)}><Folder size={16}/>从已有文件选择</button>
        </div>
      </>}
    </div>
    <div className="sound-row">
      <label><input type="checkbox" checked={separate} disabled={busy} onChange={e=>setSeparate(e.target.checked)}/>区分说话人</label>
      <small>仅单声道，建议 2 小时以内</small>
      <button className="sound-primary" disabled={!source || !config?.model_id || busy} onClick={start}>
        <FileAudio size={16}/>{busy ? progress==null?"正在提交…":`上传中 ${progress}%` : "开始转写"}</button>
      {progress!=null && <button onClick={()=>transfer.current?.abort()}>取消上传</button>}
    </div>
    {config?.model_id===null && <p role="status">音频转写暂未开通</p>}
    {config?.price && <small>{config.price.specs.map(s=>s.key==="input:ms" ?
      `${Number(s.credits_per_unit)*60000/s.unit_size} 积分 / 分钟` : `${s.credits_per_unit} 积分 / ${s.unit_size} 次`).join(" · ")}</small>}
    {error && <p role="alert">{error}</p>}
    {picker && <Dialog title="选择录音" wide restoreTrigger onClose={()=>setPicker(false)}>
      <ResourceLibrary select={async item=>{
        if(!choose({resource_id:item.id,name:item.path.split("/").pop()!},item.size_bytes)) throw Error("请选择支持的录音，最大 2 GB");
        setPicker(false);
      }}/>
    </Dialog>}
  </section>;
}

export type Transcript = {lines:{begin:number;end:number;text:string;speaker:number|null}[];names:Record<number,string>};
function stamp(ms:number) {
  return new Date(ms).toISOString().slice(ms>=3600000 ? 11 : 14,19);
}

export function TranscriptView({title, transcript, task, assist, rename, retry, busy}: {
  title:string;transcript:Transcript;task:{source_url?:string;error?:string;terminal:boolean;status:string;credits?:string};
  assist:()=>void;rename:(speaker:number,name:string)=>Promise<void>;retry:()=>void;busy:boolean;
}) {
  const player = useRef<HTMLAudioElement>(null);
  const [time,setTime] = useState(-1);
  const [editing,setEditing] = useState<number>();
  const [message,setMessage] = useState("");
  const {names,lines} = transcript;
  const name = (id:number)=>names[id] || `说话人 ${id+1}`;
  const text = ()=>lines.map(line=>`${stamp(line.begin)}  ${line.speaker==null?"":name(line.speaker)+"："}${line.text}`).join("\n");
  function download() {
    const link=document.createElement("a");
    link.href=URL.createObjectURL(new Blob(["\ufeff",text()],{type:"text/plain;charset=utf-8"}));
    link.download=`${title}.txt`;
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  }
  return <section className="transcript">
    <div className="sound-row"><h1>{title}</h1>
      <button disabled={busy} onClick={assist}><MessageCirclePlus size={16}/>Agent 协助</button></div>
    <div className="transcript-player">
      <audio controls preload="metadata" ref={player} src={`${API_URL}${task.source_url}?inline=true`}
        onTimeUpdate={e=>setTime(e.currentTarget.currentTime*1000)}
        onError={()=>setMessage("无法播放这份录音，请检查浏览器是否支持该格式")}/>
    </div>
    {!task.terminal ? <p role="status">正在转写，可稍后在「我的作品」查看</p> :
      task.status==="cancelled" ? <p>已取消转写</p> :
      task.error ? <div className="sound-row" role="alert">{task.error}
        <button disabled={busy} onClick={retry}>{task.status==="uncertain"?"查询进度":"重新转写"}</button></div> :
      !lines.length ? <p>没有识别到语音</p> :
      <div className="sound-row"><h2>文字稿</h2>{task.credits && <small>{task.credits} 积分</small>}
        <button onClick={async()=>{try {await navigator.clipboard.writeText(text());setMessage("已复制文字稿");}
          catch {setMessage("复制失败，请下载文字稿");}}}><Copy size={15}/>复制全文</button>
        <button onClick={download}><Download size={15}/>下载 TXT</button></div>}
    {message && <p role="status">{message}</p>}
    {lines.map(({begin,end,text,speaker},i)=><div key={i} className="transcript-line" aria-current={time>=begin && time<end}>
      <button onClick={()=>{
        if(player.current) {
          player.current.currentTime=begin/1000;
          void player.current.play().catch(()=>setMessage("无法回听这段录音"));
        }
      }}>{stamp(begin)}</button>
      <div>{speaker!=null && <button onClick={()=>setEditing(speaker)}>{name(speaker)}<Pencil size={12}/></button>}
      <div>{text}</div></div>
    </div>)}
    {editing!=null && <Dialog title="修改说话人名称" restoreTrigger initialFocusSelector="input" onClose={()=>setEditing(undefined)}>
      <form className="sound-settings" onSubmit={async e=>{
        e.preventDefault();
        const value=String(new FormData(e.currentTarget).get("name")).trim();
        if(!value) return;
        await rename(editing,value);
        setEditing(undefined);
      }}>
        <input className="speaker-name" name="name" aria-label="说话人名称" defaultValue={name(editing)} maxLength={40} required onFocus={e=>e.target.select()}/>
        <button className="sound-primary" disabled={busy}>应用到全文</button>
      </form>
    </Dialog>}
  </section>;
}
