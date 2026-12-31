"use client";

import { WorkspaceShell } from "../../features/workspace/workspace-shell";
import { ImageStudio } from "../../features/images/image-studio";
import { useAuth } from "../../features/auth/session";

export default function StudioPage() {
  const { session } = useAuth();
  return <WorkspaceShell screen="studio">
    <ImageStudio key={session.user.id} account={session.user.id} />
  </WorkspaceShell>;
}
