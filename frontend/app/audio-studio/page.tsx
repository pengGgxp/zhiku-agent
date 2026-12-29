"use client";

import { WorkspaceHeader } from "../../features/workspace/workspace-header";
import { WorkspaceShell } from "../../features/workspace/workspace-shell";
import { AudioStudio } from "../../features/audio/audio-studio";
import { useAuth } from "../../features/auth/session";
import { redirect, useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { AudioHome } from "../../features/audio/audio-home";

export default function AudioPage() {
  return <Suspense><AudioRoute/></Suspense>;
}

function AudioRoute() {
  const { session } = useAuth();
  const params = useSearchParams();
  const work = params.get("work");
  if (work) redirect(`/?chat=1&audio=${encodeURIComponent(work)}`);
  const account = session.user.id;
  return (
    <WorkspaceShell screen="audio">
      <WorkspaceHeader title="音频工作台" />
      {params.has("voices") || params.has("task") ? <AudioStudio key={account} account={account}/>
        : <AudioHome key={account} account={account}/>}
    </WorkspaceShell>
  );
}
