import { useEffect, useId, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { AudioLines, ChevronDown, FileUp, Folder, Gauge, Monitor } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { ResourceLibrary, type ResourceFile } from "../resources/resource-library";
import { formats, manuscript } from "./manuscript";
import { ChoiceMenu } from "../../components/ui/choice-menu";
import { AudioStudio, voiceArt, type Library } from "./audio-studio";

type Props = {
  account: string; text: string; busy: boolean; voice?: {name:string; voice_id:string};
  rate: number; price?: string; actions: ReactNode; submit: ReactNode; dialogue?:boolean;
  onText: (text:string)=>void; onRate: (rate:number)=>void;
  onVoice: (voice:Library["voices"][number] | undefined, library:Library)=>void;
  onSelect?: (event:SyntheticEvent<HTMLTextAreaElement>)=>void;
};

export function Narration({account,text,busy,voice,rate,price,actions,submit,onText,onRate,onVoice,onSelect,dialogue}:Props) {
  const [anchor,setAnchor] = useState<HTMLElement>();
  const [importing,setImporting] = useState(false);
  const [picker,setPicker] = useState(false);
  const trigger = useId();
  const file = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  const [error,setError] = useState("");
  const count = Array.from(text).length;
  const disabled = busy || importing;
  async function append(source:File|ResourceFile) {
    const controller = new AbortController();
    active.current?.abort();
    active.current = controller;
    setPicker(false);
    setImporting(true);
    setError("");
    try {
      const body = await manuscript(source,account,controller.signal);
      if(controller.signal.aborted) return;
      onText([text,body].filter(Boolean).join("\n"));
      requestAnimationFrame(()=>{
        const field=editor.current;
        if(!field) return;
        field.focus();
        const start=text.length+(text?1:0);
        field.setSelectionRange(start,start);
      });
    } catch(e) {
      if(!controller.signal.aborted) setError(e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)
        ? e.message : "文档无法读取，请检查文件格式或粘贴文字。");
    } finally {
      if(!controller.signal.aborted) setImporting(false);
    }
  }
  return <>
    <div className="sound-paper narration">
      <textarea ref={editor} aria-label={dialogue?"多人对白":"文字配音"} placeholder={dialogue?"小满：今天去哪儿？\n小雨：沿着河，一直走到海边。":"写下或粘贴想听到的文字…"} value={text} disabled={disabled}
        onChange={e=>onText(e.target.value)} onSelect={onSelect}/>
      <div className="sound-row narration-tools">
        <input hidden ref={file} type="file" accept={formats} onChange={e=>{
          const selected=e.target.files?.[0];
          e.target.value="";
          if(selected) void append(selected);
        }}/>
        {importing ? <><span role="status">正在读取文稿…</span>
          <button onClick={()=>{active.current?.abort();setImporting(false);}}>取消</button></> :
          <ChoiceMenu actionId={trigger} label="导入文稿" value="" triggerClass="sound-upload" disabled={busy}
            icon={<FileUp size={16}/>} width={202} options={[
              {value:"local",label:"从本机选择",content:<span><Monitor size={16}/>从本机选择</span>},
              {value:"library",label:"从已有文件选择",content:<span><Folder size={16}/>从已有文件选择</span>},
            ]} onChange={value=>{
              document.getElementById(trigger)?.focus();
              if(value==="local") file.current?.click();
              else setPicker(true);
            }}/>}
        {!importing && actions}
        <small>{count} 字</small>
      </div>
    </div>
    {picker && <Dialog title="选择文稿" subtitle="支持 TXT、Markdown、DOCX 和文字版 PDF" wide restoreTrigger onClose={()=>setPicker(false)}>
      <ResourceLibrary select={append}/>
    </Dialog>}
    <div className="sound-row narration-controls">
      {dialogue ? <small>每行一句「角色：台词」，支持 2–3 个角色</small> : <>
      <button disabled={disabled} aria-haspopup="dialog" aria-expanded={!!anchor} onClick={e=>setAnchor(e.currentTarget)}>
        {voice?<i style={voiceArt(voice.voice_id)}/>:<AudioLines size={17}/>}
        <span>{voice?.name || "选择声音"}</span><ChevronDown size={14}/>
      </button>
      <ChoiceMenu label="语速" triggerClass="narration-speed" icon={<Gauge size={16}/>} disabled={disabled}
        value={String(rate)} options={Array.from(new Set([rate,...Array.from({length:16},(_,i)=>(5+i)/10)])).sort((a,b)=>a-b)
          .map(n=>({value:String(n),label:`${n}×`}))} onChange={value=>onRate(Number(value))}/>
      </>}
      <fieldset disabled={importing}>{submit}</fieldset>
    </div>
    {error && <p role="alert">{error}</p>}
    {!dialogue && (count>50000 ? <p role="alert">单次最多 50000 字，已保留全文。请缩短后再生成。</p> :
      voice && (price ? <details className="narration-price"><summary>按用量计费</summary>{price}</details> :
        <small className="narration-price">这个声音暂时无法配音，请换一个声音。</small>))}
    {anchor && <AudioStudio account={account} picker={{anchor,script:text,current:voice?.voice_id || "",
      onClose:()=>setAnchor(undefined), onPick(v,data){onVoice(v,data);setAnchor(undefined);}}}/>}
  </>;
}
