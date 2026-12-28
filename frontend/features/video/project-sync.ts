import { request } from "../../lib/http/api";

type Document = { id: string; name: string; updatedAt: number };
type Snapshot = { revision: number; document: Document };
export type Receipt = { id: string; revision: string };

export function projectSync(account: string, signal: AbortSignal, report: (message: string) => void) {
  const pending = new Map<string, Promise<void>>();
  const opened = new Set<string>();
  const url = (id: string) => `/video-projects/${encodeURIComponent(id)}`;
  const key = (id: string) => `video-sync:${account}:${id}`;
  const versions = new Map<string, number>();
  function version(id: string) {
    if (!versions.has(id)) versions.set(id, Number(localStorage.getItem(key(id)) || 0));
    return versions.get(id)!;
  }
  function record(id: string, revision: number) {
    versions.set(id, revision);
    localStorage.setItem(key(id), String(revision));
  }
  function save(document: Document) {
    const id = document.id;
    opened.add(id);
    version(id);
    const payload = JSON.stringify(document);
    localStorage.setItem(`${key(id)}:pending`, "1");
    // 串行发送同一项目快照，防止保存回执乱序覆盖新版本。
    const writing = (pending.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const result = await request<{revision: number}>(url(id), {
        method: "PUT", signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({revision: version(id), document: JSON.parse(payload)}),
      });
      record(id, result.revision);
      if (pending.get(id) === writing) {
        localStorage.removeItem(`${key(id)}:pending`);
        report("");
      }
    });
    pending.set(id, writing);
    void writing.catch(error => { if (!signal.aborted) report(error.message); });
  }
  return {
    save,
    async open(document: Document) {
      const id = document.id;
      if (opened.has(id)) return document;
      opened.add(id);
      if (!version(id) || localStorage.getItem(`${key(id)}:pending`)) {
        save(document);
        return document;
      }
      try {
        const remote = await request<Snapshot>(url(id), { signal });
        if (!pending.has(id) && remote.revision > version(id)) {
          record(id, remote.revision);
          return remote.document;
        }
      } catch {
        report("暂时无法同步，已打开本地项目");
      }
      return document;
    },
    async link(project: string, media: string, receipt: Receipt) {
      await pending.get(project);
      await request(`${url(project)}/originals/${encodeURIComponent(media)}`, {
        method: "PUT", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(receipt),
      });
    },
  };
}
