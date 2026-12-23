"use client";

// 标准模型详情 · 供应线路区装配（task-96）。

import { useParams } from "next/navigation";
import { ModelLinesBoard } from "../../../../../features/models/catalog/model-lines-board";

export default function ModelLinesPage() {
  const { id } = useParams<{ id: string }>();
  return <ModelLinesBoard key={id} id={id} />;
}
