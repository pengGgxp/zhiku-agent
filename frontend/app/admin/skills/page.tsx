"use client";

// 技能管理列表：仅装配内容组件，业务实现位于 features/admin-resources。
import { SkillsBoard } from "../../../features/extensions/skills/skills-board";

export default function SkillsPage() {
  return <SkillsBoard />;
}
