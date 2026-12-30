import { useState, type ReactNode, type SyntheticEvent } from "react";
import { AudioLines, ChevronDown, FileUp, Gauge } from "lucide-react";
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
  const [error,setError] = useState("");
  const count = Array.from(text).length;
  const disabled = busy || importing;
  return <>
    <div className="sound-paper narration">
      <textarea aria-label={dialogue?"多人对白":"文字配音"} placeholder={dialogue?"小满：今天去哪儿？\n小雨：沿着河，一直走到海边。":"写下或粘贴想听到的文字…"} value={text} disabled={disabled}
        onChange={e=>onText(e.target.value)} onSelect={onSelect}/>
      <div className="sound-row narration-tools">
        <label className="sound-upload"><FileUp size={16}/>导入文稿
          <input type="file" disabled={disabled} accept=".txt,.md" onChange={async e=>{
            const file=e.target.files?.[0];
            e.target.value="";
            if (!file) return;
            setImporting(true);
            setError("");
            try { onText([text,await file.text()].filter(Boolean).join("\n")); }
            catch { setError("无法读取文稿，请粘贴文字。"); }
            finally { setImporting(false); }
          }}/>
        </label>
        {!importing && actions}
        <small>{count} 字</small>
      </div>
    </div>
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
    {anchor && <AudioStudio account={account} picker={{anchor,current:voice?.voice_id || "",
      onClose:()=>setAnchor(undefined), onPick(v,data){onVoice(v,data);setAnchor(undefined);}}}/>}
  </>;
}
