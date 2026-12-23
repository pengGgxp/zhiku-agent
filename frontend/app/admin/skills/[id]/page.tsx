import { SkillEditorBoard } from "../../../../features/extensions/skills/skill-editor-board";

export default async function SkillDetailPage({ params }: { params: Promise<{ id: string }> }) {
  return <SkillEditorBoard id={(await params).id} />;
}
