import { FileReaderSession } from "../resources/file-preview-access";
import type { ResourceFile } from "../resources/resource-library";

export const formats = ".txt,.md,.docx,.pdf";

async function pdfText(blob: Blob, signal: AbortSignal) {
  // 直接加载与 worker 同版本的浏览器模块，避免打包器改写 PDF.js 的模块初始化。
  const url = "/pdf.min.mjs";
  const pdf: typeof import("pdfjs-dist") = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ url);
  pdf.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
  const data = await blob.arrayBuffer();
  signal.throwIfAborted();
  const loading = pdf.getDocument({ data, isEvalSupported: false });
  const cancel = () => void loading.destroy();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const doc = await loading.promise;
    const pages: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      signal.throwIfAborted();
      const page = await doc.getPage(i);
      const { items } = await page.getTextContent();
      pages.push(items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join("").trim());
      page.cleanup();
    }
    return pages.join("\n\n");
  } catch (e) {
    if (e instanceof Error && e.name === "PasswordException") throw Error("PDF 有打开密码，请先移除密码。");
    throw Error("无法读取 PDF，请重新导出或粘贴文字。");
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!signal.aborted) await loading.destroy();
  }
}

export async function manuscript(source: File | ResourceFile, account: string, signal: AbortSignal) {
  const name = source instanceof File ? source.name : source.path.split("/").pop()!;
  const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
  if (!formats.split(",").includes(ext)) throw Error("请选择 TXT、Markdown、DOCX 或文字版 PDF。");
  let blob: Blob;
  if (source instanceof File) blob = source;
  else {
    const reader = new FileReaderSession({type:"resource",id:source.id,name}, account, signal);
    await reader.validate();
    if (name !== reader.access.filename) throw Error("文档已更名，请重新选择。");
    blob = await reader.read();
  }
  let text: string;
  if (ext === ".pdf") text = await pdfText(blob, signal);
  else if (ext === ".docx") text = await (await import("../resources/office-preview")).wordText(blob, signal);
  else {
    const bytes = await blob.arrayBuffer();
    try { text = new TextDecoder("utf-8", {fatal:true}).decode(bytes); }
    catch { throw Error("无法识别编码，请将文稿另存为 UTF-8。"); }
  }
  if (!text.trim() || text.includes("\0")) throw Error("没有读到正文，请使用文字版文档或直接粘贴文字。");
  return text.replace(/\r\n?/g, "\n");
}
