import { ApiError, request } from "../../lib/http/api";

type Destination = { source: "resource_upload" | "chat_upload" | "audio_transcription" | "image_asset" | "video_asset"; directory?: string;
  conflict?: "error" | "keep_both" | "replace"; revision?: string };
type Checkpoint = { id: string; hashes: Record<number, string> };
type Session<T> = { id: string; part_size: number; parts: number[]; sealed: boolean; result?: T };
const active = new Set<string>();

function checkpointKey(file: File, account: string, target: Destination) {
  return `file-upload:${JSON.stringify([account, target.source, target.directory, file.name, file.size, file.lastModified])}`;
}

export function discardUpload(file: File, account: string, target: Destination) {
  try {
    const key = checkpointKey(file, account, target);
    if (active.has(key)) return;
    const saved = JSON.parse(sessionStorage.getItem(key) || "null");
    sessionStorage.removeItem(key);
    if (/^[a-f0-9-]{36}$/.test(saved?.id)) {
      void request(`/file-uploads/${saved.id}`, { method: "DELETE", keepalive: true }).catch(() => {});
    }
  } catch { /* 存储不可用时由过期任务清理。 */ }
}

function put(url: string, blob: Blob, signal: AbortSignal, progress: (bytes: number) => void) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open("PUT", url);
    xhr.timeout = 600_000;
    xhr.upload.onprogress = event => progress(Math.min(event.loaded, blob.size));
    xhr.onload = () => xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error("上传失败，请重试"));
    xhr.onerror = xhr.ontimeout = () => reject(new Error("上传中断，请检查网络后重试"));
    xhr.onabort = () => reject(signal.reason);
    xhr.onloadend = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort);
    xhr.send(blob);
  });
}

export async function directUpload<T>(file: File, account: string, target: Destination,
  signal: AbortSignal, progress: (bytes: number) => void, confirming = () => {}): Promise<T> {
  if (!file.size) throw new Error("文件为空，请重新选择");
  const key = checkpointKey(file, account, target);
  if (active.has(key)) throw new Error("此文件正在上传");
  active.add(key);
  try {
    return await transfer<T>(key, file, target, signal, progress, confirming);
  } finally {
    active.delete(key);
  }
}

async function transfer<T>(key: string, file: File, target: Destination,
  signal: AbortSignal, progress: (bytes: number) => void, confirming: () => void): Promise<T> {
  let checkpoint: Checkpoint = { id: crypto.randomUUID(), hashes: {} };
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || "null");
    if (saved?.hashes && /^[a-f0-9-]{36}$/.test(saved.id)) {
      checkpoint = saved;
      if (target.source === "resource_upload" && target.conflict === "error" && saved.conflict) {
        target = { ...target, conflict: saved.conflict, revision: saved.revision };
      }
    }
  } catch { /* 浏览器禁用存储时仍可上传。 */ }
  function save(clear = false) {
    try {
      if (clear) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify({ ...checkpoint, conflict: target.conflict, revision: target.revision }));
    } catch { /* 不阻塞传输。 */ }
  }
  const root = `/file-uploads/${checkpoint.id}`;
  let submitted = false;
  save();
  try {
    // 等待创建回执后再取消，避免清理请求先于预占到达。
    const session = await request<Session<T>>("/file-uploads", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...target, request_id: checkpoint.id, filename: file.name, size_bytes: file.size }) });
    signal.throwIfAborted();
    const uploaded = new Set(session.parts);
    const count = Math.ceil(file.size / session.part_size);
    let done = 0;
    for (let number = 1; number <= count; number++) {
      signal.throwIfAborted();
      const start = (number - 1) * session.part_size;
      const blob = file.slice(start, start + session.part_size);
      // 逐片核对重新选择的文件，防止同名、同大小和相同修改时间造成内容拼接。
      const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
      const digest = Array.from(new Uint8Array(hash), v => v.toString(16).padStart(2, "0")).join("");
      if (session.result || session.sealed || uploaded.has(number)) {
        if (checkpoint.hashes[number] !== digest) {
          save(true);
          if (!session.result) await request(root, { method: "DELETE" });
          throw new Error("文件内容已变化，请重试以重新上传");
        }
      } else {
        checkpoint.hashes[number] = digest;
        save();
        const signed = await request<{ url: string }>(`${root}/parts/${number}`, { method: "POST", signal });
        await put(signed.url, blob, signal, bytes => progress(done + bytes));
      }
      done += blob.size;
      progress(done);
    }
    signal.throwIfAborted();
    if (session.result) { save(true); return session.result; }
    // 提交后只能核实结果，断开浏览器请求无法撤销服务端覆盖。
    submitted = true;
    confirming();
    const result = await request<T>(`${root}/complete`, { method: "POST" }).catch(async cause => {
      if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) throw cause;
      const receipt = await request<{ result?: T }>(root);
      if (receipt.result) return receipt.result;
      throw cause;
    });
    save(true);
    return result;
  } catch (cause) {
    if (cause instanceof ApiError && [404, 410].includes(cause.status) && !signal.aborted) {
      save(true);
      if (cause.status === 410) return transfer(key, file, target, signal, progress, confirming);
    }
    if (submitted && (!(cause instanceof ApiError) || !cause.status || cause.status >= 500))
      throw new Error("暂时无法确认上传结果，请重试核对");
    const discard = (!submitted && signal.aborted && signal.reason !== "pause") || (cause instanceof ApiError && [409, 415, 422].includes(cause.status));
    if (discard) save(true);
    await request(`${root}?resumable=${!discard}`, { method: "DELETE", keepalive: true }).catch(() => {});
    throw cause;
  }
}
