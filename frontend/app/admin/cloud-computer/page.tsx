"use client";

// 云电脑管理：仅装配内容组件，业务实现位于 features/admin-resources。
import { CloudComputerBoard } from "../../../features/admin-resources/cloud-computer-board";

export default function CloudComputerSettingsPage() {
  return <CloudComputerBoard />;
}
