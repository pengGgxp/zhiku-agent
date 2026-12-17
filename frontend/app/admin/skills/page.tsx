"use client";

// 技能管理列表：仅装配内容组件，业务实现位于 features/admin-resources。
import { SkillsBoard } from "../../../features/admin-resources/skills-board";

export default function SkillsPage() {
  return <SkillsBoard />;
}
