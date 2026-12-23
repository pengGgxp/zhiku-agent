"use client";

// 文件存储管理：仅装配两个内容组件（存储连接、额度与套餐），业务实现位于 features/admin-resources。
// 页签切换前统一做未保存拦截，避免离开正在编辑的草稿。
import { useState } from "react";
import { HardDrive, PlugZap } from "lucide-react";
import * as Tabs from "../../../components/ui/tabs";
import { AdminHeading } from "../../../features/admin/admin-ui";
import { StorageConnectionBoard } from "../../../features/resources/storage/storage-connection-board";
import { StorageQuotaBoard } from "../../../features/resources/storage/storage-quota-board";

type BoardState = { dirty: boolean; busy: boolean };

export default function StoragePage() {
  const [tab, setTab] = useState("quotas");
  const [pending, setPending] = useState("");
  const [state, setState] = useState<BoardState>({ dirty: false, busy: false });

  function switchTab(value: string) {
    if (state.busy) return;
    if (state.dirty) setPending(value);
    else setTab(value);
  }

  return <>
    <AdminHeading title="文件存储" />
    {pending && <div className="admin-inline-confirm" role="alert"><span>有尚未保存的修改，要放弃吗？</span>
      <button className="secondary" onClick={() => setPending("")}>继续编辑</button>
      <button className="danger" onClick={() => { setState({ dirty: false, busy: false }); setTab(pending); setPending(""); }}>放弃修改</button></div>}
    <Tabs.Root value={tab} onValueChange={switchTab}>
      <Tabs.List className="model-detail-tabs quota-tabs" aria-label="存储设置">
        <Tabs.Trigger value="connection"><PlugZap size={18} />存储连接</Tabs.Trigger>
        <Tabs.Trigger value="quotas"><HardDrive size={18} />额度与套餐</Tabs.Trigger>
      </Tabs.List>
      <Tabs.Content value="connection"><StorageConnectionBoard onState={setState} /></Tabs.Content>
      <Tabs.Content value="quotas"><StorageQuotaBoard onState={setState} /></Tabs.Content>
    </Tabs.Root>
  </>;
}
