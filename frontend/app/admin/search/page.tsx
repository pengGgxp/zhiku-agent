"use client";

// 联网搜索管理：仅装配内容组件，业务实现位于 features/admin-resources。
import { SearchBoard } from "../../../features/search/search-board";

export default function SearchSettingsPage() {
  return <SearchBoard />;
}
