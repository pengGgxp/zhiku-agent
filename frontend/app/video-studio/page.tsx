"use client";

import { WorkspaceHeader } from "../../features/workspace/workspace-header";
import { useAuth } from "../../features/auth/session";
import { VideoStudio } from "../../features/video/video-studio";
import { WorkspaceShell } from "../../features/workspace/workspace-shell";

export default function VideoPage() {
  const { session } = useAuth();
  return <WorkspaceShell screen="video">
    <WorkspaceHeader title="视频生成" />
    <VideoStudio key={session.user.id} account={session.user.id} />
  </WorkspaceShell>;
}
