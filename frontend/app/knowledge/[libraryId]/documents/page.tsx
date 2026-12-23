"use client";

import { useParams } from "next/navigation";
import KnowledgeWorkspace from "../../../../features/workspace/workspace-home";

export default function KnowledgeDocumentsPage() {
  const { libraryId } = useParams<{ libraryId: string }>();
  return <KnowledgeWorkspace screen="knowledge" libraryId={libraryId} view="documents" />;
}
