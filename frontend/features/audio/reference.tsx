import { memo, useEffect, useRef, useState } from "react";
import { ArrowRight, Folder, Mic, RotateCcw, Square, Upload } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { ResourceLibrary } from "../resources/resource-library";
import { directUpload } from "../resources/direct-upload";
import { type Library, type Task, post, speechPrice } from "./audio-studio";
import { WavePlayer } from "./wave-player";
import "./reference.css";
import { recordWav } from "./record-wav";

const scripts = [
  "海边的灯塔亮了。\n沿着这条小路走，就能听见潮水的声音。",
  "清晨六点，街角的面包店刚刚开门。\n我买了一杯热咖啡，沿着河边慢慢走。\n风吹过来的时候，整个城市好像才刚睡醒。",
  "还记得那家旧书店吗？上周我又去了一趟。\n靠窗的位置还空着，桌上有一束栀子花。\n我翻开一本书，里面竟然夹着一张车票。",
];
const limit = 10 * 1024 * 1024;
type Resource = {id:string; path:string; revision:string};
type Voice = Library["voices"][number];
type Props = {
  useSample?:(voice:Voice,data:Library)=>void;
  account:string; library:Library; refresh:(key?:string)=>Promise<Library>;
  task?:Task; setTask:(task:Task|undefined)=>void; pending:boolean;
  error:string; setError:(value:string)=>void; script?:string; setLocked:(locked:boolean)=>void; pick:(voice:Voice)=>void;
};

// 与声音库封面呼应的装饰纹样，实际录音另用播放器显示采样波形。
export const Ribbon = memo(function Ribbon({cover=false}:{cover?:boolean}) {
  return <svg aria-hidden="true" className={cover?"clone-cover":"clone-ribbon"}
    viewBox={cover?"245 0 310 120":"0 0 820 120"} preserveAspectRatio="none" fill="none" stroke="currentColor" strokeWidth=".8">
    {Array.from({length:40},(_,i)=>{
      const t=i/39;
      const points=Array.from({length:274},(_,j)=>{
        const u=j*3/820;
        const y=60+Math.sin(u*Math.PI)**1.3*(Math.sin(u*14+t*4)*20+Math.sin(u*23-t*6)*13+
          Math.sin(u*7+t*3)*8+(t-.5)*28);
        return `${j*3},${y.toFixed(1)}`;
      });
      return <polyline key={i} points={points.join(" ")} opacity={.26+i*.011}/>;
    })}
  </svg>;
});

export function Recording({label,url}:{label:string;url:string}) {
  const [playing,setPlaying]=useState(false);
  return <div className="clone-clip" role="group" aria-label={label}>
    {label && <span>{label}</span>}
    <WavePlayer key={url} urls={[url]} index={0} single trigger={0} playing={playing} onPlaying={setPlaying}
      onIndex={()=>{}} onFinish={()=>setPlaying(false)}/>
  </div>;
}

export function Reference({account,library,refresh,task,setTask,pending,error,setError,script,setLocked,pick,useSample}:Props) {
  const [index,setIndex]=useState(0);
  const [picker,setPicker]=useState(false);
  const [resource,setResource]=useState<Resource>();
  const [file,setFile]=useState<File>();
  const [fromMic,setFromMic]=useState(false);
  const [preview,setPreview]=useState("");
  const [name,setName]=useState("我的旁白");
  const [original,setOriginal]=useState("");
  const [authorized,setAuthorized]=useState(false);
  const [busy,setBusy]=useState(false);
  const [recording,setRecording]=useState(false);
  const [seconds,setSeconds]=useState(0);
  const [voiceId,setVoiceId]=useState("");
  const [text,setText]=useState(script || "欢迎回来。今天，想和你聊聊那些被我们忘记的小事。");
  const input=useRef<HTMLInputElement>(null);
  const panel=useRef<HTMLElement>(null);
  const recorder=useRef<MediaRecorder|null>(null);
  const wav=useRef<((discard?:boolean)=>void)|null>(null);
  const last=useRef({body:"",key:""});
  const referenceKey=useRef("");
  const active=useRef(true);
  const model=library.models.find(m=>m.prices.voice_cloning) ?? library.models.find(m=>m.instant);
  const voice=library.voices.find(v=>v.voice_id===voiceId);
  const available=library.models.find(m=>voice?.models[m.id]==="ready" || voice?.models[m.id]==="instant");
  const current=voiceId && task?.request.parameters.voice_id===voiceId ? task : undefined;
  const trial=current?.request.capability==="speech_synthesis" ? current : undefined;
  const ready=!useSample && !!voice && !!available;
  const selected=!!file || !!resource;
  const price=model?.prices.voice_cloning?.specs.map(s=>`${Number((Number(s.credits_per_unit)/s.unit_size).toPrecision(12))} 积分`).join(" + ");
  const disabled=busy || pending;
  useEffect(()=>{setLocked(busy || recording);},[busy,recording,setLocked]);
  useEffect(()=>{
    active.current=true;
    return ()=>{
      active.current=false;
      wav.current?.(true);
      if(recorder.current) recorder.current.onstop=null;
      recorder.current?.stream.getTracks().forEach(t=>t.stop());
    };
  },[]);
  useEffect(()=>{
    if(!recording)return;
    const start=Date.now();
    const timer=setInterval(()=>setSeconds(Math.floor((Date.now()-start)/1000)),500);
    return ()=>clearInterval(timer);
  },[recording]);
  useEffect(()=>{
    const url=file?URL.createObjectURL(file):"";
    setPreview(url);
    return ()=>URL.revokeObjectURL(url);
  },[file]);
  useEffect(()=>{
    if(!panel.current?.getClientRects().length)return;
    const target=panel.current?.querySelector<HTMLElement>(ready?"textarea":selected?"h1":".clone-record");
    target?.focus({preventScroll:true});
    if(selected)panel.current?.scrollIntoView({block:"nearest"});
  },[selected,ready]);
  function reset(){
    setFile(undefined);setResource(undefined);setOriginal("");setAuthorized(false);setFromMic(false);
    setVoiceId("");setError("");last.current.body="";referenceKey.current="";
  }
  function choose(value:File,script=""){
    if(useSample && !/\.(wav|mp3)$/i.test(value.name)){setError("对白仅支持 WAV 或 MP3");return;}
    if(!value.size || value.size>limit || !/\.(wav|mp3|m4a)$/i.test(value.name)){
      setError("请选择不超过 10 MiB 的 WAV、MP3 或 M4A 录音");return;
    }
    reset();setFile(value);setOriginal(script);setFromMic(!!script);
  }
  async function record(){
    if(recording){if(wav.current)wav.current();else recorder.current?.stop();return;}
    let stream:MediaStream|undefined;
    try{
      setError("");setBusy(true);
      if(!useSample && (!window.MediaRecorder || !MediaRecorder.isTypeSupported("audio/mp4"))){
        setError("当前浏览器无法录制 M4A，请上传已有录音。");return;
      }
      stream=await navigator.mediaDevices.getUserMedia({audio:true});
      if(!active.current){stream.getTracks().forEach(t=>t.stop());return;}
      if(useSample){
        const stop=await recordWav(stream,file=>{
          wav.current=null;
          setRecording(false);
          if(file.size)choose(file,scripts[index]);
          else setError("未录到声音，请重新录制。");
        });
        if(!active.current){stop(true);return;}
        wav.current=stop;
        setSeconds(0);setRecording(true);
        return;
      }
      const r=new MediaRecorder(stream,{mimeType:"audio/mp4"});
      const chunks:Blob[]=[];
      recorder.current=r;
      r.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
      r.onstop=()=>{
        r.stream.getTracks().forEach(t=>t.stop());
        if(recorder.current!==r)return;
        setRecording(false);
        choose(new File(chunks,`录音-${Date.now()}.m4a`,{type:"audio/mp4"}),scripts[index]);
      };
      r.start();setSeconds(0);setRecording(true);
    }catch{
      stream?.getTracks().forEach(t=>t.stop());
      setError("无法录音，请检查麦克风权限或上传音频。");
    }finally{setBusy(false);}
  }
  function cancel(){
    wav.current?.(true);
    wav.current=null;
    const r=recorder.current;
    recorder.current=null;
    if(r?.state==="recording")r.stop();
    r?.stream.getTracks().forEach(t=>t.stop());
    setRecording(false);
  }
  async function submit(){
    if(disabled)return;
    setBusy(true);setError("");
    try{
      if(current?.status==="completed" && !ready){
        await refresh(voiceId);
        return;
      }
      if(current && ["uncertain","failed","save_failed"].includes(current.status) &&
          (!trial || trial.request.text===text)){
        setTask(await post<Task>("tasks/control",{action:"retry",task_id:current.task_id}));
        return;
      }
      const route=ready?available:model;
      if(!route&&!useSample)return;
      let id=voiceId;
      if(!id){
        if(!authorized || !name.trim() || (!useSample && route?.instant && !original.trim()))return;
        let source=resource;
        if(!source && file){
          source=await directUpload<Resource>(file,account,{source:"resource_upload",conflict:"keep_both"},
            new AbortController().signal,()=>{});
          setResource(source);
        }
        if(!source || !active.current)return;
        if(!referenceKey.current)referenceKey.current=crypto.randomUUID();
        const saved=await post<{voice_id:string}>("voices",{action:"reference",resource_id:source.id,
          revision:source.revision,authorized,name:name.trim(),transcript:route?.instant?original:""},
          referenceKey.current);
        id=saved.voice_id;setVoiceId(id);
      }
      if(useSample){
        const data=await refresh(id);
        const selected=data.voices.find(v=>v.voice_id===id);
        if(!selected?.dialogue)throw Error("已保存，但样音不适用于对白，请换一段录音。");
        useSample(selected,data);
        return;
      }
      if(!route)return;
      if(!ready){
        const data=await refresh(id);
        const mode=data.voices.find(v=>v.voice_id===id)?.models[route.id];
        if(mode==="instant" || mode==="ready")return;
        if(mode!=="register")throw Error("声音已保存，暂时无法复刻，请稍后重试。");
      }
      if(!active.current)return;
      const body={operation:"generate",model_id:route.id,capability:ready?"speech_synthesis":"voice_cloning",
        title:`${ready?"试读":"复刻"} · ${name.trim()}`,text:ready?text:"",parameters:{voice_id:id}};
      const signature=JSON.stringify(body);
      if(last.current.body!==signature)last.current={body:signature,key:crypto.randomUUID()};
      const result=await post<Task>("tasks",body,last.current.key);
      setTask(result);last.current.body="";
      if(result.terminal)await refresh(id);
    }catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  const source=preview || (resource?`/resources/${resource.id}/download?preview=true&revision=${encodeURIComponent(resource.revision)}`:"");
  const retry=current?.status==="completed" && !ready?"刷新声音":current?.status==="uncertain"?"查询进度":current?.status==="save_failed"?"重试保存":
    current?.status==="failed"?"重试":"";
  const locked=!!voiceId || busy;
  return <section className="clone-page" ref={panel} onPlayCapture={e=>{
    panel.current?.querySelectorAll("audio").forEach(a=>{if(a!==e.target)a.pause();});
  }}>
    {!selected ? <>
      <div className="clone-intro">
        <small>{recording?`录音中 · ${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,"0")}`:"找个安静的地方，用平常的语气读一遍"}</small>
        {!recording && <button disabled={busy} onClick={()=>setIndex((index+1)%scripts.length)}><RotateCcw size={14}/>换一段</button>}
        <div className="clone-script">{scripts[index]}</div>
      </div>
      <Ribbon/>
      <div className="clone-center">
        <button className="sound-primary clone-record" disabled={busy} onClick={record}>
          {recording?<><Square size={16} fill="currentColor"/>结束录音</>:<><Mic size={19}/>开始录音</>}</button>
        <div className="clone-actions">
          {recording?<button onClick={cancel}>取消录音</button>:<>
            <input hidden type="file" ref={input} accept={useSample?".wav,.mp3":".wav,.mp3,.m4a"} onChange={e=>{
              const value=e.target.files?.[0];if(value)choose(value);e.target.value="";
            }}/>
            <button disabled={busy} onClick={()=>input.current?.click()}><Upload size={16}/>上传音频</button>
            <i/><button disabled={busy} onClick={()=>setPicker(true)}><Folder size={16}/>从已有文件选择</button>
          </>}
        </div>
        {!recording && <small>{useSample?"WAV、MP3 · 30 秒以内":"WAV、MP3、M4A"} · 最大 10 MiB</small>}
      </div>
      {picker && <Dialog title="选择参考录音" wide restoreTrigger onClose={()=>setPicker(false)}>
        <ResourceLibrary select={async item=>{
          if(useSample&&!/\.(wav|mp3)$/i.test(item.path))throw Error("对白仅支持 WAV 或 MP3");
          if(!item.content_type.startsWith("audio/") || !item.size_bytes || item.size_bytes>limit ||
              !/\.(wav|mp3|m4a)$/i.test(item.path))throw Error("请选择不超过 10 MiB 的 WAV、MP3 或 M4A 录音");
          if(!item.revision)throw Error("录音版本不可用，请刷新后重新选择");
          reset();setResource({...item,revision:item.revision});setPicker(false);
        }}/>
      </Dialog>}
    </> : ready ? <>
      <div className="clone-identity"><Ribbon cover/><div><small>已保存到声音库</small><h1>{voice.name}</h1></div></div>
      <div className="clone-rule">
        <strong>试试用这个声音说一句新话</strong>
        <div className="clone-trial">
          <textarea aria-label="试读文案" rows={3} value={text} maxLength={50000} disabled={disabled || !!retry && trial?.status!=="failed"}
            onChange={e=>setText(e.target.value)}/>
          <div className="clone-row"><small>试读单独计费 · {speechPrice(available)}</small>
            <button className="sound-primary" disabled={disabled || !text.trim() || trial?.status==="uncertain"} onClick={submit}>
              <Mic size={16}/>{disabled?"正在生成…":trial?.status==="uncertain"?"试读待核对":retry && trial?.request.text===text?retry:"生成试读"}</button></div>
        </div>
        {trial?.download_url && <>
          {trial.request.text!==text && <small>上次试读：{trial.request.text}</small>}
          {voice.sample && <Recording label="原录音" url={voice.sample}/>}
          <Recording label="复刻试读" url={trial.download_url}/>
        </>}
      </div>
      <div className="clone-rule clone-row">
        <button disabled={disabled} onClick={reset}><RotateCcw size={16}/>重新录一版</button>
        <button className="sound-primary" disabled={busy} onClick={()=>pick(voice)}>用这个声音配音<ArrowRight size={16}/></button>
      </div>
    </> : <>
      <div className="clone-row"><h1 tabIndex={-1}>听听这段原声</h1>
        <button disabled={disabled} onClick={reset}><RotateCcw size={16}/>重新选择</button></div>
      <div className="clone-rule">
        {source && <Recording label={fromMic?"现场录音":file?.name || resource?.path || "原录音"} url={source}/>}
      </div>
      <div className="clone-rule">
        <div className="clone-identity"><Ribbon cover/><label><small>保存到声音库，取个好记的名字</small>
          <input aria-label="声音名称" value={name} disabled={locked} maxLength={80} onChange={e=>setName(e.target.value)}/></label></div>
        {!useSample && model?.instant && <label>核对录音原文
          <textarea rows={3} value={original} disabled={locked} maxLength={2000} placeholder="写下录音里实际说的话"
            onChange={e=>setOriginal(e.target.value)}/></label>}
        <label className="clone-consent"><input type="checkbox" disabled={locked} checked={authorized}
          onChange={e=>setAuthorized(e.target.checked)}/>我拥有复刻并使用这段声音的授权</label>
        <div className="clone-row"><small>{voiceId?"已保存固定样音。":"声音库将保留固定样音。"}{file && "原录音另存到我的资源。"}</small>
          <button className="sound-primary" onClick={submit}
            disabled={disabled || !authorized || !name.trim() || !useSample && (!model || model.instant && !original.trim())}>
            {busy?"正在提交…":pending?"正在处理…":useSample?"保存并用于对白":retry || (model?.instant?"保存声音":`复刻声音${price?` · ${price}`:""}`)}
          </button></div>
      </div>
    </>}
    {!model && !useSample && <p role="status">声音复刻暂未开通</p>}
    {(error || current?.error) && <p role="alert">{error || current?.error}</p>}
  </section>;
}
