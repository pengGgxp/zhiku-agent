import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, List, Search, X } from "lucide-react";
import { DocumentReader } from "../resources/document-reader";

import { passageOffset, type Passage } from "./passage";

export function ReadingText({ text, match }: { text: string; match?: Passage }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [heading, setHeading] = useState<number>();
  const [source, setSource] = useState(!!match);
  const mark = useRef<HTMLElement>(null);
  const headings = useMemo(() => Array.from(text.matchAll(/^#{1,6}\s+(.+)$/gm)), [text]);
  const range = useMemo(() => passageOffset(text, match), [match, text]);
  useLayoutEffect(() => {
    setQuery("");
    setHeading(undefined);
    setSource(!!match);
  }, [match]);
  const hits = useMemo(() => {
    const positions: number[] = [];
    if (query)
      for (let i = text.indexOf(query); i !== -1; i = text.indexOf(query, i + query.length)) positions.push(i);
    return positions;
  }, [query, text]);
  const offset = query
    ? hits[index]
    : heading !== undefined
      ? headings[heading]?.index
      : source
        ? range
        : undefined;
  const length = query.length || (heading !== undefined ? headings[heading]?.[0].length : match?.text.length) || 0;
  useLayoutEffect(() => {
    if (offset !== undefined) requestAnimationFrame(() => mark.current?.scrollIntoView({ block: "center" }));
  }, [offset, match]);
  function step(n: number) {
    if (hits.length) setIndex((i) => (i + n + hits.length) % hits.length);
  }
  return (
    <>
      <div className="kb-find">
        {headings.length > 0 && (
          <label>
            <List size={15} />
            <select
              aria-label="章节目录"
              value={heading ?? ""}
              onChange={(e) => {
                setHeading(e.target.value === "" ? undefined : Number(e.target.value));
                setQuery("");
                setSource(false);
              }}
            >
              <option value="">目录</option>
              {headings.map((h, i) => (
                <option key={i} value={i}>
                  {h[1]}
                </option>
              ))}
            </select>
          </label>
        )}
        <Search size={14} />
        <input
          aria-label="查找解析文本"
          placeholder="查找"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
            setHeading(undefined);
            setSource(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") step(e.shiftKey ? -1 : 1);
          }}
        />
        {query && (
          <>
            <small>
              {hits.length ? index + 1 : 0}/{hits.length}
            </small>
            <button aria-label="上一处" disabled={!hits.length} onClick={() => step(-1)}>
              <ChevronUp size={15} />
            </button>
            <button aria-label="下一处" disabled={!hits.length} onClick={() => step(1)}>
              <ChevronDown size={15} />
            </button>
          </>
        )}
        {(query || heading !== undefined || source) && (
          <button
            aria-label="退出定位"
            onClick={() => {
              setQuery("");
              setHeading(undefined);
              setSource(false);
            }}
          >
            <X size={15} />
          </button>
        )}
        {match && !source && (
          <button
            onClick={() => {
              setSource(true);
              setQuery("");
              setHeading(undefined);
            }}
          >
            回到片段
          </button>
        )}
      </div>
      {source && range === undefined && <p role="status">未能精确定位片段，请查找关键词。</p>}
      {offset === undefined ? (
        <DocumentReader text={text} />
      ) : (
        <pre className="resource-plain-text">
          {text.slice(0, offset)}
          <mark ref={mark}>{text.slice(offset, offset + length)}</mark>
          {text.slice(offset + length)}
        </pre>
      )}
    </>
  );
}
