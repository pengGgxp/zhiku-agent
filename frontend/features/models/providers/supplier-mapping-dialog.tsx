import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Dialog } from "../../../components/ui/dialog";
import { createMapping, updateMapping, type CatalogModel } from "../../../lib/unified-models";
import { capabilityLabel, protocolLabel, protocolOptions, type SupplierConnection, type SupplierMapping } from "./supplier-types";
import { audioLabels } from "../unified-types";
import { duplicateUpstream } from "./supplier-binding";
import {
  draftError,
  draftOf,
  effectiveCapabilities,
  mappingPayload,
  probeBlockedReason,
  readbackOf,
  type MappingDraft,
} from "./supplier-mapping";
import { emptyImageConfig } from "../model-types";
import { SupplierImageConfig } from "./supplier-image-config";
import { SupplierThinkingConfig } from "./supplier-thinking-config";
import { automaticThinking, changedThinkingError, thinkingDraftOf, thinkingWrite } from "./supplier-thinking";
import { thinkingConfigError } from "../thinking-config-fields";
import { chatInputsText, isAstraChatCompletions, lineChatProtocol, previewChatInputs } from "./supplier-inputs";
import type { ChatProtocol } from "../model-types";
import {
  FLAG_FIELDS,
  MODALITY_FIELDS,
  TOKEN_FIELDS,
  limitDraftOf,
  limitText,
  parseLimits,
  previewLineLimits,
  resolveLineLimits,
  type LineLimitDraft,
} from "./supplier-limits";
import { StandardModelSelect } from "./standard-model-select";
import { CapabilityDiagnostic } from "./supplier-diagnostic";

/**
 * 单个上游模型的配置弹窗。
 *
 * 写入保留读到的连接版本、协议和图片配置；思考覆盖仅在管理员修改时发送。
 * 付费能力测试只在管理员勾选确认后发出，且 request_id 固定，
 * 重复点击同一个“测试”不会产生第二次上游调用。
 */
export function MappingDialog({ connection, mapping, catalog, existingAliases, returnUpstream, returnModelId, openCatalog, close, done }: {
  connection: SupplierConnection;
  mapping: SupplierMapping | null;
  catalog: CatalogModel[];
  existingAliases: ReadonlySet<string>;
  returnUpstream: string;
  returnModelId: string;
  openCatalog: (upstream: string) => void;
  close: () => void;
  done: (message: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<MappingDraft>(
    mapping ? draftOf(mapping) : {
      name: returnUpstream.slice(0, 120), model: returnUpstream, enabled: false, published: true, priority: "100", multiplier: "",
      capabilities: [], limits: limitDraftOf(), thinking: automaticThinking,
      image_config: emptyImageConfig, embedding_revision: "", embedding_dimension: "",
    });
  const [modelId, setModelId] = useState(mapping?.model_id
    ?? (catalog.some((item) => item.id === returnModelId) ? returnModelId : ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const catalogModel = catalog.find((item) => item.id === modelId);
  const catalogCapabilities = catalogModel?.capabilities ?? [];
  const standardLimits = catalogModel?.technical_parameters ?? {};
  const standardImage = catalogModel?.technical_parameters.image_config;
  const [inheritImage, setInheritImage] = useState(mapping ? !!mapping.inherits_image : true);
  const duplicateAlias = !mapping && duplicateUpstream(draft.model, existingAliases);
  const blocked = probeBlockedReason(mapping ?? undefined);
  /** 最终生效能力：留空继承标准模型。 */
  const effective = effectiveCapabilities(draft, catalogCapabilities);
  const chat = effective.includes("chat");
  const chatProtocol = lineChatProtocol(mapping?.chat_protocol ?? mapping?.api_protocol ?? connection.api_protocol);
  const limitedProtocol = chat && isAstraChatCompletions(chatProtocol, catalogModel?.canonical_model_id);
  const originalThinking = thinkingDraftOf(mapping);
  const thinkingRestricted = resolveLineLimits(standardLimits, parseLimits(draft.limits).parameters).supports_reasoning === false;
  const verifiedThinking = catalogModel?.technical_parameters.thinking ?? (mapping?.automatic_thinking_source === "inherited" ? mapping.automatic_thinking : undefined);
  const needsImage = effective.some((capability) => capability.startsWith("image_"));
  const needsEmbedding = effective.includes("embedding");

  async function save() {
    if (!catalogModel) { setError("请选择要绑定的已有标准模型"); return; }
    if (duplicateAlias) { setError("此上游模型 ID 已绑定，请到列表配置现有线路"); return; }
    const thinkingChanged = "thinking" in thinkingWrite(draft.thinking, originalThinking);
    const thinkingIssue = chat && (changedThinkingError(draft.thinking, originalThinking, chatProtocol, thinkingRestricted, verifiedThinking)
      || (thinkingChanged && draft.thinking.mode === "manual" && thinkingConfigError(draft.thinking.config, true)));
    const inherit = needsImage && standardImage && inheritImage;
    const issue = thinkingIssue || draftError(inherit && standardImage ? { ...draft, image_config: standardImage } : draft, catalogCapabilities, standardLimits);
    if (issue) { setError(issue); return; }
    setBusy(true); setError("");
    try {
      const readback = readbackOf(mapping ?? {
        // 新建时读回字段取连接与协议默认值，其余由标准模型继承。
        id: "", connection_id: connection.id, connection_version: connection.version,
        connection_name: connection.name, model_id: modelId, model_name: catalogModel?.name ?? "",
        model_key: catalogModel.model_key, name: "", model: "", enabled: false, published: true, priority: 100,
        multiplier_override: null, effective_multiplier: null, capabilities: null,
        effective_capabilities: [], embedding_revision: null, embedding_dimension: null,
        available: false, unavailable_reason: null, version: 0,
      });
      const write = { ...mappingPayload(draft, readback, mapping?.version ?? 0),
        ...(inherit || (!needsImage && (!mapping || mapping.inherits_image)) ? { image_config: null } : {}) };
      if (mapping) {
        await updateMapping(mapping.id, write as Parameters<typeof updateMapping>[1]);
        await done("上游模型已更新");
      } else {
        const payload = { ...write, version: undefined };
        await createMapping(payload as Parameters<typeof createMapping>[0]);
        await done("已添加上游模型");
      }
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "保存失败，请重试");
    } finally { setBusy(false); }
  }

  return <Dialog title={mapping ? `配置 ${mapping.name}` : "添加上游模型"} wide busy={busy} onClose={close}>
    <div className="supplier-dialog">
      {connection.enabled ? null : <div className="supplier-confirm">
        <strong>此供应商已停用</strong>
        <span>可以保存映射配置，但在供应商启用前不会开始新调用。</span>
      </div>}
      {error && <div className="admin-error" role="alert"><span>{error}</span></div>}

      <fieldset className="provider-form-fields" disabled={busy}>
        <div className="supplier-dialog-section">
          <h3>标识与绑定</h3>
          <div className="supplier-grid">
            {mapping ? <label className="supplier-field">标准模型 ID
              <input readOnly value={mapping.model_key || catalogModel?.model_key || "未找到"} />
              <span className="supplier-field-hint">{mapping.model_name} · 绑定后不可更改</span>
            </label> : <StandardModelSelect models={catalog} value={modelId} change={(value) => {
              setModelId(value);
              setInheritImage(true);
              setDraft((current) => ({ ...current, capabilities: [], thinking: automaticThinking, image_config: emptyImageConfig,
                embedding_protocol: "", rerank_protocol: "", audio: undefined, video_protocol: undefined }));
              setError("");
            }} />}
            <label className="supplier-field" data-invalid={duplicateAlias}>
              上游模型 ID
              <input required aria-label="上游模型 ID" maxLength={200} value={draft.model} readOnly={Boolean(mapping)}
                aria-invalid={duplicateAlias || undefined} aria-describedby={duplicateAlias ? "supplier-duplicate-upstream" : undefined}
                placeholder="接口中的完整模型 ID"
                onChange={(event) => setDraft({ ...draft, model: event.target.value })} />
              {duplicateAlias && <span id="supplier-duplicate-upstream" className="form-error">此上游模型 ID 已绑定，请到列表配置现有线路。</span>}
            </label>
            {!mapping && !catalogModel && <div className="supplier-field-wide supplier-footer-actions">
              <button type="button" className="secondary" onClick={() => openCatalog(draft.model)}>去添加标准模型</button>
            </div>}
            <label className="supplier-field">显示名称
              <input required maxLength={120} value={draft.name}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </label>
            <label className="supplier-field">优先级
              <input inputMode="numeric" value={draft.priority}
                onChange={(event) => setDraft({ ...draft, priority: event.target.value })} />
              <span className="supplier-field-hint">数值越大越优先；同优先级按估算成本升序。</span>
            </label>
            <label className="supplier-field">成本倍率
              <input inputMode="decimal" maxLength={12} value={draft.multiplier}
                placeholder="留空继承连接默认"
                onChange={(event) => setDraft({ ...draft, multiplier: event.target.value })} />
              <span className="supplier-field-hint">
                覆盖连接默认倍率，只影响内部成本；填写 0 表示零成本，留空表示继承。
              </span>
            </label>
          </div>
        </div>

        <div className="supplier-dialog-section">
          <h3>能力</h3>
          <p>留空继承标准模型的能力；勾选则只对该映射收窄可用能力。</p>
          <div className="supplier-capability-picker">
            {catalogCapabilities.map((capability) => <label key={capability}>
              <input type="checkbox" checked={draft.capabilities.includes(capability)}
                onChange={(event) => {
                    const next = event.target.checked ? [...draft.capabilities, capability]
                      : draft.capabilities.filter((item) => item !== capability);
                    setDraft({ ...draft, capabilities: next,
                      thinking: effectiveCapabilities({ capabilities: next }, catalogCapabilities).includes("chat")
                        ? draft.thinking : originalThinking });
                  }} />
              {capabilityLabel(capability)}
            </label>)}
          </div>
          {catalogModel && catalogCapabilities.length === 0 && <p className="supplier-field-hint">
            所选标准模型还没有能力，请先在「标准模型」中配置。
          </p>}
        </div>

        <div className="supplier-dialog-section">
          <h3>路由与启停</h3>
          {effective.some(cap => cap.startsWith("video_")) && <label className="supplier-field">视频协议
            <select value={draft.video_protocol ?? "openai_videos"} onChange={event => setDraft({ ...draft,
              video_protocol: event.target.value as typeof draft.video_protocol })}>
              <option value="openai_videos">OpenAI Videos · multipart</option>
              <option value="dragonapi_minimax_h3">DragonAPI · MiniMax H3 · JSON</option>
              <option value="pixel_seedance_25">PIXEL · Seedance 2.5 · JSON</option>
            </select>
            <small className="supplier-field-hint">{!draft.video_protocol || draft.video_protocol === "openai_videos"
              ? "生成使用上游模型名，编辑由上游根据原片决定模型。"
              : `仅支持文字生成。请在标准模型中启用 4 秒和${draft.video_protocol === "dragonapi_minimax_h3" ? "横屏 768p（16:9）" : "1280 × 720"}。`}</small>
          </label>}
          {effective.some(key => audioLabels[key]) && <div className="supplier-grid">
            <label className="supplier-field">音频协议
              <select value={draft.audio?.protocol ?? ""} onChange={event => setDraft({ ...draft,
                audio: event.target.value ? { protocol: event.target.value } : undefined })}>
                <option value="">请选择</option>
                <option value="bailian_audio">百炼原生音频</option>
                <option value="siliconflow_audio">硅基流动音频</option>
                <option value="volcengine_audio">火山原生音频</option>
              </select>
            </label>
            {draft.audio && <>
              {(["max_references", "max_seconds"] as const).map(key => <label key={key} className="supplier-field">
                {key === "max_seconds" ? "最长时长（秒）" : "最多参考音频（条）"}
                <input type="number" min={key === "max_seconds" ? 1 : 0} placeholder="未知" value={draft.audio?.[key] ?? ""}
                  onChange={event => setDraft({ ...draft, audio: { ...draft.audio!,
                    [key]: event.target.value === "" ? undefined : Number(event.target.value) } })} />
              </label>)}
              <label><input type="checkbox" checked={!!draft.audio.streaming}
                onChange={event => setDraft({ ...draft, audio: { ...draft.audio!, streaming: event.target.checked } })} />流式传输</label>
            </>}
          </div>}
          {(needsEmbedding || effective.includes("rerank")) && <div className="supplier-grid">
            {(["embedding", "rerank"] as const).filter((key) => effective.includes(key)).map((key) => {
              const field = `${key}_protocol` as const;
              const group = key === "embedding" ? "向量" : "重排";
              return <label className="supplier-field" key={key}>{group}协议
                <select value={draft[field] ?? ""} onChange={(event) => setDraft({ ...draft, [field]: event.target.value })}>
                  <option value="">继承供应商 · {protocolLabel(connection.api_protocol)}</option>
                  {protocolOptions.filter((item) => item.group === group).map((item) =>
                    <option key={item.value} value={item.value}>{item.label}</option>)}
                  <option value={key === "embedding" ? "bailian_embeddings" : "bailian_rerank"}>百炼原生{group}</option>
                </select>
              </label>;
            })}
          </div>}
          <label className="supplier-check">
            <input type="checkbox" checked={draft.enabled}
              onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />
            启用此上游模型
          </label>
          <p>
            启用前要求连接可用、至少一项能力已配置，且标准模型有对应价格。
            保存失败时已填写内容会保留。
          </p>
        </div>

        {catalogModel && <LineLimits standard={standardLimits} saved={mapping?.effective_technical_parameters}
          chat={chat} originalChat={mapping?.effective_capabilities.includes("chat")}
          protocol={chatProtocol} canonicalModelId={catalogModel.canonical_model_id} legacyImage={mapping?.legacy_supports_images}
          draft={draft.limits} original={mapping ? draftOf(mapping).limits : undefined}
          change={(key, value) => setDraft((current) => ({ ...current, limits: { ...current.limits, [key]: value } }))} />}
        {chat && <SupplierThinkingConfig mapping={mapping} value={draft.thinking} protocol={chatProtocol}
          restricted={thinkingRestricted} verified={verifiedThinking} toolsUnavailable={limitedProtocol}
          change={(thinking) => setDraft((current) => ({ ...current, thinking }))} />}
      </fieldset>

      {needsImage && <fieldset className="provider-form-fields" disabled={busy}>
        <div className="supplier-dialog-section">
          <h3>图片生成与编辑</h3>
          {standardImage && <label className="supplier-field">图片规格来源
            <select value={inheritImage ? "inherit" : "manual"} onChange={(e) => {
              setInheritImage(e.target.value === "inherit");
              if (e.target.value === "manual" && !draft.image_config.generate && !draft.image_config.edit)
                setDraft({ ...draft, image_config: structuredClone(standardImage) });
            }}><option value="inherit">继承标准模型</option><option value="manual">自定义线路限制</option></select>
          </label>}
          {standardImage && inheritImage ? <p>{standardImage.preset_id ?? standardImage.protocol} · {standardImage.specs.length || 1} 项规格，随标准模型更新</p> :
          <SupplierImageConfig value={draft.image_config} disabled={busy}
            isNew={!mapping} generate={effective.includes("image_generation")} edit={effective.includes("image_edit")}
            identifiers={[draft.model.trim() || catalogModel?.canonical_model_id || catalogModel?.model_key]}
            change={(image_config) => setDraft((current) => ({ ...current, image_config }))} />}
        </div>
      </fieldset>}

      {needsEmbedding && <fieldset className="provider-form-fields" disabled={busy}>
        <div className="supplier-dialog-section">
          <h3>向量空间</h3>
          <p>
            向量化的空间版本与维度决定已入库向量能否复用。版本变化必须走显式重建，
            不要把同一模型的不同空间混用。
          </p>
          <div className="supplier-grid">
            <label className="supplier-field">空间版本
              <input required maxLength={120} value={draft.embedding_revision}
                placeholder="例如 2026-11-space-v1"
                onChange={(event) => setDraft({ ...draft, embedding_revision: event.target.value })} />
              <span className="supplier-field-hint">同一上游模型的不同向量空间必须使用不同版本标识。</span>
            </label>
            <label className="supplier-field">向量维度
              <input required inputMode="numeric" value={draft.embedding_dimension}
                placeholder="例如 1024"
                onChange={(event) => setDraft({ ...draft, embedding_dimension: event.target.value })} />
              <span className="supplier-field-hint">必须与上游实际返回的向量维度一致。</span>
            </label>
          </div>
        </div>
      </fieldset>}

      {mapping && <CapabilityDiagnostic mapping={mapping} disabled={busy} blocked={blocked} />}

      <div className="supplier-dialog-footer">
        <button type="button" className="secondary" disabled={busy} onClick={close}>取消</button>
        <button type="button" className="primary" disabled={busy || duplicateAlias || !catalogModel} onClick={() => void save()}>
          {busy ? <Loader2 size={16} className="spin" /> : null}{mapping ? "保存配置" : "添加上游模型"}
        </button>
      </div>
    </div>
  </Dialog>;
}

function LineLimits({ standard, saved, draft, original, chat, originalChat, protocol, canonicalModelId, legacyImage, change }: {
  standard: NonNullable<CatalogModel["technical_parameters"]>;
  saved: SupplierMapping["effective_technical_parameters"];
  draft: LineLimitDraft;
  original?: LineLimitDraft;
  chat: boolean;
  originalChat?: boolean;
  protocol: ChatProtocol;
  canonicalModelId: CatalogModel["canonical_model_id"];
  legacyImage?: boolean;
  change: (key: keyof LineLimitDraft, value: string) => void;
}) {
  const { parameters, error } = parseLimits(draft);
  const unchanged = original && (Object.keys(original) as (keyof LineLimitDraft)[]).every((key) => original[key] === draft[key]);
  const limitedProtocol = chat && isAstraChatCompletions(protocol, canonicalModelId);
  const stored = unchanged && originalChat === chat && saved;
  const effective = stored || previewLineLimits(standard, parameters, limitedProtocol);
  const inputsUnchanged = originalChat === chat && original?.input_modalities === draft.input_modalities
    && original?.supports_attachments === draft.supports_attachments;
  const savedInputs = inputsUnchanged ? saved?.input_modalities : undefined;
  const inputs = savedInputs ?? previewChatInputs({ standard, line: parameters, protocol, canonicalModelId, legacyImage });
  const textUnavailable = !inputs.includes("text")
    || (effective.output_modalities != null && !effective.output_modalities.includes("text"));
  const hint = (key: keyof LineLimitDraft) => <span className="supplier-field-hint">
    标准：{limitText(standard[key])} · {stored ? "已生效" : "预计生效"}：{error ? "—" : limitText(effective[key])}
  </span>;
  return <div className="supplier-dialog-section">
    <h3>线路运行限制</h3>
    <p>留空继承标准模型。两处都设置时，上限取较小值，模态和能力只保留两处允许的部分。实际能力还受线路协议和配置限制。</p>
    {chat && <p>
      {savedInputs != null ? "实际对话输入" : "保存后预计支持的对话输入"}（{protocolLabel(protocol)}）：{error ? "—" : chatInputsText(inputs)}。
      {!error && textUnavailable && " 当前应用需要文本输入和输出，对话线路不能使用。"}
    </p>}
    <div className="supplier-grid">
      {TOKEN_FIELDS.map(([key, label]) => <label key={key} className="supplier-field">{label}
          <input aria-label={label} inputMode="numeric" value={draft[key]} placeholder="继承标准模型"
          onChange={(event) => change(key, event.target.value)} />
        {hint(key)}
      </label>)}
      {MODALITY_FIELDS.map(([key, label]) => <label key={key} className="supplier-field">{label}
        <input aria-label={label} value={draft[key]}
          placeholder={key === "input_modalities" ? "例如 text, image, pdf, audio" : "例如 text"}
          onChange={(event) => change(key, event.target.value)} />
        {key === "input_modalities" ? <span className="supplier-field-hint">
          标准声明：{limitText(standard.input_modalities)}。留空继承；填「无」表示不接收输入。image 是图片理解，不会启用图片生成或编辑。
        </span> : hint(key)}
      </label>)}
      {FLAG_FIELDS.map(([key, label]) => <label key={key} className="supplier-field">{label}
        <select aria-label={label} value={draft[key]} onChange={(event) => change(key, event.target.value)}>
          <option value="">继承标准模型</option>
          <option value="true">支持</option>
          <option value="false">不支持</option>
        </select>
        {key === "supports_attachments" && <span className="supplier-field-hint">禁用后不发送图片、原生 PDF 和音频附件。</span>}
        {limitedProtocol && key === "supports_tools" && <span className="supplier-field-hint">此模型仅通过 Responses 提供工具调用。</span>}
        {limitedProtocol && key === "supports_temperature" && <span className="supplier-field-hint">此模型的 Chat Completions 不支持设置温度。</span>}
        {hint(key)}
      </label>)}
    </div>
    {error && <p className="form-error" role="status">{error}</p>}
  </div>;
}
