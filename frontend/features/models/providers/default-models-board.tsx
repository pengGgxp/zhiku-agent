"use client";

// 默认模型统一管理（task-98 / 阶段三）。
//
// 把站点级的三类默认模型收进一个页面，各自的能力边界与写入口保持原有归属：
// - 问答默认线路：站点级默认，沿用原线路默认规则；用户单独授权与用户默认仍归用户详情，
//   这里只设置站点默认线路（后端要求该线路启用、连接就绪且价格完整）。
// - 图片生成/编辑默认标准模型 + 图片付费测试 + 待核对图片任务：复用原有入口与能力。
// - 站点检索默认标准模型（Embedding / Rerank）：复用原有契约，未选不产生新计费。
//
// 本页只做站点级默认，不重复维护用户售价、供应商成本倍率等已在各自入口管理的内容。

import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Loader2, Star } from "lucide-react";
import Link from "next/link";
import { Dialog } from "../../../components/ui/dialog";
import { AdminHeading, AdminLoad, useAdminResource } from "../../admin/admin-ui";
import { useAdminChanges } from "../../admin/admin-changes";
import { ImageModelSettings } from "../image-model-settings";
import { SearchDefaultsBoard } from "../search-defaults";
import {
  isVersionConflict,
  setDefaultMapping,
  type ModelMapping,
} from "../../../lib/unified-models";
import {
  chatDefaultCandidates,
  mappingAvailabilityLabel,
} from "./supplier-types";
import "./supplier-admin.css";

/** 问答默认线路区：只列出具备对话能力的线路，站点默认只能有一条。 */
function ChatDefaultSection() {
  const mappings = useAdminResource<ModelMapping[]>("/site/admin/model-mappings");
  const [busyId, setBusyId] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [pending, setPending] = useState<ModelMapping | null>(null);
  const [previous, setPrevious] = useState<{id:string; replacement:string} | null>(null);

  const chatLines = useMemo(
    () => chatDefaultCandidates(mappings.data ?? []),
    [mappings.data],
  );
  const defaultLine = chatLines.find((item) => item.is_default);
  const restore = previous?.replacement === defaultLine?.id
    ? chatLines.find(item => item.id === previous?.id && item.available) : null;

  useAdminChanges(false, busyId !== "");

  const setDefault = useCallback(async (line: ModelMapping) => {
    setBusyId(line.id); setNotice(""); setError(""); setConflict(false);
    try {
      await setDefaultMapping(line.id, line.version);
      setPrevious(defaultLine ? {id:defaultLine.id, replacement:line.id} : null);
      await mappings.reload();
      setNotice(`已将「${line.model_name} · ${line.name}」设为问答默认线路`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "设置默认线路失败，请重试");
      setConflict(isVersionConflict(cause));
    } finally { setBusyId(""); }
  }, [mappings, defaultLine]);

  return <section className="supplier-section">
    <div className="supplier-section-heading">
      <h2>问答默认线路</h2>
      <p>
        为没有单独设置默认模型的账号指定站点级对话默认线路。同优先级按估算成本升序选择，
        用户的单独授权与个人默认不受影响。
      </p>
    </div>

    {notice && <p className="billing-notice" role="status"><Check size={16} />{notice}
      {restore && <button className="secondary" onClick={() => setPending(restore)}>恢复原线路</button>}</p>}
    {pending && <Dialog title="更改问答默认线路" onClose={() => setPending(null)}>
      <dl className="admin-details">
        <div><dt>当前线路</dt><dd>{defaultLine ? `${defaultLine.model_name} · ${defaultLine.connection_name} · ${defaultLine.name} · ${defaultLine.model}` : "未设置"}</dd></div>
        <div><dt>新线路</dt><dd>{pending.model_name} · {pending.connection_name} · {pending.name} · {pending.model}</dd></div>
      </dl>
      <p>更改后，未单独设置默认模型的账号将使用新线路。个人默认和授权保持不变。</p>
      <div className="admin-actions"><button className="secondary" onClick={() => setPending(null)}>取消</button>
        <button className="primary" onClick={() => { setPending(null); void setDefault(pending); }}>确认更改</button></div>
    </Dialog>}
    {error && <div className="admin-error" role="alert">
      <span>{error}</span>
      {conflict && <button className="secondary" onClick={() => void mappings.reload()}>重新加载</button>}
    </div>}

    <AdminLoad loading={mappings.loading} error={mappings.error} retry={mappings.reload}>
      {chatLines.length === 0
        ? <p className="admin-empty">尚无具备对话能力的线路。先在供应商侧发现并绑定对话线路后，再设置默认。</p>
        : <div className="supplier-mappings supplier-default-lines" role="table" aria-label="问答默认线路候选">
            <div className="supplier-mapping-head" role="row">
              <span role="columnheader">线路 / 标准模型</span>
              <span role="columnheader">供应商</span>
              <span role="columnheader">优先级</span>
              <span role="columnheader">状态</span>
              <span role="columnheader">操作</span>
            </div>
            {chatLines.map((line) => <ChatDefaultRow key={line.id} line={line} busy={!!busyId}
              isDefault={Boolean(defaultLine?.id === line.id)} onSetDefault={setPending} />)}
          </div>}
    </AdminLoad>
    {!mappings.loading && !chatLines.some(line => line.available) && <Link className="admin-back" href="/admin/model-connections">检查供应商线路</Link>}
  </section>;
}

/** 单条候选线路。站点默认不可重复设置，其余可用时提供设置入口。 */
function ChatDefaultRow({ line, busy, isDefault, onSetDefault }: {
  line: ModelMapping; busy: boolean; isDefault: boolean; onSetDefault: (line: ModelMapping) => void;
}) {
  return <div className="supplier-mapping-row" role="row" data-default={isDefault ? "true" : undefined}>
    <div className="supplier-mapping-name" role="cell">
      <strong>{line.model_name}</strong>
      <small>{line.name} · {line.model}</small>
      {isDefault && <span className="model-default"><Star size={12} />问答默认线路</span>}
    </div>
    <div role="cell" className="supplier-cell"><span className="supplier-cell-label">供应商</span>{line.connection_name}</div>
    <div role="cell" className="supplier-cell"><span className="supplier-cell-label">优先级</span>
      <span className="supplier-mono">{line.priority}</span></div>
    <div role="cell" className="supplier-cell"><span className="supplier-cell-label">状态</span>
      <span className="supplier-state" data-warning={!line.available && !isDefault ? "true" : undefined}>
        {mappingAvailabilityLabel(line.unavailable_reason)}
      </span>
    </div>
    <div role="cell" className="supplier-mapping-actions">
      {isDefault
        ? <span className="supplier-state" data-ready="true">当前默认</span>
        : <button type="button" className="secondary" disabled={busy || !line.available}
            onClick={() => void onSetDefault(line)}>
            {busy ? <Loader2 size={15} className="spin" /> : <Star size={15} />}设为默认
          </button>}
    </div>
  </div>;
}

/** 默认模型总页：问答默认线路 + 图片默认模型 + 检索默认模型。 */
export function DefaultModelsBoard({ section = "" }: { section?: string }) {
  const scene = section === "search" ? "search" : section.startsWith("image") ? "image" : "chat";
  const [imageState, setImageState] = useState({ dirty: false, busy: false });
  const imageStateChanged = useCallback((dirty: boolean, busy: boolean) => setImageState({ dirty, busy }), []);
  useAdminChanges(imageState.dirty, imageState.busy);

  // 深链定位：`?section=image-review` 从概览待办直达待核对图片任务区，
  // `?section=search` 从旧「检索默认模型」入口直达检索区。
  // 图片设置组件的「待核对图片任务」是原生 details，其 onToggle 已负责展开时加载列表；
  // 这里只负责把它打开并滚动到位，不改动图片组件本身。
  useEffect(() => {
    if (!section) return;
    const timer = window.setTimeout(() => {
      let node: Element | null = null;
      if (section === "image-review") {
        const list = document.querySelectorAll(".image-model-settings details.model-advanced");
        const details = list[list.length - 1] as HTMLDetailsElement | undefined;
        if (details) details.open = true;
        node = details ?? null;
      } else if (section === "search") {
        node = document.querySelector("[data-section='search']");
      }
      node?.scrollIntoView({ block: "start" });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [section]);

  return <>
    <AdminHeading title="默认模型" />
    <nav className="desk-tabs" aria-label="使用场景">
      {Object.entries({chat:"问答",image:"图片生成与编辑",search:"知识库检索"}).map(([key,label]) =>
        <Link key={key} aria-current={scene === key ? "page" : undefined} href={`/admin/default-models?section=${key}`}>{label}</Link>)}
    </nav>

    {scene === "chat" && <ChatDefaultSection />}

    {scene === "image" && <section className="supplier-section" data-section="image">
      <ImageModelSettings state={imageStateChanged} />
    </section>}

    {scene === "search" && <section className="supplier-section" data-section="search">
      <SearchDefaultsBoard showHeading={false} />
    </section>}
  </>;
}
