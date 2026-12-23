import { BookOpen } from "lucide-react";
import { Motion, springPress } from "../../components/ui/motion";
import { transition as motionTransition } from "@animate-ui/react/utils/motion";
import type { KnowledgeBase } from "../workspace/workspace-types";
import { LIBRARY_STATUS } from "./library-catalog";

export function LibraryGrid({ filteredLibraries, libraryLoading, openLibrary }: {
  filteredLibraries: KnowledgeBase[];
  libraryLoading: boolean;
  openLibrary: (id: string) => void;
}) {
  return (
    <Motion.div layout className="library-grid" aria-busy={libraryLoading}>
      {filteredLibraries.map((library, index) => (
        <Motion.button
          className="library-card"
          key={library.id}
          onClick={() => openLibrary(library.id)}
          layout
          initial={{ opacity: 0, y: 16, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          whileTap={springPress.whileTap}
          transition={{ ...motionTransition.reveal, delay: Math.min(index, 5) * 0.045 }}
        >
          <div className="library-card-head">
            <span className="catalog-library-icon">
              <BookOpen size={18} strokeWidth={1.8} />
            </span>
            <div className="library-card-title">
              <h2>{library.name}</h2>
              {library.status !== "ready" && (
                <span className={`library-status ${library.status}`}>
                  {LIBRARY_STATUS[library.status] || library.status}
                </span>
              )}
            </div>
            <span className="library-card-count">
              {library.document_count} 份
            </span>
          </div>
          {library.description && <p className="library-card-description">{library.description}</p>}
          {library.tags.length > 0 && (
            <div className="library-card-tags">
              {library.tags.map((tag) => (
                <span key={tag}>{tag}</span>
              ))}
            </div>
          )}
        </Motion.button>
      ))}
    </Motion.div>
  );
}
