"use client";

import { useEffect, useRef, useState } from "react";
import { BrainCircuit, Check, ChevronDown, Layers3, Search } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { Motion, springPress } from "../../components/ui/motion";
import { SelectionHighlight, SelectionHighlightItem, moveSelectionFocus } from "../../components/ui/selection-list";
import { Tooltip } from "../../components/ui/tooltip";
import { availabilityLabel } from "./model-types";
import { modelMediaLabel, type MediaModel } from "../chat/agent-media";
import { resolveAgentThinking } from "../chat/agent-thinking";

export type RequestModelChoice = MediaModel & {
  id: string;
  name: string;
  unavailable_reason?: string | null;
};

export function RequestModelPicker({ models, modelId, thinking, disabled, loading, onModelChange, onThinkingChange }: {
  models: RequestModelChoice[];
  modelId: string;
  thinking: ReturnType<typeof resolveAgentThinking>;
  disabled: boolean;
  loading: boolean;
  onModelChange: (id: string) => void;
  onThinkingChange: (id: string) => void;
}) {
  const [view, setView] = useState<"models" | "thinking" | null>(null);
  const [search, setSearch] = useState("");
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const modelRef = useRef<HTMLButtonElement>(null);
  const thinkingRef = useRef<HTMLButtonElement>(null);
  const nextFocus = useRef<HTMLElement>(null);
  const model = models.find(item => item.id === modelId);
  const { options, defaultOption, optionId, followsSupplier, selectedLabel, statusLabel } = thinking;
  const canAdjust = !!model?.available && options.length > 0;
  const activeView = disabled || (view === "thinking" && !canAdjust) ? null : view;
  const activeThinkingKey = `thinking:${optionId}`;
  const isDefault = optionId ? optionId === defaultOption?.id : followsSupplier;
  useEffect(() => { if (disabled) setView(null); }, [disabled]);
  useEffect(() => { setView(current => current === "thinking" ? null : current); }, [modelId, thinking.version]);
  const filtered = models.filter(item => item.name.toLowerCase().includes(search.trim().toLowerCase()));
  const tabModelId = filtered.some(item => item.id === modelId && item.available) ? modelId : filtered.find(item => item.available)?.id;
  function open(next: "models" | "thinking") {
    nextFocus.current = null;
    setSearch("");
    setHovered(null);
    setFocused(next === "models" ? modelId : activeThinkingKey);
    setView(current => current === next ? null : next);
  }
  function choose(id: string) {
    nextFocus.current = modelRef.current?.form?.querySelector("textarea") ?? null;
    if (view === "models") onModelChange(id);
    else onThinkingChange(id);
    setView(null);
  }
  return <div className="composer-model-controls">
    <Tooltip content={model ? canAdjust ? model.name : `${model.name} · ${statusLabel}` : "选择本次请求模型"}>
      <Motion.button ref={modelRef} type="button" className="request-picker-trigger request-model-trigger"
        aria-label="本次请求模型" aria-haspopup="dialog" aria-expanded={activeView === "models"} data-value={modelId}
        disabled={disabled} onClick={() => open("models")} {...springPress}>
        <Layers3 size={15} aria-hidden="true" /><span>{loading ? "加载模型…" : model?.name ?? "选择模型"}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </Motion.button>
    </Tooltip>
    {canAdjust ? <Tooltip content={selectedLabel ? `思考：${selectedLabel}${isDefault ? "（默认）" : ""}` : "选择本次请求思考设置"}>
      <Motion.button ref={thinkingRef} type="button" className="request-picker-trigger request-thinking-trigger"
        aria-label="本次请求思考设置" aria-description={selectedLabel ? `${selectedLabel}${isDefault ? "（默认）" : ""}` : undefined}
        aria-haspopup="dialog" aria-expanded={activeView === "thinking"} data-value={optionId}
        disabled={disabled} onClick={() => open("thinking")} {...springPress}>
        <BrainCircuit size={15} aria-hidden="true" /><span>{selectedLabel || "思考设置"}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </Motion.button>
    </Tooltip> : null}
    {activeView && <Dialog key={activeView} title={view === "models" ? "选择模型" : "思考设置"}
      anchor={view === "models" ? modelRef.current : thinkingRef.current} anchorMotion="menu" anchorFocusRef={nextFocus}
      anchorWidth={view === "models" ? 340 : 300} onClose={() => setView(null)}>
      <div className="request-choice-heading"><span>{view === "models" ? "模型" : "思考设置"}</span>
        <small>{view === "models" ? "本次请求" : model?.name}</small></div>
      {view === "models" && models.length > 5 && <label className="request-choice-search"><Search size={15} aria-hidden="true" />
        <input aria-label="搜索模型" placeholder="搜索模型…" value={search} onChange={event => setSearch(event.target.value)}
          onKeyDown={event => {
            if (event.key !== "ArrowDown") return;
            event.preventDefault();
            event.currentTarget.closest('[role="dialog"]')?.querySelector<HTMLElement>('[role="option"]:not(:disabled)')?.focus();
          }} /></label>}
      <SelectionHighlight value={hovered ?? focused} onValueChange={setHovered}>
        <div className="request-choice-list" role="listbox" aria-label={view === "models" ? "可用模型" : "思考选项"}
          onKeyDown={event => { if (moveSelectionFocus(event)) setHovered(null); }}>
          {view === "models" ? filtered.map(item => <SelectionHighlightItem key={item.id} value={item.id} disabled={!item.available}>
            <button type="button" role="option" data-value={item.id} aria-selected={item.id === modelId} disabled={!item.available}
              tabIndex={item.id === tabModelId ? 0 : -1} onFocus={() => setFocused(item.id)}
              onClick={() => choose(item.id)}>
              <span className="request-choice-copy"><strong>{item.name}</strong>
                {modelMediaLabel(item) && <small>支持{modelMediaLabel(item)}</small>}
                {!item.available && <span className="request-choice-unavailable">{availabilityLabel(item.unavailable_reason ?? null)}</span>}</span>
              {item.id === modelId && <Check size={16} aria-hidden="true" />}
            </button>
          </SelectionHighlightItem>) : <>
            {followsSupplier && <SelectionHighlightItem value="thinking:">
              <button type="button" role="option" data-value="" aria-selected={!optionId} tabIndex={optionId ? -1 : 0}
                onFocus={() => setFocused("thinking:")} onClick={() => choose("")}>
                <span className="request-choice-copy"><strong>跟随供应商</strong><small>默认 · 不指定思考档位</small></span>
                {!optionId && <Check size={16} aria-hidden="true" />}
              </button>
            </SelectionHighlightItem>}
            {options.map(item => <SelectionHighlightItem key={item.id} value={`thinking:${item.id}`}>
              <button type="button" role="option" data-value={item.id} aria-selected={item.id === optionId}
                tabIndex={item.id === optionId || (!optionId && !followsSupplier && item === options[0]) ? 0 : -1}
                onFocus={() => setFocused(`thinking:${item.id}`)} onClick={() => choose(item.id)}>
                <span className="request-choice-copy"><strong>{item.label}</strong>
                  <small>{[item.id === defaultOption?.id ? "默认" : "", item.detail].filter(Boolean).join(" · ")}</small></span>
                {item.id === optionId && <Check size={16} aria-hidden="true" />}
              </button>
            </SelectionHighlightItem>)}
          </>}
          {view === "models" && !filtered.length && <p className="request-choice-empty">{search ? "没有匹配的模型" : "暂无可用模型"}</p>}
        </div>
      </SelectionHighlight>
    </Dialog>}
  </div>;
}
