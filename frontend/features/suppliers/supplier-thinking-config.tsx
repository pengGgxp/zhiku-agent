"use client";

import { ThinkingConfigFields } from "../models/thinking-config-fields";
import type { ChatProtocol, ThinkingConfig } from "../models/model-types";
import type { SupplierMapping } from "./supplier-types";
import {
  automaticThinking, manualThinking, thinkingAdapters, thinkingDraftOf, thinkingSummary, thinkingWrite, type ThinkingDraft,
} from "./supplier-thinking";
import "../billing/billing.css";

export function SupplierThinkingConfig({ mapping, value, protocol, restricted, verified, toolsUnavailable, change }: {
  mapping: SupplierMapping | null;
  value: ThinkingDraft;
  protocol: ChatProtocol;
  restricted: boolean;
  verified?: ThinkingConfig;
  toolsUnavailable: boolean;
  change: (value: ThinkingDraft) => void;
}) {
  const original = thinkingDraftOf(mapping);
  const changed = "thinking" in thinkingWrite(value, original);
  const liftingRestriction = !restricted && mapping?.thinking_source === "restricted";
  const preview = value.mode === "manual" && changed ? value.config
    : liftingRestriction ? undefined : value.mode === "automatic" && (changed || !mapping) ? mapping?.automatic_thinking ?? verified : mapping?.effective_thinking;
  const source = liftingRestriction ? undefined : !changed ? mapping?.thinking_source
    : value.mode === "automatic" ? mapping?.automatic_thinking_source : undefined;
  const restoring = changed && value.mode === "automatic";
  const hasResult = !!preview || !!source || restricted;
  const summary = restricted ? "标准模型或线路已禁用思考" : thinkingSummary(preview, source);
  const pending = changed || !mapping || restricted !== (mapping.thinking_source === "restricted");

  return <div className="supplier-dialog-section">
    <h3>思考设置</h3>
    <div className="supplier-grid">
      <label className="supplier-field">思考配置来源
        <select value={value.mode} onChange={(event) => change(event.target.value === "automatic"
          ? automaticThinking : original.mode === "manual" ? original : manualThinking(mapping?.automatic_thinking ?? verified))}>
          <option value="automatic">自动继承</option>
          <option value="manual" disabled={restricted && original.mode !== "manual"}>手动设置</option>
        </select>
      </label>
    </div>
    <p>{hasResult ? `${pending ? "保存后" : "当前生效"}：${summary}`
      : !mapping || restoring || liftingRestriction ? "保存后查看实际默认和可选档位。" : summary}</p>
    {!restricted && value.mode === "automatic" && !!preview?.options.length && <p>
      可选档位：{preview.options.map((item) => `${item.label}（${item.value}${preview.kind === "budget" ? " Token" : ""}）`).join("、")}
    </p>}
    {value.mode === "manual" && !restricted && <ThinkingConfigFields value={value.config}
      allowedAdapters={thinkingAdapters(protocol)} verified={verified} allowProviderDefault toolsUnavailable={toolsUnavailable}
      onChange={(config) => change({ mode: "manual", config })} />}
  </div>;
}
