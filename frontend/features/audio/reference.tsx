import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { Mic, Square, Upload, Folder } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { directUpload } from "../resources/direct-upload";
import "@svar-ui/react-filemanager/all.css";
import "../resources/willow/willow.css";
import "../resources/willow/willow-menu.css";

export const Picker = dynamic(() => import("../resources/willow/willow-explorer").then((m) => m.WillowExplorer), {
  ssr: false,
});

export function Reference({ account, save, useAfter }: { account: string; save: (data: object) => Promise<void>; useAfter?:boolean }) {
  const [selection, setSelection] = useState(0);
  const [picker, setPicker] = useState(false);
  const [file, setFile] = useState<File>();
  const [resource, setResource] = useState<{ id: string; path: string; revision: string }>();
  const [url, setUrl] = useState("");
  const [recording, setRecording] = useState(false);
  const [elapsed,setElapsed]=useState(0);
  useEffect(()=>{
    if(!recording)return;
    const start=Date.now();
    setElapsed(0);
    const timer=setInterval(()=>setElapsed(Math.floor((Date.now()-start)/1000)),500);
    return ()=>clearInterval(timer);
  },[recording]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const recorder = useRef<MediaRecorder | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => () => recorder.current?.stream.getTracks().forEach((track) => track.stop()), []);
  useEffect(() => {
    const src = file ? URL.createObjectURL(file) : "";
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  function choose(value?: File) {
    setSelection(n => n + 1);
    setResource(undefined);
    setFile(value);
    setError("");
  }
  async function record() {
    if (recording) {
      recorder.current?.stop();
      return;
    }
    let stream: MediaStream | undefined;
    try {
      setBusy(true);
      setError("");
      if (!window.MediaRecorder || !MediaRecorder.isTypeSupported("audio/mp4")) {
        setError("当前浏览器不能直接录制 M4A，请上传 WAV、MP3 或 M4A 录音。");
        return;
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!input.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const mimeType = "audio/mp4";
      const r = new MediaRecorder(stream, { mimeType });
      recorder.current = r;
      const chunks: Blob[] = [];
      r.ondataavailable = (e) => chunks.push(e.data);
      r.onstop = () => {
        r.stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        const type = r.mimeType.split(";")[0];
        choose(
          new File(chunks, `录音-${Date.now()}.${type === "audio/mp4" ? "m4a" : type.split("/")[1]}`, {
            type,
          }),
        );
      };
      r.start();
      setRecording(true);
    } catch {
      stream?.getTracks().forEach((t) => t.stop());
      setError("无法录音，请检查麦克风权限或上传录音。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        setBusy(true);
        setError("");
        try {
          if (file && file.size > 10 * 1024 * 1024) throw Error("录音不能超过 10 MiB");
          const source =
            resource ??
            (file &&
              (await directUpload<{ id: string; path: string; revision: string }>(
                file,
                account,
                { source: "resource_upload", directory: "", conflict: "keep_both" },
                new AbortController().signal,
                () => {},
              )));
          if (!source) throw Error("请先选择参考录音");
          setResource(source);
          await save({
            action: "reference",
            resource_id: source.id,
            revision: source.revision,
            name: form.get("name"),
            transcript: form.get("transcript"),
            authorized: form.has("consent"),
          });
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {!file&&!resource&&<div className="au-record">
        <p>找一个安静的地方，自然地读一段话，建议 10 至 20 秒。</p>
        <button type="button" className="au-mic" aria-pressed={recording} aria-label={recording?"停止录音":"开始录音"} disabled={busy} onClick={record}>
          {recording?<Square size={28}/>:<Mic size={30}/>}
        </button>
        <strong>{recording?`录音中 · ${elapsed} 秒`:"点击开始录音"}</strong>
      </div>}
      <div className="au-row au-sources">
        <input
          type="file"
          hidden
          accept=".wav,.mp3,.m4a"
          ref={input}
          onChange={(e) => choose(e.target.files?.[0])}
        />
        {file||resource?<button type="button" disabled={busy} onClick={()=>choose()}>重新录入</button>:<>
        <button type="button" disabled={busy || recording} onClick={() => input.current?.click()}>
          <Upload size={16}/>上传音频
        </button>
        <button type="button" disabled={busy || recording} onClick={() => setPicker(true)}>
          <Folder size={16}/>从资源库选择
        </button></>}
      </div>
      {picker && (
        <Dialog title="选择参考录音" wide restoreTrigger onClose={() => setPicker(false)}>
          <Picker
            select={async (item) => {
              if (!item.content_type.startsWith("audio/")) throw Error("请选择音频文件");
              setFile(undefined);
              setSelection(n => n + 1);
              setResource(item);
              setPicker(false);
            }}
          />
        </Dialog>
      )}
      <p>新录音和上传文件会保存到我的资源。</p>
      {error && <p role="alert">{error}</p>}
      {(file||resource)&&<><p>{resource?.path || file?.name}</p>
      {url && <audio src={url} controls />}
      <label>
        声音名称
        <input required maxLength={80} name="name" placeholder="例如：我的旁白" />
      </label>
      <label>
        录音原文
        <input name="transcript" maxLength={2000} placeholder="使用即时参考时必填" />
      </label>
      <label className="au-row">
        <input type="checkbox" required name="consent" key={selection} />
        我拥有复刻并使用这段声音的授权
      </label>
      <button className="au-primary" disabled={busy || recording || (!file && !resource)}>
        {useAfter?"保存并选用":"保存到声音库"}
      </button></>}
    </form>
  );
}
