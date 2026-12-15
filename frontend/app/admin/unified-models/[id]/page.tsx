"use client";

import { useParams } from "next/navigation";
import { UnifiedModelEditor } from "./unified-model-editor";

export default function UnifiedModelDetailPage() {
  const { id } = useParams<{ id: string }>();
  return <UnifiedModelEditor key={id} id={id} />;
}
