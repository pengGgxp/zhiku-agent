"use client";

import { useParams } from "next/navigation";
import { PreviewSurface } from "../../../features/cloud-computer/cloud-preview";
import { CloudComputerProvider } from "../../../features/cloud-computer/cloud-computer-context";
import { useAuth } from "../../../features/auth/session";

export default function PreviewPage() {
  const { id } = useParams<{ id: string }>();
  const { session } = useAuth();
  return <CloudComputerProvider key={`${session.user.id}:${id}`}
    scope={{ userId: session.user.id, conversationId: null, previewId: id }}>
    <PreviewSurface id={id} standalone />
  </CloudComputerProvider>;
}
