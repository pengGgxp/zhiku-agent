"use client";

import Link from "next/link";
import { useState } from "react";
import { PanelLeftClose } from "lucide-react";
import { OtherPageHistory } from "../chat/conversation-navigation";
import { useUiStore } from "./ui-store";
import { AccountButton } from "../auth/auth";
import type { WorkspaceScreen } from "./workspace-types";
import { UploadTaskEntry } from "../knowledge/uploads/document-uploads";
import { SiteAnnouncementEntry } from "./site-announcement";
import { SuggestionEntry } from "../site/suggestion";
import { Dialog } from "../../components/ui/dialog";
import { BrandMark } from "../../components/ui/brand-mark";
import { Tooltip } from "../../components/ui/tooltip";

export function WorkspaceSidebar({ screen, mobile, navigationTargetRef, onNavigate }: {
  screen: WorkspaceScreen;
  mobile: boolean;
  navigationTargetRef: (element: HTMLDivElement | null) => void;
  onNavigate: () => void;
}) {
  const [versionOpen, setVersionOpen] = useState(false);
  const setCollapsed = useUiStore(state => state.setCollapsed);
  return <>
    <aside className="workspace-sidebar" aria-label="工作空间导航">
      {!mobile && <div className="workspace-brand">
        <Link href="/" aria-label="有谱，进入对话"><BrandMark size={24} />有谱</Link>
        <Tooltip content="收起侧栏 (Ctrl/⌘ B)">
          <button className="icon-button" data-collapse-sidebar aria-label="收起侧栏" aria-expanded onClick={() => {
            setCollapsed(true);
            requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-expand-sidebar]")?.focus());
          }}><PanelLeftClose size={17} /></button>
        </Tooltip>
      </div>}
      <div className="workspace-navigation" ref={screen === "chat" ? navigationTargetRef : undefined}>
        {screen !== "chat" && <OtherPageHistory screen={screen} />}
      </div>
      <div className="workspace-utilities">
        <div className="workspace-shortcuts">
          <SiteAnnouncementEntry compact onOpen={onNavigate} />
          <UploadTaskEntry compact onOpen={onNavigate} />
          <SuggestionEntry compact onOpen={onNavigate} />
        </div>
        <AccountButton />
        {process.env.NEXT_PUBLIC_TEST_VERSION && <div className="sidebar-footer workspace-context-footer">
          <button type="button"
            className="test-environment-version"
            onClick={() => setVersionOpen(true)}>
            测试环境 · {process.env.NEXT_PUBLIC_TEST_VERSION} · {process.env.NEXT_PUBLIC_GIT_COMMIT?.slice(0, 7)}
          </button>
        </div>}
      </div>
    </aside>
    {versionOpen && <Dialog title="测试环境" onClose={() => setVersionOpen(false)}>
      <p>{process.env.NEXT_PUBLIC_TEST_VERSION}</p>
      <p style={{ overflowWrap: "anywhere" }}>{process.env.NEXT_PUBLIC_GIT_COMMIT}</p>
    </Dialog>}
  </>;
}
