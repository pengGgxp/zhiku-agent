"use client";

import { useId, useEffect, type ComponentProps } from "react";
import { MessageGallery } from "./message-gallery";
import { useMessageFiles } from "./conversation-files";
import type { Citation, Message } from "./message-types";
import ReactMarkdown, { type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { answerFileLink } from "../resources/workspace-file-link";
import { plainLinkClick } from "../resources/resource-file-link";
import { citationMarkers } from "./citation-markers";

/** 只内嵌本轮实际交付的资源，外部图片仍仅展示替代文本。 */
function AnswerParagraph({ node, children, ...props }: ComponentProps<"p"> & ExtraProps) {
  const files = useMessageFiles();
  const slot = useId();
  const child = node?.children.length === 1 ? node.children[0] : undefined;
  const src = child?.type === "element" && child.tagName === "img" ? child.properties.src : undefined;
  const link = typeof src === "string" ? answerFileLink(src, typeof window !== "undefined" ? window.location.origin : undefined) : null;
  const file = link && files?.available.find(item => item.id === link.id && /\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(item.path));
  const mark = files?.markInline;
  const id = file?.id;
  useEffect(() => {
    if (!id || !mark) return;
    mark(slot, id);
    return () => mark(slot);
  }, [id, slot, mark]);
  return file ? <MessageGallery files={[{ type: "resource", id: file.id, version: file.version, name: file.path.split("/").at(-1) || file.path }]} />
    : <p {...props}>{children}</p>;
}

export function AnswerMarkdown({
  message,
  onCitation,
  text,
}: {
  message: Message;
  onCitation: (item: Citation) => void;
  text?: string;
}) {
  const footnotePrefix = `footnote-${useId()}-`;
  const files = useMessageFiles();
  return (
    <div className="answer-text">
      <ReactMarkdown
        skipHtml
        remarkRehypeOptions={{ clobberPrefix: footnotePrefix, footnoteLabel: "注释", footnoteBackLabel: "返回正文" }}
        remarkPlugins={[remarkGfm, citationMarkers([...message.citations, ...(message.web_sources ?? [])])]}
        components={{
          p: AnswerParagraph,
          table: ({ children }) => <div className="answer-table-scroll" role="region" aria-label="回答表格" tabIndex={0}><table>{children}</table></div>,
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ href, children, node: _node, ...props }) => {
            const file = answerFileLink(href, typeof window !== "undefined" ? window.location.origin : undefined);
            if (file && !files) return <a {...props} href={file.href}>{children}</a>;
            const fileId = file?.id;
            if (file && fileId && files) return <a {...props} href={file.href}
              data-file-preview-trigger={`${footnotePrefix}file-${_node?.position?.start.offset ?? fileId}`}
              onClick={event => { if (plainLinkClick(event)) { event.preventDefault(); void files.open(fileId, event.currentTarget); } }}>{children}</a>;
            const web = message.web_sources?.find(item => href === `#source-${item.source_id}`);
            if (web) return <a className="inline-citation" href={web.url} target="_blank" rel="noopener noreferrer" title={`查看网页：${web.title}`}>{children}</a>;
            const citation = message.citations.find(
              (item) => href === `#source-${item.chunk_id}`,
            );
            if (!citation && href?.startsWith("#")) return <a {...props} href={href}>{children}</a>;
            return citation ? (
              <button
                className="inline-citation"
                data-citation-trigger={`${footnotePrefix}${citation.chunk_id}-${_node?.position?.start.offset ?? ""}`}
                aria-current={files?.activeChunk === citation.chunk_id || undefined}
                title={`查看来源：${citation.filename}`}
                aria-label={`查看来源：${citation.filename}`}
                onClick={() => onCitation(citation)}
              >
                {children}
              </button>
            ) : (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          },
        }}
      >
        {text ?? message.content}
      </ReactMarkdown>
    </div>
  );
}
