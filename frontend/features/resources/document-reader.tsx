"use client";

import { Component, memo, useId, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import "./document-reader.css";

class ReadingBoundary extends Component<{ text: string; children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <><p className="file-viewer-note" role="status">无法排版，已显示原文。</p>
      <pre className="resource-plain-text">{this.props.text}</pre></> : this.props.children;
  }
}

const MarkdownBody = memo(function MarkdownBody({ text }: { text: string }) {
  const prefix = `doc-${useId()}-`;
  return <article className="document-markdown">
    <ReactMarkdown remarkPlugins={[remarkGfm]}
      remarkRehypeOptions={{ clobberPrefix: prefix, footnoteLabel: "注释", footnoteBackLabel: "返回正文" }}
      components={{
        // 未经鉴权的图片地址只显示说明，不让浏览器自动发起请求。
        img: ({ alt }) => <span className="document-alt">[图片{alt ? `：${alt}` : ""}]</span>,
        a: ({ node, href, children, ...props }) => {
          if (href?.startsWith(`#${prefix}`)) return <a {...props} href={href} onClick={event => {
            event.preventDefault();
            document.getElementById(href.slice(1))?.scrollIntoView({ block: "nearest" });
          }}>{children}</a>;
          return href && /^https?:\/\//i.test(href)
            ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>;
        },
        table: ({ children }) => <div className="markdown-reading-table" tabIndex={0} role="region" aria-label="表格"><table>{children}</table></div>,
      }}>{text}</ReactMarkdown>
  </article>;
});

export function MarkdownExcerpt({ text }: { text: string }) {
  return <ReadingBoundary text={text}><MarkdownBody text={text} /></ReadingBoundary>;
}

export function DocumentReader({ text, filename }: { text: string; filename?: string }) {
  const [preview, setPreview] = useState(filename === undefined || /\.(md|markdown)$/i.test(filename));
  const [limit, setLimit] = useState(32000);
  if (filename !== undefined && !/\.(md|markdown|txt)$/i.test(filename)) return <pre className="resource-plain-text">{text}</pre>;
  // 长文优先在自然段末尾截断；每次扩展都重新解析完整前缀，避免跨段语法丢失。
  const paragraph = text.length > limit ? text.lastIndexOf("\n\n", limit) : -1;
  const end = paragraph > limit - 4000 ? paragraph : limit;
  return <>
    <div className="document-modes" role="group" aria-label="阅读模式">
      <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>预览</button>
      <button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>源码</button>
    </div>
    {preview ? <ReadingBoundary text={text}>
      <MarkdownBody text={text.slice(0, end)} />
      {end < text.length && <button type="button" className="secondary document-more" onClick={() => setLimit(limit + 32000)}>继续阅读</button>}
    </ReadingBoundary> : <pre className="resource-plain-text">{text}</pre>}
  </>;
}
