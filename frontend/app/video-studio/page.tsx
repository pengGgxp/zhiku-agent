"use client";

import { useAuth } from "../../features/auth/session";
import { VideoStudio } from "../../features/video/video-studio";
import { WorkspaceShell } from "../../features/workspace/workspace-shell";

export default function VideoPage() {
  const { session } = useAuth();
  return <WorkspaceShell screen="video">
    <VideoStudio key={session.user.id} account={session.user.id} />
  </WorkspaceShell>;
}
