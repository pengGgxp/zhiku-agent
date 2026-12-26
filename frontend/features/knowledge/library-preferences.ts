import { useState, useEffect } from "react";
import { recentIds } from "../chat/composer-recent";
import type { KnowledgeBase } from "../workspace/workspace-types";

export const colors = ["#648777", "#6486ac", "#ae7849", "#9272aa", "#ad6879"];
type Preferences = Record<string, { pinned?: boolean; color?: number }>;
export function useLibraryPreferences(user: string) {
  const key = `knowledge-catalog:${user}`;
  const [prefs, setPrefs] = useState<Preferences>({});
  const [recent, setRecent] = useState<string[]>([]);
  const [tab, setTab] = useState("all");
  const [sort, setSort] = useState("recent");
  useEffect(() => {
    setRecent(recentIds(user));
    try {
      setPrefs(JSON.parse(localStorage.getItem(key) ?? "{}") ?? {});
    } catch {
      setPrefs({});
    }
  }, [user, key]);
  function change(id: string, patch: Preferences[string]) {
    const next = { ...prefs, [id]: { ...prefs[id], ...patch } };
    setPrefs(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* 存储不可用时只在本次访问生效。 */
    }
  }
  function list(items: KnowledgeBase[]) {
    const position = (id: string) => (recent.includes(id) ? recent.indexOf(id) : Infinity);
    return items
      .filter((d) => tab === "all" || (tab === "recent" ? recent.includes(d.id) : prefs[d.id]?.pinned))
      .sort(
        (a, b) =>
          Number(!!prefs[b.id]?.pinned) - Number(!!prefs[a.id]?.pinned) ||
          (sort === "name"
            ? a.name.localeCompare(b.name, "zh")
            : sort === "recent"
              ? position(a.id) - position(b.id)
              : 0) ||
          (b.created_at ?? "").localeCompare(a.created_at ?? ""),
      );
  }
  return { prefs, change, list, tab, setTab, sort, setSort };
}
