"use client";

import { WorkspaceHeader } from "../../features/workspace/workspace-header";
import { WorkspaceShell } from "../../features/workspace/workspace-shell";
import { ImageStudio } from "../../features/images/image-studio";
import { useAuth } from "../../features/auth/session";

export default function StudioPage() {
  const { session } = useAuth();
  return <WorkspaceShell screen="studio">
    <WorkspaceHeader title="图片工作台" />
    <ImageStudio key={session.user.id} account={session.user.id} />
  </WorkspaceShell>;
}
