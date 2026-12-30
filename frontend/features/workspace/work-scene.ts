export type WorkIdentity = { kind: string; id: string; title?: string };
export type Layout = "split" | "floating" | "hidden" | "chat";
export type Scene<T extends WorkIdentity> = {
  tabs: T[];
  active: number;
  layout: Layout;
  expanded: boolean;
  ratio?: number;
  previous?: "split" | "floating";
};

export function sameWork(left: WorkIdentity, right: WorkIdentity) {
  return left.kind === right.kind && left.id === right.id;
}

export function openTab<T extends WorkIdentity>(scene: Scene<T>, work: T): Scene<T> {
  const index = scene.tabs.findIndex(tab => sameWork(tab, work));
  return {
    ...scene,
    tabs: index < 0 ? [...scene.tabs, work] : scene.tabs,
    active: index < 0 ? scene.tabs.length : index,
    layout: scene.layout === "chat" ? "split" : scene.layout,
  };
}

export function closeTab<T extends WorkIdentity>(scene: Scene<T>, index: number): Scene<T> {
  const tabs = scene.tabs.filter((_, position) => position !== index);
  const active = index < scene.active ? scene.active - 1 : Math.min(scene.active, tabs.length - 1);
  return { ...scene, tabs, active };
}

export function readScene<T extends WorkIdentity>(key: string, resolve: (work: WorkIdentity) => T | undefined): Scene<T> {
  const empty: Scene<T> = { tabs: [], active: -1, layout: "split", expanded: false };
  if (!key) return empty;
  try {
    const stored = JSON.parse(localStorage.getItem(key) || "null");
    if (!Array.isArray(stored?.tabs)) return empty;
    const scene = stored.tabs.reduce((state: Scene<T>, item: WorkIdentity) => {
      const work = typeof item?.id === "string" && item.id && resolve(item);
      if (work && typeof item.title === "string") work.title = item.title;
      return work ? openTab(state, work) : state;
    }, empty) as Scene<T>;
    const selected = stored.tabs[stored.active];
    const index = selected ? scene.tabs.findIndex(tab => sameWork(tab, selected)) : -1;
    return { ...scene, active: index >= 0 ? index : scene.active,
      expanded: stored.expanded === true,
      ratio: Number.isFinite(stored.ratio) ? Math.min(.85, Math.max(.15, stored.ratio)) : undefined,
      previous: stored.previous === "floating" ? "floating" : "split",
      layout: ["split", "floating", "hidden", "chat"].includes(stored.layout) ? stored.layout : "split" };
  } catch { return empty; }
}

export function saveScene(key: string, scene: Scene<WorkIdentity>) {
  if (!key) return;
  try {
    if (!scene.tabs.length) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify({ active: scene.active, layout: scene.layout,
      ratio: scene.ratio, previous: scene.previous, expanded: scene.expanded,
      tabs: scene.tabs.map(({ kind, id, title }) => ({ kind, id, title })) }));
  } catch { /* 存储不可用时仍允许编辑。 */ }
}
