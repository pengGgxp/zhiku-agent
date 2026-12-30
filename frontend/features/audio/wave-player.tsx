import { Pause, Play } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { API_URL } from "../../lib/http/api";

type Clip = { duration: number; bars: number[] };
const stamp = (t: number) => `${Math.floor(t/60)}:${String(Math.floor(t%60)).padStart(2,"0")}`;
const src = (url: string) => url.startsWith("blob:") ? url : `${API_URL}${url}${url.includes("?")?"&":"?"}inline=true`;

// 逐段解码，只保留峰值，长文不同时持有所有段落的 PCM。
async function peaks(url: string, signal: AbortSignal): Promise<Clip> {
  const response = await fetch(src(url), {signal, credentials:"include"});
  if (!response.ok) throw new Error("无法读取音频");
  const context = new OfflineAudioContext(1, 1, 12000);
  const data = await context.decodeAudioData(await response.arrayBuffer());
  const samples = data.getChannelData(0);
  const bars = Array.from({length:180}, (_,i)=>{
    let max = 0;
    for (let j=Math.floor(i*samples.length/180);j<(i+1)*samples.length/180;j++) max=Math.max(max,Math.abs(samples[j]));
    return max;
  });
  return {duration:data.duration,bars};
}

export function WavePlayer({ urls, index, single, onIndex, onFinish, trigger, playing, onPlaying }: {
  playing: boolean; onPlaying: (value: boolean) => void;
  urls:string[]; index:number; single:boolean; onIndex:(i:number)=>void; onFinish:()=>void; trigger:number;
}) {
  const audio=useRef<HTMLAudioElement>(null);
  const [clips,setClips]=useState<Clip[]>([]);
  const [fallback, setFallback] = useState(false);
  const [position,setPosition]=useState(0);
  useEffect(() => () => onPlaying(false), [onPlaying]);
  const [error,setError]=useState("");
  const signature=JSON.stringify(urls);
  const lastTrigger=useRef(0);
  const next=useRef<number|undefined>(undefined);
  const total=clips.reduce((n,c)=>n+c.duration,0);
  const start=clips.slice(0,index).reduce((n,c)=>n+c.duration,0);
  const bars = useMemo(() => {
    if (!total) return [];
    let k = 0, start = 0;
    return Array.from({ length: 180 }, (_, i) => {
      const time = total * i / 180;
      while (k < clips.length - 1 && time >= start + clips[k].duration) start += clips[k++].duration;
      const clip = clips[k];
      return clip.bars[Math.min(179, Math.floor((time - start) / clip.duration * 180))];
    });
  }, [clips, total]);
  function resume(){
    setError("");
    audio.current?.play().catch(e=>{if(e.name!=="AbortError")setError("无法播放，请重试。")});
  }
  useEffect(()=>{
    const controller=new AbortController();
    setFallback(false);
    setClips([]);
    void (async()=>{
      const loaded:Clip[]=[];
      for(const url of urls){
        if(controller.signal.aborted)return;
        loaded.push(await peaks(url,controller.signal));
      }
      if(!controller.signal.aborted)setClips(loaded);
    })().catch(()=>{ if (!controller.signal.aborted) setFallback(true); });
    return ()=>controller.abort();
  },[signature]);
  useEffect(()=>{
    const element=audio.current!;
    const offset=next.current;
    next.current=undefined;
    if(trigger!==lastTrigger.current || offset!==undefined){
      lastTrigger.current=trigger;
      if(!element.paused && offset===undefined)element.pause();
      else {if(offset!==undefined)element.currentTime=offset;resume()}
    }
  },[trigger,index]);
  function seek(time:number){
    let i=0;
    while(i<clips.length-1 && time>=clips[i].duration)time-=clips[i++].duration;
    if(i===index)audio.current!.currentTime=time;
    else {next.current=time;onIndex(i)}
  }
  return <div className="sound-player">
    <audio ref={audio} controls={fallback} preload="metadata" src={src(urls[index]??urls[0])}
      onPlay={()=>onPlaying(true)} onPause={()=>onPlaying(false)}
      onTimeUpdate={e=>setPosition(e.currentTarget.currentTime)}
      onEnded={()=>{
        if(single||index===urls.length-1){onFinish();audio.current!.currentTime=0;return}
        next.current=0;onIndex(index+1);
      }}/>
    {!fallback&&<>
      <button aria-label={playing?"暂停":"播放"} onClick={()=>playing?audio.current?.pause():resume()}>
        {playing?<Pause size={19} fill="currentColor"/>:<Play size={19} fill="currentColor"/>}</button>
      {total ? <div className="sound-peaks">
        <svg width="100%" preserveAspectRatio="none" viewBox="0 0 720 100" aria-hidden="true">
          {bars.map((v,i)=>{
            const height=Math.min(98,5+Math.sqrt(v)*90);
            return <rect key={i} x={4*i} y={(100-height)/2} width="2.6" height={height} rx="1.3"
              fill={i/180<(start+position)/total?"var(--ink)":"currentColor"}/>;
          })}
        </svg>
        {start+position>0 && <i aria-hidden="true" style={{left:`${Math.min(1,(start+position)/total)*100}%`}}/>}
        <input aria-label="播放进度" type="range" step=".05" max={total} value={start+position} onChange={e=>seek(+e.target.value)}/>
      </div> : <small role="status">正在读取波形…</small>}
      {!!total && <time>{stamp(start+position)} / {stamp(total)}</time>}
    </>}
    {error&&<small role="alert">{error}</small>}
  </div>;
}
