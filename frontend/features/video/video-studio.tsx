"use client";

import { useEffect, useState } from "react";
import { directUpload } from "../resources/direct-upload";
import { WorkspaceHeader } from "../workspace/workspace-header";

type Job = { media: string; read: () => Promise<File> };
type Receipt = { id: string; revision: string };
type Host = { account: string; imported: (project: string, media: string, read: Job["read"]) => void };
declare global {
  interface Window { videoHost?: Host }
}

export function VideoStudio({ account }: { account: string }) {
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState("");
  const [failed, setFailed] = useState<{ message: string; retry: () => void }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const jobs = new Map<string, Job>();
    const failures = new Map<string, { job: Job; message: string }>();
    const key = (media: string) => `video-original:${account}:${media}`;
    let running = false;
    function showFailure() {
      const first = failures.values().next().value;
      setFailed(first && { message: first.message, retry() {
        failures.delete(first.job.media);
        jobs.set(first.job.media, first.job);
        showFailure();
        void drain();
      }});
    }
    async function drain() {
      if (running) return;
      running = true;
      for (const [media, job] of jobs) {
        if (signal.aborted) break;
        let name = "素材";
        try {
          if (localStorage.getItem(key(media))) continue;
          const file = await job.read();
          signal.throwIfAborted();
          name = file.name;
          setStatus(`正在上传 ${name}`);
          const receipt = await directUpload<Receipt>(file, account, {
            source: "resource_upload", conflict: "keep_both",
          }, signal, bytes => {
            if (!signal.aborted) setStatus(`${name} · ${Math.floor(bytes * 100 / file.size)}%`);
          }, () => setStatus(`正在确认 ${name}`));
          localStorage.setItem(key(media), JSON.stringify({ id: receipt.id, revision: receipt.revision }));
          setStatus("素材已存入我的资源");
        } catch (error) {
          if (signal.aborted) break;
          failures.set(media, { job, message: `${name}：${error instanceof Error ? error.message : "上传失败"}` });
          setStatus("");
          showFailure();
        } finally {
          jobs.delete(media);
        }
      }
      running = false;
    }
    window.videoHost = { account, imported(_project, media, read) {
      if (signal.aborted || jobs.has(media) || failures.has(media)) return;
      jobs.set(media, { media, read });
      void drain();
    }};
    setReady(true);
    return () => {
      controller.abort("pause");
      delete window.videoHost;
    };
  }, [account]);
  return <>
    <WorkspaceHeader title="视频工作台" context={<span role="status">{failed?.message ?? status}</span>}
      actions={failed && <button onClick={failed.retry}>重试上传</button>} />
    {ready && <iframe title="视频剪辑" src="/video-engine/projects"
      style={{ flex: 1, width: "100%", minHeight: 0, border: 0 }} allow="fullscreen" />}
  </>;
}
