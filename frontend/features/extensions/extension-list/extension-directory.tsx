"use client";

import { useSearchParams } from "next/navigation";
import { WorkspaceHeader, WorkspaceSkeleton } from "../../workspace/workspace-header";
import { ExtensionHub } from "./extension-hub";

export function ExtensionDirectory({ marketRoute = false }: { marketRoute?: boolean }) {
  const params = useSearchParams();
  return <ExtensionHub market={marketRoute || params.get("view") === "market"} />;
}

export function ExtensionDirectoryFallback() {
  return <><WorkspaceHeader title="扩展" />
    <div className="workspace-body extension-page"><div className="extension-list-content"><WorkspaceSkeleton /></div></div>
  </>;
}
