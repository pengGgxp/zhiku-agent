"use client";

import "./image-model-settings.css";
import { useEffect, useState, type FormEvent } from "react";
import { Plus, RefreshCw, Save, Trash2 } from "lucide-react";
import { ApiError, request } from "../../lib/http/api";
import { useAuth } from "../auth/session";
import { AdminLoad, json, useAdminResource } from "../admin/admin-ui";
import type { ModelMapping } from "../../lib/unified-models";
import { ImageTaskActivity, type ImageTaskResult } from "../images/image-task-result";

type Settings = { version: number; generate_model_id: string | null; edit_model_id: string | null };
type Operation = "generate" | "edit";
type ImageMapping = ModelMapping & { image_operations: Operation[] };
type TestQuote = { model_id: string; model_name: string; size: string; quality: string; credits_per_image: string };
type ImagePoolOption = {
  model_id: string;
  operation: Operation;
  model_name?: string;
  description: string;
  sort_order: number;
  enabled: boolean;
  agent_selectable: boolean;
  user_selectable: boolean;
};
const operations = ["generate", "edit"] as const;
const capability = { generate: "image_generation", edit: "image_edit" } as const;

function defaultOptions(mappings: ImageMapping[], operation: Operation, current: string | null) {
  const options = new Map<string, string>();
  for (const mapping of mappings) {
    if (!mapping.available || !mapping.effective_capabilities.includes(capability[operation]) || !mapping.image_operations.includes(operation)) continue;
    options.set(mapping.model_id, mapping.model_name);
  }
  // 仍展示已保存但当前不可用的模型，不能把它误显示为「不开放」。
  if (current && !options.has(current)) options.set(current, mappings.find(mapping => mapping.model_id === current)?.model_name ?? current);
  return Array.from(options, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}

function settingsChanges(saved: Settings, form: Settings) {
  const changes: { version: number } & Partial<Omit<Settings, "version">> = { version: saved.version };
  for (const operation of operations) {
    const key = `${operation}_model_id` as const;
    if (saved[key] !== form[key]) changes[key] = form[key];
  }
  return changes;
}

function testInput(operation: Operation, prompt: string, reference: string, version: number) {
  if (!prompt.trim()) return null;
  const id = reference.trim();
  if (operation === "edit" && (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) || !Number.isSafeInteger(version) || version < 1)) return null;
  return { operation, prompt, ...(operation === "edit" ? { references: [{ id, version }] } : {}) };
}

export function ImageModelSettings({ state }: { state: (dirty: boolean, busy: boolean) => void }) {
  const { session } = useAuth();
  const attemptKey = `rag-image-test:${session.user.id}`;
  const resource = useAdminResource<Settings>("/site/admin/image-models");
  const models = useAdminResource<ImageMapping[]>("/site/admin/model-mappings");
  const pool = useAdminResource<{ version: number; options: ImagePoolOption[] }>("/site/admin/image-models/options");
  const [form, setForm] = useState<Settings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [conflict, setConflict] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [operation, setOperation] = useState<Operation>("generate");
  const [prompt, setPrompt] = useState("");
  const [reference, setReference] = useState("");
  const [referenceVersion, setReferenceVersion] = useState(1);
  const [confirmation, setConfirmation] = useState<{ quote: TestQuote; payload: string } | null>(null);
  const [task, setTask] = useState<ImageTaskResult | null>(null);
  const [attempt, setAttempt] = useState<{ key: string; payload: string } | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [poolOperation, setPoolOperation] = useState<Operation>("generate");
  const [poolModel, setPoolModel] = useState("");
  const [poolDescription, setPoolDescription] = useState("");
  const [poolBusy, setPoolBusy] = useState(false);
  useEffect(() => {
    let disposed = false;
    setRestoring(true); setTask(null); setAttempt(null); setConfirmation(null);
    async function restore() {
      try {
        const saved = sessionStorage.getItem(attemptKey);
        if (!saved) return;
        const pending = JSON.parse(saved) as { key: string; payload: string };
        const input = JSON.parse(pending.payload);
        if (disposed) return;
        setAttempt(pending); setPrompt(input.prompt); setOperation(input.operation);
        setReference(input.references?.[0]?.id ?? ""); setReferenceVersion(input.references?.[0]?.version ?? 1);
        const original = await request<ImageTaskResult>(`/image-tasks/by-request/${pending.key}`);
        if (!disposed) setTask(original);
      } catch (cause) {
        if (!disposed && !(cause instanceof ApiError && cause.status === 404)) setError("上次测试进度暂不可用，重试将查询原请求");
      } finally { if (!disposed) setRestoring(false); }
    }
    void restore();
    return () => { disposed = true; };
  }, [attemptKey]);
  const changes = form && resource.data ? settingsChanges(resource.data, form) : null;
  const dirty = !!changes && Object.keys(changes).length > 1;
  useEffect(() => { if (resource.data) setForm(resource.data); }, [resource.data]);
  useEffect(() => state(dirty, busy || poolBusy), [dirty, busy, poolBusy, state]);
  async function reloadSettings() {
    await Promise.all([resource.reload(), pool.reload()]);
  }
  async function save() {
    if (!changes || !dirty || busy || conflict) return;
    setBusy(true); setError(""); setNotice(""); setConfirmation(null);
    try { await request<Settings>("/site/admin/image-models", json(changes, "PUT")); await reloadSettings(); setNotice("默认图片模型已保存"); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "保存失败，请重试"); setConflict(cause instanceof ApiError && cause.status === 409); }
    finally { setBusy(false); }
  }
  const currentModel = resource.data?.[`${operation}_model_id`];
  const input = testInput(operation, prompt, reference, referenceVersion);
  const payload = input ? JSON.stringify(input) : null;
  const retrying = !!payload && attempt?.payload === payload && !task;
  const blocked = busy || restoring || dirty || conflict || !input || !!task && (!task.terminal || ["uncertain", "save_failed"].includes(task.status));
  const confirmed = !blocked && confirmation?.payload === payload && confirmation.quote.model_id === currentModel ? confirmation : null;
  async function quoteTest() {
    if (blocked || !input || !payload) return;
    setBusy(true); setError(""); setConfirmation(null);
    try {
      if (retrying) {
        try { setTask(await request<ImageTaskResult>(`/image-tasks/by-request/${attempt.key}`)); return; }
        catch (cause) { if (!(cause instanceof ApiError && cause.status === 404)) throw cause; }
      }
      if (!currentModel) return;
      const quote = await request<TestQuote>("/site/admin/image-models/test-quote", json(input));
      if (quote.model_id !== currentModel) { await resource.reload(); return; }
      setConfirmation({ quote, payload });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "测试未完成，可重试查询原请求"); }
    finally { setBusy(false); }
  }
  async function test() {
    if (!confirmed || !input || !payload) return;
    setBusy(true); setError(""); setConfirmation(null);
    const current = retrying ? attempt : { key: crypto.randomUUID(), payload };
    try {
      sessionStorage.setItem(attemptKey, JSON.stringify(current));
      setAttempt(current); setTask(null);
      setTask(await request<ImageTaskResult>("/image-tasks", json({ ...input, idempotency_key: current.key })));
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : "测试未完成，可重试查询原请求"); }
    finally { setBusy(false); }
  }
  const options = pool.data?.options ?? [];
  const poolBlocked = poolBusy || busy || dirty || conflict || !pool.data;
  const additions = defaultOptions(models.data ?? [], poolOperation, null).filter(model =>
    !options.some(option => option.operation === poolOperation && option.model_id === model.id));
  async function savePool(next: ImagePoolOption[]) {
    if (poolBlocked || !pool.data) return false;
    setPoolBusy(true); setError(""); setNotice("");
    try {
      // 模型池与默认模型共用版本；只提交可写字段，保留其他操作的授权和排序。
      const entries = next.map(({ model_id, operation, description, sort_order, enabled, agent_selectable, user_selectable }) =>
        ({ model_id, operation, description, sort_order, enabled, agent_selectable, user_selectable }));
      await request("/site/admin/image-models/options", json({ version: pool.data.version, options: entries }, "PUT"));
      await reloadSettings();
      setNotice("图片模型池已保存");
      return true;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        await reloadSettings();
        setError("模型池已更新，请核对后重试。");
      } else setError(cause instanceof Error ? cause.message : "保存图片模型池失败，请重试");
      return false;
    }
    finally { setPoolBusy(false); }
  }
  async function addPoolOption(event: FormEvent) {
    event.preventDefault();
    if (!additions.some(model => model.id === poolModel)) return;
    if (await savePool([...options, { model_id: poolModel, operation: poolOperation, sort_order: 0,
      description: poolDescription.trim(), enabled: true, agent_selectable: true, user_selectable: true }])) {
      setPoolModel(""); setPoolDescription("");
    }
  }
  function updatePoolOption(option: ImagePoolOption, changes: Partial<ImagePoolOption>) {
    return savePool(options.map(item => item === option ? { ...item, ...changes } : item));
  }
  function removePoolOption(option: ImagePoolOption) {
    if (window.confirm(`移除「${option.model_name || option.model_id}」？`))
      void savePool(options.filter(item => item !== option));
  }
  return <section className="model-form-section image-model-settings"><h2>默认图片模型</h2>
    <AdminLoad loading={resource.loading || models.loading || pool.loading} error={resource.error || models.error || pool.error} retry={() => { void resource.reload(); void models.reload(); void pool.reload(); }}>
      {form && <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <fieldset disabled={busy || poolBusy} className="provider-form-fields"><div className="provider-form-grid">
          {operations.map(operation => <label key={operation}>{operation === "generate" ? "图片生成" : "图片编辑"}
            <select value={form[`${operation}_model_id`] ?? ""} onChange={event => { setConfirmation(null); setForm({ ...form, [`${operation}_model_id`]: event.target.value || null }); }}>
              <option value="">不开放</option>
              {defaultOptions(models.data ?? [], operation, resource.data?.[`${operation}_model_id`] ?? null).map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
            </select>
            <small>当前生效：{models.data?.find(item => item.model_id === resource.data?.[`${operation}_model_id`])?.model_name
              ?? resource.data?.[`${operation}_model_id`] ?? "不开放"}</small>
          </label>)}
        </div></fieldset>
        {operations.some(op => !defaultOptions(models.data ?? [],op,null).length) &&
          <p className="billing-muted">{operations.filter(op => !defaultOptions(models.data ?? [],op,null).length)
            .map(op => op === "generate" ? "图片生成" : "图片编辑").join("、")}暂无可用模型。
            <a className="admin-back" href="/admin/model-connections">检查供应商线路</a></p>}
        {error && <p className="form-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
        {conflict && <button className="secondary" type="button" disabled={busy} onClick={() => setDiscard(true)}>重新加载</button>}
        {discard && <div className="admin-inline-confirm" role="alert"><span>放弃当前修改并重新加载？</span><button type="button" className="secondary" onClick={() => setDiscard(false)}>继续编辑</button><button type="button" className="danger" onClick={() => { setDiscard(false); setConflict(false); void reloadSettings(); }}>放弃修改</button></div>}
        <div className="image-model-actions"><span>{dirty ? "有未保存的修改" : ""}</span><button className="primary" disabled={busy || !dirty || conflict}><Save size={16} />保存默认模型</button></div>
      </form>}
      <details className="model-advanced"><summary>图片付费测试</summary>
        <div className="provider-form-grid"><label>操作<select value={operation} disabled={busy} onChange={event => { setOperation(event.target.value as Operation); setConfirmation(null); }}><option value="generate">生成</option><option value="edit">编辑</option></select></label>
          <label>提示词<input value={prompt} maxLength={12000} disabled={busy} onChange={event => { setPrompt(event.target.value); setConfirmation(null); }} /></label>
          {operation === "edit" && <><label>参考资源 ID<input value={reference} disabled={busy} onChange={event => { setReference(event.target.value); setConfirmation(null); }} /></label><label>资源版本<input type="number" min={1} value={referenceVersion} disabled={busy} onChange={event => { setReferenceVersion(Number(event.target.value)); setConfirmation(null); }} /></label></>}
        </div>
        <button type="button" className="secondary" disabled={blocked || (!currentModel && !retrying)} onClick={() => void quoteTest()}>测试当前默认模型</button>
        {confirmed && <div className="admin-inline-confirm" role="alert"><span>将调用 {confirmed.quote.model_name}，按 {confirmed.quote.credits_per_image} 积分/张计费，生成 1 张，并使用存储与下载额度。</span>
          <button type="button" className="secondary" onClick={() => setConfirmation(null)}>取消</button><button type="button" className="primary" disabled={busy} onClick={() => void test()}>确认付费测试</button></div>}
        {task && <ImageTaskActivity key={task.task_id} initial={task} onUpdate={setTask} />}
      </details>
      <details className="model-advanced" open>
        <summary>图片模型池</summary>
        <p className="billing-muted">{dirty ? "请先保存默认模型的修改。" : "生成和编辑分别授权。工作台仅显示已启用、用户可选且有已发布线路和可用报价的模型。"}</p>
        <fieldset disabled={poolBlocked} className="provider-form-fields">
        <div className="image-model-pool-list">
          {options.map(option => <div className="image-model-pool-row" key={`${option.operation}:${option.model_id}`}>
            <div className="image-model-identity"><strong>{option.model_name || option.model_id}</strong><span>{option.operation === "generate" ? "图片生成" : "图片编辑"}{resource.data?.[`${option.operation}_model_id`] === option.model_id ? " · 默认" : ""}</span>{option.description && <p>{option.description}</p>}
              {option.enabled && option.user_selectable && !models.data?.some(mapping => mapping.model_id === option.model_id &&
                mapping.published && mapping.available && mapping.effective_capabilities.includes(capability[option.operation]) &&
                mapping.image_operations.includes(option.operation)) &&
                <p>请检查对应线路是否已启用、发布并定价。</p>}</div>
            <label><input type="checkbox" checked={option.enabled} disabled={poolBusy} onChange={event => void updatePoolOption(option, { enabled: event.target.checked })} />启用</label>
            <label><input type="checkbox" checked={option.agent_selectable} disabled={poolBusy || !option.enabled} onChange={event => void updatePoolOption(option, { agent_selectable: event.target.checked })} />Agent 可选</label>
            <label><input type="checkbox" checked={option.user_selectable} disabled={poolBusy || !option.enabled} onChange={event => void updatePoolOption(option, { user_selectable: event.target.checked })} />用户可选</label>
            <button type="button" className="danger secondary" disabled={poolBusy} onClick={() => void removePoolOption(option)}><Trash2 size={15} />移除</button>
          </div>)}
          {(pool.data?.options ?? []).length === 0 && <p className="billing-muted">暂未配置图片模型池。</p>}
        </div>
        <form className="provider-form-grid image-model-pool-add" onSubmit={event => void addPoolOption(event)}>
          <label>操作<select value={poolOperation} onChange={event => { setPoolOperation(event.target.value as Operation); setPoolModel(""); }}><option value="generate">图片生成</option><option value="edit">图片编辑</option></select></label>
          <label>模型<select value={poolModel} onChange={event => setPoolModel(event.target.value)}><option value="">选择标准模型</option>{additions.map(model => <option value={model.id} key={model.id}>{model.name}</option>)}</select></label>
          <label>用途说明<input value={poolDescription} disabled={poolBusy} maxLength={200} onChange={event => setPoolDescription(event.target.value)} placeholder="例如：适合产品图和人物场景" /></label>
          <button type="submit" className="secondary" disabled={poolBusy || !poolModel}><Plus size={15} />加入模型池</button>
        </form>
        </fieldset>
      </details>
      <details className="model-advanced" onToggle={event => setReviewOpen(event.currentTarget.open)}><summary>待核对图片任务</summary>
        {reviewOpen && <ImageTaskReview />}
      </details>
    </AdminLoad>
  </section>;
}

type ReviewTask = ImageTaskResult & { account_id: string; actor_user_id: string; upstream_request_id: string | null; held_credits: string; requested_images: number };

function ImageTaskReview() {
  const resource = useAdminResource<ReviewTask[]>("/site/admin/image-models/tasks");
  return <div className="image-task-review">
    <button type="button" className="secondary" onClick={() => void resource.reload()} disabled={resource.loading}><RefreshCw size={15} />刷新任务</button>
    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      {resource.data?.length === 0 && <p className="billing-muted">暂无待核对任务</p>}
      {resource.data?.map(task => <ImageTaskResolution key={task.task_id} task={task} reload={resource.reload} />)}
    </AdminLoad>
  </div>;
}

function ImageTaskResolution({ task, reload }: { task: ReviewTask; reload: () => Promise<void> }) {
  const [count, setCount] = useState(0);
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function resolve() {
    setBusy(true); setError("");
    try {
      await request(`/site/admin/image-models/tasks/${task.task_id}/resolve`, json({ confirmed_images: count, reason }));
      await reload();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "核对未完成，请重试"); }
    finally { setBusy(false); }
  }
  return <section className="image-review-row"><strong>{task.summary}</strong>
    <dl><dt>任务</dt><dd>{task.task_id}</dd>
      <dt>上游请求</dt><dd>{task.upstream_request_id || "未返回"}</dd><dt>预留积分</dt><dd>{task.held_credits}</dd></dl>
    {task.status === "save_failed" ? <p className="billing-muted">请由任务发起人恢复权限或空间后重试保存。</p> : <form onSubmit={event => { event.preventDefault(); setConfirm(true); }}>
      <fieldset className="provider-form-fields" disabled={busy}><div className="provider-form-grid">
        <label>确认已生成张数<input type="number" required min={0} max={task.requested_images} step={1} value={count} onChange={event => { setCount(Number(event.target.value)); setConfirm(false); }} /></label>
        <label>核对依据<input required minLength={5} maxLength={300} value={reason} onChange={event => { setReason(event.target.value); setConfirm(false); }} /></label>
      </div></fieldset>
      {!confirm && <button className="secondary" disabled={busy}>核对费用</button>}
      {confirm && <div className="admin-inline-confirm" role="alert"><span>按 {count} 张结算生成积分并释放差额；此操作不会再次生成图片。</span>
        <button type="button" className="secondary" disabled={busy} onClick={() => setConfirm(false)}>返回核对</button>
        <button type="button" className="primary" disabled={busy} onClick={() => void resolve()}>确认结算</button></div>}
    </form>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
