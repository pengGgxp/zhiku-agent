"use client";

import { useEffect, useState } from "react";
import { directUpload } from "../resources/direct-upload";
import { WorkspaceHeader } from "../workspace/workspace-header";
import { projectSync, type Receipt } from "./project-sync";

type Job = { project: string; media: string; read: () => Promise<File> };
type Host = ReturnType<typeof projectSync> & { account: string; imported: (project: string, media: string, read: Job["read"]) => void };
declare global {
  interface Window { videoHost?: Host }
}

export function VideoStudio({ account }: { account: string }) {
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState("");
  const [syncError, setSyncError] = useState("");
  const [failed, setFailed] = useState<{ message: string; retry: () => void }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const sync = projectSync(account, signal, setSyncError);
    const jobs = new Map<string, Job>();
    const failures = new Map<string, { job: Job; message: string }>();
    const key = (media: string) => `video-original:${account}:${media}`;
    let running = false;
    function showFailure() {
      const first = failures.values().next().value;
      setFailed(first && { message: first.message, retry() {
        failures.delete(`${first.job.project}:${first.job.media}`);
        jobs.set(`${first.job.project}:${first.job.media}`, first.job);
        showFailure();
        void drain();
      }});
    }
    async function drain() {
      if (running) return;
      running = true;
      for (const [token, job] of jobs) {
        const {project, media} = job;
        if (signal.aborted) break;
        let name = "素材";
        try {
          const previous = localStorage.getItem(key(media));
          if (previous) {
            await sync.link(project, media, JSON.parse(previous));
            continue;
          }
          const file = await job.read();
          signal.throwIfAborted();
          name = file.name;
          setStatus(`正在上传 ${name}`);
          const receipt = await directUpload<Receipt>(file, account, {
            source: "resource_upload", conflict: "keep_both",
          }, signal, bytes => {
            if (!signal.aborted) setStatus(`${name} · ${Math.floor(bytes * 100 / file.size)}%`);
          }, () => setStatus(`正在确认 ${name}`));
          const ref = { id: receipt.id, revision: receipt.revision };
          localStorage.setItem(key(media), JSON.stringify(ref));
          await sync.link(project, media, ref);
          setStatus("素材已存入我的资源");
        } catch (error) {
          if (signal.aborted) break;
          failures.set(token, { job, message: `${name}：${error instanceof Error ? error.message : "上传失败"}` });
          setStatus("");
          showFailure();
        } finally {
          jobs.delete(token);
        }
      }
      running = false;
    }
    window.videoHost = { ...sync, account, imported(project, media, read) {
      const token = `${project}:${media}`;
      if (signal.aborted || jobs.has(token) || failures.has(token)) return;
      jobs.set(token, { project, media, read });
      void drain();
    }};
    setReady(true);
    return () => {
      controller.abort("pause");
      delete window.videoHost;
    };
  }, [account]);
  return <>
    <WorkspaceHeader title="视频工作台" context={<span role="status">{syncError || (failed?.message ?? status)}</span>}
      actions={failed && <button onClick={failed.retry}>重试上传</button>} />
    {ready && <iframe title="视频剪辑" src="/video-engine/projects"
      style={{ flex: 1, width: "100%", minHeight: 0, border: 0 }} allow="fullscreen" />}
  </>;
}
