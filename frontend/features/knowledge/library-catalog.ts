import type { KnowledgeBase } from "../workspace/workspace-types";

export const LIBRARY_STATUS: Record<string, string> = {
  draft: "草稿",
  processing: "处理中",
  ready: "可用",
  error: "处理失败",
  archived: "已归档",
};

export function filterLibraries(libraries: KnowledgeBase[], librarySearch: string, selectedTags: string[], statusFilter: string) {
  return libraries.filter((item) => {
    const matchesSearch = [item.name, item.description || "", ...item.tags]
      .join(" ")
      .toLowerCase()
      .includes(librarySearch.toLowerCase());
    // 状态筛选与搜索、标签并列叠加：全部 / 可用 / 已归档。
    const matchesStatus = statusFilter === "all" || item.status === statusFilter;
    // 同一分面内的多个标签按「任一命中」处理：多选扩大而不是收窄目录结果。
    const matchesTags = !selectedTags.length ||
      item.tags.some((tag) => selectedTags.includes(tag.trim()));
    return matchesSearch && matchesTags && matchesStatus;
  });
}
