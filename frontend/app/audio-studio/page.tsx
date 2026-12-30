"use client";

import { WorkspaceHeader } from "../../features/workspace/workspace-header";
import { WorkspaceShell } from "../../features/workspace/workspace-shell";
import { AudioStudio } from "../../features/audio/audio-studio";
import { useAuth } from "../../features/auth/session";
import { useSearchParams } from "next/navigation";
import { ScriptEditor } from "../../features/audio/script-editor";
import { Suspense } from "react";
import { AudioHome } from "../../features/audio/audio-home";

export default function AudioPage() {
  return <Suspense><AudioRoute/></Suspense>;
}

function AudioRoute() {
  const { session } = useAuth();
  const params = useSearchParams();
  const work = params.get("work");
  const account = session.user.id;
  return (
    <WorkspaceShell screen="audio">
      {!work && params.has("task") && <WorkspaceHeader title="音频工作台" />}
      {work ? <ScriptEditor key={`${account}:${work}`} account={account} id={work}/>
        : params.has("task") ? <AudioStudio key={account} account={account}/>
        : <AudioHome key={account} account={account} initial={params.has("voices")?2:params.has("list")?1:0}/>}
    </WorkspaceShell>
  );
}
