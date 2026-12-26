"use client";

import { ResourceLibrary } from "../../features/resources/resource-library";
import { WorkspaceHeader } from "../../features/workspace/workspace-header";
import { WorkspaceShell } from "../../features/workspace/workspace-shell";
import { AdminChangesBoundary } from "../../features/admin/admin-changes";
import "../../features/admin/platform-content.css";

export default function ResourcesPage() {
  return (
    <AdminChangesBoundary guardHistory>
      <WorkspaceShell screen="files">
        <WorkspaceHeader title="我的资源" />
        <div className="workspace-body workspace-files-page">
          <ResourceLibrary />
        </div>
      </WorkspaceShell>
    </AdminChangesBoundary>
  );
}
