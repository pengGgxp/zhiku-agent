import type { IApi, IParsedEntity } from "@svar-ui/react-filemanager";
import type { ResourceEntry } from "./willow-entries";

/** SVAR 用带前导斜杠的路径当 id，资源库接口用不带斜杠的相对路径。 */
export function toPath(id: string) {
  return id === "/" ? "" : id.replace(/^\//, "");
}

export function toId(path: string) {
  return path ? `/${path}` : "/";
}

/** 从 SVAR 实体还原一个用于详情与操作的条目。 */
export function entryOf(entity: IParsedEntity | null | undefined, kind: "file" | "directory"): ResourceEntry | null {
  if (!entity) return null;
  const path = toPath(String(entity.id));
  const name = entity.name || path.split("/").pop() || "我的资源";
  return {
    kind,
    name,
    path,
    size_bytes: typeof entity.size === "number" ? entity.size : undefined,
    updated_at: entity.date instanceof Date && !Number.isNaN(entity.date.getTime()) ? entity.date.toISOString() : undefined,
    content_type: typeof entity.contentType === "string" ? entity.contentType : undefined,
    source: typeof entity.source === "string" ? entity.source : undefined,
    revision: typeof entity.revision === "string" ? entity.revision : null,
  };
}

/** 列表中当前选中的项目；多选时返回多个，空选中返回空数组。 */
export function readSelection(directory: IApi) {
  const state = directory.getState();
  const panel = state.panels?.[state.activePanel ?? 0];
  const ids = (panel?.selected ?? []).filter(Boolean);
  return {
    path: toPath(String(panel?.path ?? "/")),
    entries: ids
      .map((id) => directory.getFile(String(id)))
      .filter((entity): entity is IParsedEntity => Boolean(entity))
      .map((entity) => entryOf(entity, entity.type === "folder" ? "directory" : "file")!),
  };
}
