"use client";
import type { ReactNode } from "react";
import { WorkspaceShell } from "../../features/workspace/workspace-shell";
import { useAuth } from "../../features/auth/session";
import { AdminChangesBoundary } from "../../features/admin/admin-changes";
import "../../features/admin/platform-content.css";
import "../../features/extensions/extensions.css";

export default function ExtensionsLayout({ children }: { children: ReactNode }) {
  const { session } = useAuth();
  return <AdminChangesBoundary guardHistory key={session.user.id}>
    <WorkspaceShell screen="extensions">{children}</WorkspaceShell>
  </AdminChangesBoundary>;
}
