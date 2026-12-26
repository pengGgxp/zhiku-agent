/** 技能编辑（新建 / 详情，`/admin/skills/new`、`/admin/skills/{id}`）内容组件。
 *
 * 管理员编辑 Skill 名称、描述、指令正文与补充资料，导入 Skill 包、检查文件、保存草稿、
 * 上架 / 下架、删除。未保存的草稿不显示为已保存，保存或删除失败保留草稿，版本冲突提示
 * 重新加载，删除需确认（docs/ui-ux-spec.md）。业务实现集中在此，页面只做装配。
 */

"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import ReactMarkdown from "react-markdown";
import { ArrowLeft, Check, Loader2, Save, Trash2, Upload, X } from "lucide-react";
import * as Tabs from "../../../components/ui/tabs";
import { ApiError, request } from "../../../lib/http/api";
import { AdminHeading, AdminLoad, json } from "../../admin/admin-ui";
import { useAdminChanges } from "../../admin/admin-changes";
import { skillUploadError } from "../skill-upload";
import { uploadSkillPackage, type SkillPackagePreview } from "../skill-package-upload";
import { SkillPackagePicker } from "../skill-package-picker";
import { splitSkillMarkdown, updateSkillMarkdown } from "./skill-markdown";
import { SkillResources } from "./skill-resources";
import { createSkill, deleteSkill, fetchSkill, reviewSkillPackage, saveSkill } from "../../admin/resources/resources-api";
import { emptyFeedback, errorFeedback, isDirty, type Feedback } from "../../admin/resources/resources-form-state";
import type { PackageReview, Skill, SkillFile } from "../../admin/resources/resources-types";
import "../../billing/billing.css";
import "../../admin/platform-content.css";

type Draft = Pick<Skill, "name" | "description" | "markdown" | "enabled" | "published" | "auto_install_on_signup" | "files">;
const empty: Draft = { name: "", description: "", markdown: "", enabled: false, published: false, auto_install_on_signup: false, files: [] };
const draftOf = ({ name, description, markdown, enabled, published, auto_install_on_signup, files }: Skill): Draft =>
  ({ name, description, markdown, enabled, published, auto_install_on_signup, files: files ?? [] });
const checkedPackage = (draft: Draft, result: PackageReview) => ({ markdown: draft.markdown, files: draft.files, result });

/** 技能编辑内容区；页面装配由 app/admin/skills 下的 new/[id] 负责。 */
export function SkillEditorBoard({ id }: { id?: string }) {
  const resource = useSkill(id);
  const router = useRouter();
  const [form, setForm] = useState<Draft>(empty);
  const [saved, setSaved] = useState<Draft>(empty);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(emptyFeedback());
  const [deleting, setDeleting] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [tab, setTab] = useState("edit");
  const [resourcePath, setResourcePath] = useState("");
  const [checked, setChecked] = useState<ReturnType<typeof checkedPackage>>();
  const [packages, setPackages] = useState<SkillPackagePreview[]>([]);
  const [uploadId, setUploadId] = useState("");
  const [selectedPackages, setSelectedPackages] = useState<number[]>([]);
  const [autoInstallPackages, setAutoInstallPackages] = useState<number[]>([]);
  const [activePackage, setActivePackage] = useState(0);
  const activePreviewPackage = packages.find(item => item.id === activePackage);
  const packageReview = checked?.markdown === form.markdown && checked?.files === form.files ? checked.result : undefined;
  const markdownParts = splitSkillMarkdown(form.markdown);
  const input = useRef<HTMLInputElement>(null);
  const dirty = form.name !== saved.name || form.description !== saved.description ||
    form.markdown !== saved.markdown || form.auto_install_on_signup !== saved.auto_install_on_signup || form.files !== saved.files;
  useAdminChanges(dirty, busy);
  const { error, reload } = resource;

  function accept(value: Skill) {
    const draft = draftOf(value);
    setForm(draft); setSaved(draft); setVersion(value.version);
    if (value.review) setChecked(checkedPackage(draft, value.review));
  }
  useEffect(() => { if (resource.data) accept(resource.data); }, [resource.data]);

  async function save(publish?: boolean) {
    setBusy(true); setFeedback(emptyFeedback());
    try {
      const body = { ...(publish === false ? saved : form), published: id ? publish ?? saved.published : false, ...(id ? { version } : {}) };
      const value = await (id ? saveSkill(id, body, version) : createSkill(body));
      accept(value);
      setFeedback({ notice: publish === true ? "已上架" : publish === false ? "已下架，工作区中的副本不受影响" : "已保存", error: "", conflict: false });
      if (!id) router.replace(`/admin/skills/${value.id}`);
    } catch (reason) {
      const isConflict = reason instanceof ApiError && reason.status === 409 && !(reason.detail && typeof reason.detail === "object" &&
        "code" in reason.detail && reason.detail.code === "market_name_conflict");
      setFeedback({ notice: "", error: reason instanceof Error ? reason.message : "保存失败，请重试", conflict: isConflict });
    } finally { setBusy(false); }
  }

  const { notice } = feedback;
  return <>
    <Link className="admin-back" href="/admin/skills"><ArrowLeft size={16} />Skill 管理</Link>
    <AdminHeading title={id ? saved.name || "编辑 Skill" : "新建 Skill"}>
      <input ref={input} type="file" accept=".md,.zip" hidden onChange={async event => {
        const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
        const uploadError = skillUploadError([file]);
        if (uploadError) { setFeedback({ notice: "", error: uploadError, conflict: false }); return; }
        setBusy(true); setFeedback(emptyFeedback());
        try {
          const result = await uploadSkillPackage(file, "site");
          setPackages(result.items); setUploadId(result.uploadId);
          setAutoInstallPackages([]);
          setSelectedPackages(result.items.map(item => item.id)); setActivePackage(result.items[0]?.id ?? 0);
          setFeedback({ notice: `识别到 ${result.items.length} 个 Skill，请检查正文并确认导入`, error: "", conflict: false });
        } catch (reason) { setFeedback(errorFeedback(reason, "导入失败，请重试")); }
        finally { setBusy(false); }
      }} />
      <button className="secondary" disabled={busy || resource.loading} onClick={() => {
        if (form.markdown || form.files.length || form.name || form.description) setReplacing(true);
        else input.current?.click();
      }}><Upload size={16} />导入 Skill 包</button>
    </AdminHeading>
    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      {feedback.error && <p className="admin-error" role="alert">{feedback.error}</p>}
      {notice && <p className="billing-notice" role="status">{notice}</p>}
      {!!packages.length && <section className="skill-package-review" aria-label="识别到的 Skill">
        <header><strong>识别到 {packages.length} 个 Skill</strong><span>检查每个 Skill 的名称、描述和完整正文</span></header>
        <div className="skill-package-review-body">
          <SkillPackagePicker packages={packages} selected={selectedPackages} activePackage={activePackage}
            onSelectedChange={items => {
              setSelectedPackages(items);
              setAutoInstallPackages(previous => previous.filter(item => items.includes(item)));
            }} onActivePackageChange={setActivePackage} />
          {activePreviewPackage && <article>
            <h3>{activePreviewPackage.name}</h3>
            <p>{activePreviewPackage.description}</p>
            <label className="provider-enabled"><input type="checkbox" disabled={busy || !selectedPackages.includes(activePreviewPackage.id)}
              checked={autoInstallPackages.includes(activePreviewPackage.id)} onChange={event => {
                const checked = event.currentTarget.checked;
                setAutoInstallPackages(previous => checked ? [...previous, activePreviewPackage.id] : previous.filter(id => id !== activePreviewPackage.id));
              }} />上架后为新账号自动安装</label>
            <div className="skill-package-markdown"><ReactMarkdown skipHtml>{activePreviewPackage.markdown}</ReactMarkdown></div>
            {!!activePreviewPackage.resources.length && <details><summary>附属文件 · {activePreviewPackage.resources.length}</summary>
              <ul>{activePreviewPackage.resources.map(file => <li key={file.path}>{file.path}</li>)}</ul>
            </details>}
          </article>}
        </div>
        <footer><button type="button" className="secondary" disabled={busy} onClick={async () => {
          await request(`/site/admin/skills/uploads/${uploadId}`, { method: "DELETE" }).catch(() => undefined);
          setPackages([]); setUploadId(""); setSelectedPackages([]); setAutoInstallPackages([]);
        }}><X size={15} />取消</button>
          <button type="button" className="primary" disabled={busy || !selectedPackages.length} onClick={async () => {
            setBusy(true); setFeedback(emptyFeedback());
            try {
              const result = await request<{ items: { id: string; name: string }[] }>(
                `/site/admin/skills/uploads/${uploadId}/import`,
                json({ items: selectedPackages, auto_install_items: autoInstallPackages }),
              );
              setFeedback({ notice: `已导入 ${result.items.length} 个未上架 Skill`, error: "", conflict: false });
              router.replace("/admin/skills");
            } catch (reason) { setFeedback(errorFeedback(reason, "导入失败，请重试")); }
            finally { setBusy(false); }
          }}><Check size={15} />导入所选 {selectedPackages.length} 个 Skill 为草稿</button>
        </footer>
      </section>}
      {replacing && <div className="admin-inline-confirm" role="alert"><span>导入会新建独立 Skill，当前草稿不会被修改。</span>
        <button className="secondary" disabled={busy} onClick={() => setReplacing(false)}>继续编辑</button>
        <button className="secondary" disabled={busy} onClick={() => { setReplacing(false); input.current?.click(); }}>选择 Skill 包</button>
      </div>}
      {feedback.conflict && <div className="admin-inline-confirm"><span>重新加载会放弃当前修改。</span><button className="secondary" onClick={() => {
        setFeedback(emptyFeedback()); setDeleting(false); void reload();
      }}>放弃修改并重新加载</button></div>}
      {(!id || version > 0) && <form className="provider-form model-detail-form skill-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
        <fieldset className="provider-form-fields" disabled={busy}>
          <div className="review-pair skill-desk">
          <div className="provider-form-grid">
            <label>名称<input required maxLength={64} value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></label>
            <span className="admin-status">{saved.published ? "已上架" : "未上架"}</span>
            <label className="provider-form-wide">用途描述<textarea maxLength={1024} rows={2} value={form.description} onChange={event => setForm({ ...form, description: event.target.value })} /></label>
            <label className="provider-enabled"><input type="checkbox" checked={form.auto_install_on_signup}
              onChange={event => setForm({ ...form, auto_install_on_signup: event.target.checked })} />为新账号自动安装（仅上架时）</label>
          </div>
          <Tabs.Root value={tab} onValueChange={setTab} className="skill-content">
            <Tabs.List className="skill-content-tabs" aria-label="指令内容"><Tabs.Trigger value="edit">编辑指令</Tabs.Trigger><Tabs.Trigger value="preview">预览</Tabs.Trigger><Tabs.Trigger value="files">补充资料{form.files.length ? ` (${form.files.length})` : ""}</Tabs.Trigger></Tabs.List>
          <Tabs.Content value="edit" forceMount className="skill-text-panel">
            <details><summary>元数据（YAML 前言）</summary><label><textarea rows={6} spellCheck={false} aria-label="元数据（YAML 前言）"
              placeholder={'name: my-skill\ndescription: Skill 用途'} value={markdownParts.metadata}
              onChange={event => setForm({ ...form, markdown: updateSkillMarkdown(form.markdown, "metadata", event.target.value) })} />
            </label></details>
            <label>指令正文<textarea required rows={18} aria-label="指令正文" value={markdownParts.body} onInvalid={event => {
              if (tab !== "edit") { const textarea = event.currentTarget; event.preventDefault(); setTab("edit"); requestAnimationFrame(() => textarea.focus()); }
            }} onChange={event => setForm({ ...form, markdown: updateSkillMarkdown(form.markdown, "body", event.target.value) })} /></label>
          </Tabs.Content>
            <Tabs.Content value="preview"><div className="answer-markdown skill-preview"><ReactMarkdown skipHtml components={{
              img: ({ alt }) => <span>{alt || "图片"}</span>,
              a: ({ href, children }) => {
                if (!href || /^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith("//") || href.startsWith("#"))
                  return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
                let path = "";
                try { path = decodeURIComponent(href.split(/[?#]/)[0]).replace(/^(?:\.\/)+/, ""); } catch { /* Invalid links remain plain text. */ }
                if (path !== "SKILL.md" && !form.files.some(file => file.path === path)) return <span>{children}</span>;
                return <button className="skill-resource-link" type="button" onClick={() => {
                  if (path === "SKILL.md") setTab("edit");
                  else { setResourcePath(path); setTab("files"); }
                }}>{children}</button>;
              },
            }}>{form.markdown || "暂无内容"}</ReactMarkdown></div></Tabs.Content>
            <Tabs.Content value="files"><SkillResources files={form.files} path={resourcePath} onSelect={setResourcePath} review={packageReview} onRemove={path => setForm({ ...form, files: form.files.filter(file => file.path !== path) })} /></Tabs.Content>
          </Tabs.Root>
          </div>
          <div className="skill-package-check">
            <button className="secondary" type="button" disabled={busy || !form.markdown.trim()} onClick={async () => {
              setBusy(true); setFeedback(emptyFeedback());
              try { const result = await reviewSkillPackage(form.markdown, form.files); setChecked(checkedPackage(form, result)); }
              catch (reason) { setFeedback(errorFeedback(reason, "检查失败，请重试")); }
              finally { setBusy(false); }
            }}>检查文件</button>
            {packageReview && (packageReview.can_enable ? <span role="status">文件检查通过，上架前请确认指令内容。</span>
              : <div role="alert"><strong>以下问题需处理后才能上架</strong><ul>{packageReview.issues.map(issue => <li key={issue}>{issue}</li>)}</ul></div>)}
          </div>
          <div className="pricing-footer"><span>{dirty ? "有未保存的修改" : ""}</span><div className="managed-actions">
            <button className={!id || saved.published ? "primary" : "secondary"} type="submit" disabled={busy || feedback.conflict || (!!id && !dirty)}>{busy ? <Loader2 size={16} className="spin" /> : <Save size={16} />}{saved.published ? "保存" : "保存草稿"}</button>
            {id && !saved.published && <button className="primary" type="submit" disabled={busy || feedback.conflict} onClick={event => {
              event.preventDefault();
              if (event.currentTarget.form?.reportValidity()) void save(true);
            }}>{dirty ? "保存并上架" : "上架"}</button>}
            {id && saved.published && <button className="secondary" type="button" disabled={busy || feedback.conflict || dirty}
              onClick={() => void save(false)}>下架</button>}
          </div></div>
        </fieldset>
      </form>}
      {id && !feedback.conflict && <div className="managed-delete">
        {deleting ? <div className="admin-inline-confirm"><span>删除此 Skill？{saved.published ? "它将同时下架，已安装的工作区副本不受影响。" : ""}{dirty ? "当前修改将一并放弃。" : ""}</span>
          <button className="secondary" disabled={busy} onClick={() => setDeleting(false)}>取消</button>
          <button className="danger" disabled={busy} onClick={async () => {
            setBusy(true); setFeedback(emptyFeedback());
            try { await deleteSkill(id, version); setSaved(form); router.replace("/admin/skills"); }
            catch (reason) { setFeedback({ notice: "", error: reason instanceof Error ? reason.message : "删除失败", conflict: reason instanceof ApiError && reason.status === 409 }); }
            finally { setBusy(false); }
          }}>确认删除</button></div>
          : <button className="danger" disabled={busy} onClick={() => setDeleting(true)}><Trash2 size={16} />删除 Skill</button>}
      </div>}
    </AdminLoad>
  </>;
}

/** 挂载单个 Skill 的读取；未提供 id 时不发起请求（新建页先编辑草稿）。 */
function useSkill(id?: string) {
  const [state, setState] = useState<{ data: Skill | null; error: string; loading: boolean }>({
    data: null, error: "", loading: id ? true : false,
  });
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    if (!id) { setState({ data: null, error: "", loading: false }); return; }
    let alive = true;
    setState((prev) => ({ ...prev, loading: true, error: "" }));
    fetchSkill(id)
      .then((result) => { if (alive) setState({ data: result, error: "", loading: false }); })
      .catch((caught: unknown) => {
        if (!alive) return;
        setState({ data: null, error: caught instanceof Error ? caught.message : "加载失败", loading: false });
      });
    return () => { alive = false; };
  }, [id, reloadKey]);
  const reload = () => setReloadKey((key) => key + 1);
  return { data: state.data, error: state.error, loading: state.loading, reload };
}
