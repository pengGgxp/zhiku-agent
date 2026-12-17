"use client";

// 模型详情「用量」页：仅装配内容组件，业务实现位于 features/admin-operations。
import { useParams } from "next/navigation";
import { ModelUsageDetailBoard } from "../../../../../features/admin-operations/model-usage-detail-board";

export default function ModelUsagePage() {
  const { id } = useParams<{ id: string }>();
  return <ModelUsageDetailBoard key={id} id={id} />;
}
