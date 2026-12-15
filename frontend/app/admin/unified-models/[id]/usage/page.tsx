"use client";

import { useParams } from "next/navigation";
import { ModelUsageBoard } from "../usage-board";

export default function ModelUsagePage() {
  const { id } = useParams<{ id: string }>();
  return <ModelUsageBoard key={id} id={id} />;
}
