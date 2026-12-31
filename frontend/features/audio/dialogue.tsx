import { memo, useRef, useState, type ReactNode } from "react";
import { AudioLines, ChevronDown, Pause, Pencil, Play } from "lucide-react";
import { API_URL } from "../../lib/http/api";
import { AudioStudio, speechPrice, type Library } from "./audio-studio";
import { splitScript, type Line } from "./script";
import "./dialogue.css";

const Ribbon = memo(function Ribbon() {
  return <svg aria-hidden="true" viewBox="0 0 400 86">
    {Array.from({length:56}, (_,i)=>{
      const j=Math.floor(i/28), k=i%28;
      const points=Array.from({length:201},(_,x)=>{
        const t=x/200;
        const y=43+Math.sin(Math.PI*t)**2*(Math.sin(t*13+k*.045+j*2.6)*25+Math.cos(t*32-k*.08+j)*10);
        return `${x*2},${y.toFixed(1)}`;
      });
      return <polyline key={i} data-tone={j} points={points.join(" ")} fill="none" stroke="var(--tone)" opacity=".34" strokeWidth=".7"/>;
    })}
  </svg>;
});

type Props = {
  account:string; lines:Line[]; library:Library; disabled:boolean; pending:boolean;
  actions:ReactNode; edit?:()=>void; change:(next:Line[], data:Library)=>void;
  generate:(id:string)=>void; result:ReactNode; hasResult:boolean; missing?:boolean;
};

export function Dialogue({account,lines,library,disabled,pending,actions,edit,change,generate,result,hasResult,missing}:Props) {
  const [role,setRole]=useState("");
  const [playing,setPlaying]=useState("");
  const [message,setMessage]=useState("");
  const [casting,setCasting]=useState(false);
  const [draft,setDraft]=useState<Line[]>();
  const audio=useRef<HTMLAudioElement>(null);
  const cast=new Map(lines.map(row=>[row.role,row.voice_id]));
  const names=[...cast.keys()];
  const used=new Map(lines.filter(row=>row.voice_id && row.role!==role).map(row=>[row.voice_id,row.role]));
  const count=new Set([...cast.values()].filter(Boolean)).size;
  const model=library.dialogues?.find(m=>m.max_references>=count);
  const voice=(key:string)=>library.voices.find(v=>v.voice_id===key && v.dialogue);
  const problem=names.length<2 || names.length>3 || lines.some(r=>!r.role.trim()||!r.text.trim()) ? "请为每句填写角色和台词，支持 2–3 个角色。" :
    lines.some(row=>cast.get(row.role)!==row.voice_id) ? "同一角色有不同声音，请重新选声。" :
    lines.some(row=>row.voice_id&&!voice(row.voice_id)) ? "有声音缺少兼容样音，请重新选择或改用自动配声。" :
    !library.dialogues?.length ? "暂未开通多人对白，仍可编辑和保存剧本。" :
    !model ? "固定样音数量超出限制，请改用自动配声。" : "";
  function pick(name:string) {
    audio.current?.pause();
    setMessage("");
    setRole(name);
  }
  function listen(name:string,url:string) {
    const player=audio.current!;
    player.pause();
    if (playing===name) return;
    setMessage("");
    player.src=API_URL+url;
    void player.play().then(()=>setPlaying(name)).catch(e=>{
      if(e.name!=="AbortError")setMessage("样音暂时无法播放");
    });
  }
  return <section className="dialogue" onPlayCapture={event=>{
    event.currentTarget.querySelectorAll("audio").forEach(el=>{if(el!==event.target)el.pause()});
  }}>
    <div className="narration-title"><h1>多人对白</h1><Ribbon/></div>
    {draft ? <div className="sound-paper dialogue-paper">
      <div className="dialogue-lines">{draft.map((row,i)=><div key={row.segment}>
        <input aria-label={`第 ${i+1} 句角色`} placeholder="角色" maxLength={80} value={row.role}
          onChange={e=>setDraft(draft.map(r=>r===row?{...r,role:e.target.value}:r))}/>
        <textarea rows={1} aria-label={`第 ${i+1} 句台词`} placeholder="台词" value={row.text}
          onChange={e=>setDraft(draft.map(r=>r===row?{...r,text:e.target.value}:r))}/>
      </div>)}</div>
      <div className="sound-row">
        <button disabled={draft.length>=500} onClick={()=>{
          setDraft([...draft,{...splitScript("新台词",false)[0],text:""}]);
          requestAnimationFrame(()=>audio.current?.closest(".dialogue")?.querySelector<HTMLInputElement>(".dialogue-lines>div:last-child input")?.focus());
        }}>添加台词</button>
        <button onClick={()=>{setDraft(undefined);setMessage("");}}>取消</button>
        <button className="sound-primary" disabled={disabled} onClick={()=>{
          if(draft.some(r=>!r.role.trim()||!r.text.trim()) || ![2,3].includes(new Set(draft.map(r=>r.role.trim())).size)){
            setMessage("请填写每句的角色和台词，支持 2–3 个角色。");return;
          }
          if(draft.some(r=>Array.from(r.text).length>50000)){setMessage("单句不能超过 50000 字。");return;}
          if(draft!==lines)change(draft.map(row=>({...row,role:row.role.trim(),voice_id:cast.get(row.role.trim())??""})),library);
          setMessage("");setDraft(undefined);setCasting(true);
        }}>完成编辑</button>
      </div>
    </div> : <div className="sound-paper dialogue-paper">
      <div className="dialogue-lines">{lines.map(row=><div key={row.segment} data-tone={names.indexOf(row.role)}>
        <button disabled={disabled||!row.role} onClick={()=>pick(row.role)} title={row.role} aria-label={`给${row.role}换声`}>
          <span>{row.role||"未命名"}</span><ChevronDown size={13}/>
        </button><div>{row.text}</div>
      </div>)}</div>
      <div className="sound-row"><button disabled={disabled} onClick={()=>{setDraft(lines);setMessage("");}}><Pencil size={15}/>编辑剧本</button>
        {edit && <button onClick={edit}>分段录音</button>}
        {actions}<small>{names.length} 个角色 · {lines.length} 句</small></div>
    </div>}
    {draft ? null : hasResult && !casting ? <div className="sound-row dialogue-result"><h2>对白录音</h2><button onClick={()=>setCasting(true)}>返回换声</button></div> : <>
      <h2>出演声音</h2>
      <div className="dialogue-cast">{names.map((name,index)=>{
        const key=cast.get(name)!;
        const item=voice(key);
        return <div key={name} data-tone={index}>
          <button className="dialogue-icon" aria-label={item?`试听${item.name}`:`为${name}指定声音`} disabled={disabled||!name}
            onClick={()=>item?.sample?listen(name,item.sample):pick(name)}>
            {item?.sample?playing===name?<Pause size={17}/>:<Play size={17}/>:<AudioLines size={20}/>}
          </button>
          <button disabled={disabled||!name} onClick={()=>pick(name)}><span><small>{name||"未命名"}</small>
            <strong>{item?.name||(key?"请重新选声":"自动配声")}</strong></span><ChevronDown size={14}/></button>
        </div>;
      })}</div>
      <div className="sound-row dialogue-submit">
        <small>{problem||<>{missing?<span role="alert">未收到录音，重新生成另计费。</span>:
          pending?"可稍后在「我的作品」查看。":"单次最长 2 分钟"}
          <details><summary>按用量计费</summary>{speechPrice(model)}</details></>}</small>
        <button className="sound-primary" disabled={disabled||!!problem||!model} onClick={()=>{
          audio.current?.pause();setCasting(false);if(model)generate(model.id);
        }}><AudioLines size={17}/>{pending?"正在生成…":missing?"重新生成对白":"生成对白"}</button>
      </div>
    </>}
    <audio ref={audio} onPause={()=>setPlaying("")} onEnded={()=>setPlaying("")}/>
    {message && <p role="alert">{message}</p>}
    {role && <AudioStudio account={account} picker={{current:cast.get(role)??"",onClose:()=>setRole(""),
      dialogue:{role,count:lines.filter(row=>row.role===role).length,used},
      onPick(v,data){
        setRole("");
        if(v&&!v.dialogue){setMessage("该样音不适用于对白，请选择 WAV 或 MP3。");return}
        change(lines.map(row=>row.role===role?{...row,voice_id:v?.voice_id??"",model_id:null}:row),data);
        setCasting(true);
      }}}/>}
    {result}
  </section>;
}
