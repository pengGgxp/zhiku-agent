"use client";

import { WorkspaceHeader } from "../../features/workspace/workspace-header";
import { WorkspaceShell } from "../../features/workspace/workspace-shell";
import { AudioStudio } from "../../features/audio/audio-studio";
import { useAuth } from "../../features/auth/session";

export default function AudioPage() {
  const { session } = useAuth();
  return (
    <WorkspaceShell screen="audio">
      <WorkspaceHeader title="音频工作台" />
      <AudioStudio key={session.user.id} account={session.user.id} />
    </WorkspaceShell>
  );
}
