import { BookOpen, Pin, Pencil, MessageSquare } from "lucide-react";
import Link from "next/link";
import { colors, type useLibraryPreferences } from "./library-preferences";
import { formatDate } from "./document-metadata";
import { Motion } from "../../components/ui/motion";
import { transition as motionTransition } from "@animate-ui/react/utils/motion";
import type { KnowledgeBase } from "../workspace/workspace-types";
import { LIBRARY_STATUS } from "./library-catalog";

export function LibraryGrid({
  filteredLibraries,
  libraryLoading,
  openLibrary,
  edit,
  catalog,
}: {
  catalog: ReturnType<typeof useLibraryPreferences>;
  edit: (library: KnowledgeBase) => void;
  filteredLibraries: KnowledgeBase[];
  libraryLoading: boolean;
  openLibrary: (id: string) => void;
}) {
  return (
    <Motion.div layout className="library-grid" aria-busy={libraryLoading}>
      {filteredLibraries.map((library, index) => (
        <Motion.article
          className="library-card"
          key={library.id}
          layout
          initial={{ opacity: 0, y: 16, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ ...motionTransition.reveal, delay: Math.min(index, 5) * 0.045 }}
        >
          <div className="library-card-head">
            <span
              className="catalog-library-icon"
              style={{ color: colors[catalog.prefs[library.id]?.color ?? 0] }}
            >
              <BookOpen size={18} strokeWidth={1.8} />
            </span>
            <div className="library-card-title">
              <h2>
                <button onClick={() => openLibrary(library.id)}>{library.name}</button>
              </h2>
              {library.status !== "ready" && (
                <span className={`library-status ${library.status}`}>
                  {LIBRARY_STATUS[library.status] || library.status}
                </span>
              )}
            </div>
            <button
              className="kb-pin"
              title={catalog.prefs[library.id]?.pinned ? "取消置顶" : "置顶"}
              aria-pressed={!!catalog.prefs[library.id]?.pinned}
              onClick={() => catalog.change(library.id, { pinned: !catalog.prefs[library.id]?.pinned })}
            >
              <Pin size={15} fill={catalog.prefs[library.id]?.pinned ? "currentColor" : "none"} />
            </button>
          </div>
          {library.description && <p className="library-card-description">{library.description}</p>}
          {library.tags.length > 0 && (
            <div className="library-card-tags">
              {library.tags.map((tag) => (
                <span key={tag}>{tag}</span>
              ))}
            </div>
          )}
          <footer className="kb-line">
            <small>
              {library.document_count} 份文档
              {library.last_retrieval_at && ` · ${formatDate(library.last_retrieval_at)} 检索`}
            </small>
            {library.status !== "archived" && (
              <>
                <button title="编辑知识库" onClick={() => edit(library)}>
                  <Pencil size={14} />
                </button>
                <Link href={`/?chat=1&library=${encodeURIComponent(library.id)}`}>
                  <MessageSquare size={14} />
                  提问
                </Link>
              </>
            )}
          </footer>
        </Motion.article>
      ))}
    </Motion.div>
  );
}
