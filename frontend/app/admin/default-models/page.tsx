"use client";

import { useSearchParams } from "next/navigation";
import { DefaultModelsBoard } from "../../../features/models/providers/default-models-board";

/** 默认模型总页：问答默认线路、图片默认模型、检索默认模型。 */
export default function DefaultModelsPage() {
  const params = useSearchParams();
  // `?section=image-review`：概览待办直达待核对图片任务区。
  // `?section=search`：旧「检索默认模型」入口直达检索区。
  const section = params.get("section") ?? "";
  return <DefaultModelsBoard section={section} />;
}
