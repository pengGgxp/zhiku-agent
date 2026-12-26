"use client";

import Link from "next/link";
import { BookOpen, CornerDownLeft, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { Conversation } from "./conversation-types";

// 只记录标识；名称和可见性始终取自本次加载的知识库列表。
export function recentIds(user: string): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(`youpu-recent-libraries:${user}`) ?? "[]");
    return Array.isArray(ids) ? ids.filter(id => typeof id === "string") : [];
  } catch { return []; }
}

export function rememberLibrary(user: string, id: string) {
  const ids = [id, ...recentIds(user).filter(value => value !== id)].slice(0, 8);
  try { localStorage.setItem(`youpu-recent-libraries:${user}`, JSON.stringify(ids)); } catch { /* 存储不可用时跳过。 */ }
}

type Library = { id: string; name: string; status: string };

export function ComposerRecent({ user, libraries, conversations, onChoose }: {
  user: string;
  libraries: Library[];
  conversations: Conversation[];
  onChoose: (item: Library) => void;
}) {
  const [ids, setIds] = useState<string[]>([]);
  useEffect(() => { setIds(recentIds(user)); }, [user]);
  const active = conversations.filter(item => item.active_request_id).slice(0, 3);
  const recent = ids.flatMap(id => libraries.filter(item => item.id === id && item.status !== "archived")).slice(0, 3);
  if (!active.length && !recent.length) return null;
  return <div className="composer-recent">
    {!!active.length && <section>
      <h3>进行中</h3>
      {active.map(item => <Link key={item.id} href={`/?conversation=${item.id}`} scroll={false}>
        <Loader2 className="spin" size={15} /><span>{item.title}</span><CornerDownLeft size={14} />
      </Link>)}
    </section>}
    {!!recent.length && <section>
      <h3>最近使用的知识库</h3>
      {recent.map(item => <button type="button" key={item.id} onClick={() => onChoose(item)}>
        <BookOpen size={15} /><span>{item.name}</span><small>引用</small>
      </button>)}
    </section>}
  </div>;
}
