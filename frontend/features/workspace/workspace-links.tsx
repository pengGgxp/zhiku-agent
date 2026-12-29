"use client";

import Link from "next/link";
import { BookOpen, ChevronDown, Files, Film, ImagePlus, AudioLines, Puzzle } from "lucide-react";
import { useUiStore } from "./ui-store";
import type { WorkspaceScreen } from "./workspace-types";

const destinations = [
  { mode: "catalog", href: "/knowledge", label: "知识库", icon: BookOpen },
  { mode: "files", href: "/resources", label: "我的资源", icon: Files },
  { mode: "studio", href: "/image-studio", label: "图片工作台", icon: ImagePlus },
  { mode: "video", href: "/video-studio", label: "视频生成", icon: Film },
  { mode: "audio", href: "/audio-studio", label: "音频工作台", icon: AudioLines },
  { mode: "extensions", href: "/extensions", label: "扩展", icon: Puzzle },
] as const;

export function WorkspaceLinks({ screen }: { screen: WorkspaceScreen }) {
  const mode = screen === "knowledge" ? "catalog" : screen;
  const { historyHidden, toggleHistory, setSidebarOpen } = useUiStore();
  return <>
    <nav className="workspace-links" aria-label="工作空间">
      <h2>工作空间</h2>
      {destinations.map(({ mode: itemMode, href, label, icon: Icon }) => (
        <Link key={itemMode} href={href} scroll={false} onNavigate={() => setSidebarOpen(false)}
          aria-current={mode === itemMode ? "page" : undefined}>
          <Icon size={16} aria-hidden />{label}
        </Link>
      ))}
    </nav>
    <button className="recent-toggle" aria-expanded={!historyHidden} aria-controls="recent-chats" onClick={toggleHistory}>
      最近对话<ChevronDown size={13} aria-hidden />
    </button>
  </>;
}
