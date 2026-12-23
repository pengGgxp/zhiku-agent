"use client";

// 标准模型详情 · 设置区装配（task-96）：标题与五分区导航由 layout 统一提供。

import { useParams } from "next/navigation";
import { ModelSettingsBoard } from "../../../../../features/models/catalog/model-settings-board";

export default function UnifiedModelSettingsPage() {
  const { id } = useParams<{ id: string }>();
  return <ModelSettingsBoard key={id} id={id} />;
}
