import { Archive, RotateCcw, Settings2 } from "lucide-react";
import type { Health, KnowledgeBase } from "../workspace/workspace-types";

export function LibrarySettings({ selected, busy, canEdit, health, healthLoading, openEditLibrary, restore, archive }: {
  selected: KnowledgeBase;
  busy: boolean;
  canEdit: boolean;
  health: Health | null;
  healthLoading: boolean;
  openEditLibrary: () => void;
  restore: () => void;
  archive: () => void;
}) {
  return (
    <section className="configuration" aria-label="知识库配置">
      <h2>基本信息</h2>
      <dl className="configuration-fields">
        <div>
          <dt>名称</dt>
          <dd>{selected.name}</dd>
        </div>
        <div>
          <dt>描述</dt>
          <dd>{selected.description || "暂无描述"}</dd>
        </div>
        <div>
          <dt>标签</dt>
          <dd>
            {selected.tags.length ? (
              <span className="configuration-tags">
                {selected.tags.map((tag) => (
                  <span key={tag}>{tag}</span>
                ))}
              </span>
            ) : (
              "暂无标签"
            )}
          </dd>
        </div>
      </dl>
      {canEdit && (
        <div className="configuration-actions">
          <button className="secondary" onClick={openEditLibrary}>
            <Settings2 size={15} />
            编辑知识库
          </button>
          {selected.status === "archived" ? (
            <button
              className="secondary"
              disabled={busy}
              onClick={restore}
            >
              <RotateCcw size={15} />
              恢复知识库
            </button>
          ) : (
            <button
              className="secondary danger-action"
              disabled={busy}
              onClick={archive}
            >
              <Archive size={15} />
              归档知识库
            </button>
          )}
        </div>
      )}
      <h2>当前服务配置</h2>
      <dl className="configuration-fields">
        <div>
          <dt>检索方式</dt>
          <dd>混合检索</dd>
        </div>
        <div>
          <dt>向量模型</dt>
          <dd>
            {healthLoading
              ? "加载中…"
              : !health
                ? "无法获取配置"
                : health.embedding.model || "未配置"}
          </dd>
        </div>
        <div>
          <dt>回答模型</dt>
          <dd>
            {healthLoading
              ? "加载中…"
              : !health
                ? "无法获取配置"
                : health.llm.model || "未配置"}
          </dd>
        </div>
      </dl>
    </section>
  );
}
