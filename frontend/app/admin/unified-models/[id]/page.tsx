"use client";

// 标准模型详情 · 概览区装配（task-96）：标题与五分区导航由 layout 统一提供。

import { useParams } from "next/navigation";
import { ModelOverviewBoard } from "../../../../features/models/catalog/model-overview-board";

export default function UnifiedModelDetailPage() {
  const { id } = useParams<{ id: string }>();
  return <ModelOverviewBoard key={id} id={id} />;
}
