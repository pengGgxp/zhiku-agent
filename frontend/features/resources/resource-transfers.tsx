import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../lib/http/api";
import { directUpload, discardUpload } from "./direct-upload";
import { UploadProgress } from "./upload-progress";

type Job = {
  id: string; file: File; directory: string; bytes: number;
  state: "waiting" | "running" | "confirming" | "failed" | "done";
  message?: string; conflict?: { revision?: string }; choice?: "keep_both" | "replace"; revision?: string;
};

export function useResourceTransfers(account: string, refresh: () => Promise<unknown>) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [uploadRevision, setRevision] = useState(0);
  const active = useRef<AbortController | null>(null);
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  useEffect(() => {
    setJobs([]);
    return () => { active.current?.abort("pause"); active.current = null; };
  }, [account]);
  function patch(job: Job, change: Partial<Job>) {
    setJobs(rows => rows.map(row => row.id === job.id ? { ...row, ...change } : row));
  }
  useEffect(() => {
    const job = jobs.find(row => row.state === "waiting");
    if (active.current || !job) return;
    const controller = new AbortController();
    active.current = controller;
    patch(job, { state: "running" });
    void directUpload(job.file, account, {
      source: "resource_upload", directory: job.directory, conflict: job.choice ?? "error", revision: job.revision,
    }, controller.signal, bytes => patch(job, { bytes }),
    () => patch(job, { state: "confirming", bytes: job.file.size }))
      .then(() => {
        if (active.current !== controller) return;
        patch(job, { state: "done" });
        setRevision(value => value + 1);
        void latestRefresh.current();
      })
      .catch(cause => {
        if (controller.signal.aborted) return;
        const conflict = cause instanceof ApiError
          ? (cause.detail as { conflicts?: { revision?: string }[] })?.conflicts?.[0] : undefined;
        patch(job, { state: "failed", conflict,
          message: conflict ? "存在同名文件" : cause instanceof Error ? cause.message : "上传失败" });
      })
      .finally(() => {
        if (active.current === controller) {
          active.current = null;
          // 取消时当前行已移除，也要唤醒下一项。
          setJobs(rows => [...rows]);
        }
      });
  }, [account, jobs]);
  function upload(files: File[], directory: string) {
    const added = files.map(file => ({ id: crypto.randomUUID(), file, directory, bytes: 0, state: "waiting" as const }));
    setJobs(rows => [...rows.filter(row => row.state !== "done"), ...added]);
  }
  function cancel(job: Job) {
    if (job.state === "confirming") return;
    if (job.state === "running") active.current?.abort();
    if (job.state === "failed") discardUpload(job.file, account, { source: "resource_upload", directory: job.directory });
    setJobs(rows => rows.filter(row => row.id !== job.id));
  }
  function retry(job: Job, choice?: Job["choice"]) {
    patch(job, { state: "waiting", bytes: 0, message: undefined, conflict: undefined,
      choice: choice ?? job.choice, revision: choice ? job.conflict?.revision : job.revision });
  }
  const panel = jobs.length > 0 && <details open className="resource-transfers">
    <summary>上传 {jobs.filter(job => job.state === "done").length} / {jobs.length}</summary>
    {jobs.map(job => <div key={job.id}>
      <span title={job.directory}>{job.file.name}</span>
      {job.state === "done" ? "已完成" : job.state === "waiting" ? "等待中" : job.state === "failed"
        ? <><span role="status">{job.message}</span>{job.conflict ? <>
          <button className="secondary" onClick={() => retry(job, "keep_both")}>保留两份</button>
          {job.conflict.revision && <button className="secondary" onClick={() => retry(job, "replace")}>替换</button>}
        </> : <button className="secondary" onClick={() => retry(job)}>重试</button>}</>
        : <UploadProgress file={job.file} bytes={job.bytes} confirming={job.state === "confirming"}/>}
      {job.state !== "confirming" && <button className="secondary" onClick={() => cancel(job)}>
        {job.state === "failed" || job.state === "done" ? "关闭" : "取消"}
      </button>}
    </div>)}
  </details>;
  return { panel, upload, uploadRevision };
}
