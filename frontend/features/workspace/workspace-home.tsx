"use client";

import { UpgradeDialog, type UpgradeTarget } from "../knowledge/upgrade-dialog";
import { LibrarySettings } from "../knowledge/library-settings";
import { DocumentTable } from "../knowledge/document-table";
import "../knowledge/knowledge.css";
import Link from "next/link";
import { ChatWorkspace } from "../chat/chat-workspace";
import { audioWork } from "../audio/handoff";
import { Modal } from "../../components/ui/modal";
import { ArchiveLibraryDialog, LibraryFormDialog } from "../knowledge/library-dialogs";
import { KnowledgeReader, type Reading } from "../knowledge/knowledge-reader";
import { request } from "../../lib/http/api";
import { useAuth } from "../auth/session";
import { RetrievalPanel } from "../knowledge/retrieval/retrieval-panel";
import { useUiStore } from "./ui-store";
import { WorkspaceShell } from "./workspace-shell";
import { rememberLibrary } from "../chat/composer-recent";
import { KnowledgeNavigation } from "../knowledge/knowledge-navigation";
import { WorkspaceHeader, WorkspaceSkeleton } from "./workspace-header";
import { useDocumentUploads } from "../knowledge/uploads/document-uploads";
import { viewFromParams, workspaceScreen } from "./workspace-types";
import { cacheDocuments, cacheLibraries, readCachedDocuments, readCachedLibraries } from "../knowledge/workspace-cache";
import type {
  KnowledgeBase,
  KnowledgeView,
  SourceDocument,
  WorkspaceScreen,
} from "./workspace-types";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { AnimatePresence } from "motion/react";
import { Motion, springToast } from "../../components/ui/motion";
import { transition as motionTransition } from "@animate-ui/react/utils/motion";
import { FilterMenu } from "../../components/ui/filter-menu";
import { SearchInput } from "../../components/ui/search-input";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  ChevronDown,
  CircleAlert,
  Layers3,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { LibraryGrid } from "../knowledge/library-grid";
import {useLibraryPreferences} from "../knowledge/library-preferences";
import { filterLibraries, LIBRARY_STATUS } from "../knowledge/library-catalog";

/**
 * 知识库目录的标签筛选。
 *
 * 标签是多选、可叠加、可清空的筛选条件，按面板条目的判定标准属于「筛选」而非
 * 「位置」，因此放在主区工具栏而不是左侧导航面板。选中项用 aria-pressed 暴露，
 * 计数表示拥有该标签的知识库数量；没有标签时不占位。
 */
function TagFilter({
  tags,
  selected,
  loading,
  onToggle,
  onClear,
}: {
  tags: { name: string; count: number }[];
  selected: string[];
  loading: boolean;
  onToggle: (tag: string) => void;
  onClear: () => void;
}) {
  const [anchor,setAnchor]=useState<HTMLButtonElement|null>(null);
  if (!tags.length) return null;
  return (
    <><button type="button" className="filter-menu-trigger" aria-expanded={!!anchor} aria-haspopup="dialog" disabled={loading}
      onClick={e=>setAnchor(e.currentTarget)}>标签{selected.length?` ${selected.length}`:""}<ChevronDown size={13}/></button>
    {anchor&&<Modal title="标签" anchor={anchor} anchorMotion="menu" anchorWidth={265} onClose={()=>setAnchor(null)}>
    <div className="tag-filter kb-tags" role="group" aria-label="按标签筛选">
      {tags.map(({ name, count }) => {
        const active = selected.includes(name);
        return (
          <button
            key={name}
            type="button"
            className={active ? "tag-filter-chip selected" : "tag-filter-chip"}
            aria-pressed={active}
            title={`${name}（${count}）`}
            onClick={() => onToggle(name)}
          >
            <span>{name}</span>
            <span className="tag-filter-count">{count}</span>
          </button>
        );
      })}
      {selected.length > 0 && (
        <button type="button" className="tag-filter-clear" onClick={onClear}>清除筛选</button>
      )}
    </div></Modal>}</>
  );
}

export default function KnowledgeWorkspace({ libraryId: libraryIdProp, view: viewProp, screen: screenProp }: {
  /** 路径段给出的知识库 ID；未提供时兼容旧的 `?library=` 参数。 */
  libraryId?: string;
  /** 路径段给出的分区；未提供时兼容旧的 `?view=` 参数。 */
  view?: KnowledgeView;
  /** 页面明确定位的区域；未提供时按查询参数推断（兼容首页入口）。 */
  screen?: WorkspaceScreen;
} = {}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const workspaceParams = useRef(searchParams);
  // Intercepted settings routes keep the workspace mounted beneath the dialog.
  if (pathname === "/") workspaceParams.current = searchParams;
  const params = workspaceParams.current;
  const { session } = useAuth();
  const cacheScope = session.user.id;
  const catalog=useLibraryPreferences(cacheScope);
  const [color,setColor]=useState(0);
  const [editingId,setEditingId]=useState("");
  const uploads = useDocumentUploads();
  const canEdit = true;
  const [libraries, setLibraries] = useState<KnowledgeBase[]>(() => readCachedLibraries(cacheScope) ?? []);
  const screen: WorkspaceScreen = screenProp ?? workspaceScreen(params);
  const chatLibraryId = screen === "chat" && !params.get("conversation") ? params.get("library") : null;
  const selectedId = libraryIdProp ?? (screen === "knowledge" ? params.get("library") ?? "" : "");
  const cachedDocuments = selectedId ? readCachedDocuments(cacheScope, selectedId) : undefined;
  const [documents, setDocuments] = useState<SourceDocument[]>(() => cachedDocuments ?? []);
  const [upgrade, setUpgrade] = useState<UpgradeTarget>();
  const [checked,setChecked]=useState<string[]>([]);
  const [deleting,setDeleting]=useState<SourceDocument[]>([]);
  const [sort,setSort]=useState("date");
  useEffect(() => {
    if (pathname === "/" && params.has("extensions")) router.replace("/extensions", { scroll: false });
  }, [pathname, params, router]);
  // 旧入口（/?library=…&view=…、/?catalog=1）重定向到路径式地址，保留深链参数。
  useEffect(() => {
    if (screenProp || pathname !== "/" || screen === "chat") return;
    const library = params.get("library");
    if (!library && !params.has("catalog")) return;
    const next = new URLSearchParams(params.toString());
    ["library", "view", "catalog", "chat", "extensions"].forEach(key => next.delete(key));
    const query = next.toString();
    const target = library
      ? `/knowledge/${library}/${viewFromParams(params.get("view"))}`
      : "/knowledge";
    router.replace(`${target}${query ? `?${query}` : ""}`, { scroll: false });
  }, [screenProp, pathname, params, router, screen]);
  const requestedView = params.get("view");
  const view: KnowledgeView = viewProp ?? viewFromParams(requestedView);
  useEffect(() => {
    if (viewProp || screenProp) return;
    if (pathname !== "/" || screen !== "knowledge" || !requestedView ||
        ["documents", "retrieval", "settings"].includes(requestedView)) return;
    const corrected = new URLSearchParams(params.toString());
    corrected.set("view", "documents");
    router.replace(`/?${corrected.toString()}`, { scroll: false });
  }, [viewProp, screenProp, pathname, screen, requestedView, params, router]);
  const [librarySearch, setLibrarySearch] = useState("");
  // 目录页的标签筛选与搜索叠加生效；切换路由后随目录页重新挂载而复位。
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  /** 目录页状态筛选：与搜索、标签并列叠加。 */
  const [statusFilter, setStatusFilter] = useState("all");
  const toggleTag = useCallback((tag: string) => {
    const normalized = tag.trim();
    if (!normalized) return;
    setSelectedTags((current) => current.includes(normalized)
      ? current.filter((item) => item !== normalized)
      : [...current, normalized]);
  }, []);
  /** 标签聚合：按知识库数量降序，计数表示拥有该标签的库数。 */
  const libraryTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const library of libraries) {
      for (const rawTag of library.tags) {
        const tag = rawTag.trim();
        if (tag) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(counts, ([name, count]) => ({ name, count }))
      .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name, "zh-Hans-CN"));
  }, [libraries]);
  const [documentSearch, setDocumentSearch] = useState("");
  const [trash, setTrash] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [docFilter, setDocFilter] = useState<"all" | "ready" | "processing" | "failed">("all");
  const [loading, setLoading] = useState(() => !cachedDocuments);
  // 缓存命中时保留旧表格，只用局部 aria-busy 表达正在核对；只有目标没有缓存才出骨架。
  const [documentsRevalidating, setDocumentsRevalidating] = useState(false);
  const documentTableRef = useRef<HTMLDivElement>(null);
  const libraryDestination = `${screen}:${selectedId}`;
  const libraryDestinationRef = useRef(libraryDestination);
  libraryDestinationRef.current = libraryDestination;
  const libraryRequest = useRef(0);
  const [libraryLoadedFor, setLibraryLoadedFor] = useState<string | null>(null);
  const [librariesLoading, setLibraryLoading] = useState(() => readCachedLibraries(cacheScope) === undefined);
  const libraryLoading = librariesLoading || libraryLoadedFor !== libraryDestination;
  const [libraryError, setLibraryError] = useState("");
  useEffect(() => {
    if (screen === "knowledge" && !libraryLoading && !libraryError &&
        libraries.some(item => item.id === selectedId && item.status !== "archived")) {
      rememberLibrary(cacheScope, selectedId);
    }
  }, [screen, cacheScope, selectedId, libraryLoading, libraryError, libraries]);
  const [documentError, setDocumentError] = useState("");
  const setSidebarOpen = useUiStore((state) => state.setSidebarOpen);
  const [modal, setModal] = useState<
    "create" | "edit" | null
  >(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [tagsInput, setTagsInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState("");
  const [notice, setNotice] = useState<{
    text: string;
    error?: boolean;
  } | null>(null);
  const [sourcePreview, setSourcePreview] = useState<Reading | null>(null);
  useEffect(()=>setChecked([]),[trash,docFilter,documentSearch,selectedId]);
  const selectedRef = useRef(selectedId);
  const documentRequest = useRef(0);
  selectedRef.current = selectedId;

  const notifyError = useCallback((error: unknown) => {
    setNotice({
      text: error instanceof Error ? error.message : "请求失败，请稍后重试",
      error: true,
    });
  }, []);
  const loadLibraries = useCallback(async () => {
    const sequence = ++libraryRequest.current;
    const isCurrent = () => sequence === libraryRequest.current &&
      libraryDestinationRef.current === libraryDestination;
    setLibraryLoading(true);
    try {
      const data = await request<KnowledgeBase[]>("/knowledge-bases");
      if (isCurrent()) {
        setLibraries(data);
        cacheLibraries(cacheScope, data);
        setLibraryError("");
      }
    } catch (error) {
      if (isCurrent()) {
        setLibraryError(error instanceof Error ? error.message : "知识库加载失败");
        throw error;
      }
    } finally {
      if (isCurrent()) {
        setLibraryLoadedFor(libraryDestination);
        setLibraryLoading(false);
      }
    }
  }, [libraryDestination, cacheScope]);
  const loadDocuments = useCallback(async (id: string, quiet = false) => {
    const sequence = ++documentRequest.current;
    if (!quiet) {
      // 骨架即将替换数据行时，如果焦点还在表格内，先移到仍然存在的表格容器，避免掉到 body。
      if (documentTableRef.current?.contains(document.activeElement)) {
        documentTableRef.current.focus({ preventScroll: true });
      }
      setLoading(true);
    }
    try {
      const data = await request<SourceDocument[]>(
        `/knowledge-bases/${id}/documents`,
      );
      if (sequence === documentRequest.current && selectedRef.current === id) {
        cacheDocuments(cacheScope, id, data);
        setDocuments(data);
        setDocumentError("");
      }
    } catch (error) {
      if (sequence === documentRequest.current && selectedRef.current === id)
        setDocumentError(error instanceof Error ? error.message : "文档加载失败");
      throw error;
    } finally {
      if (sequence === documentRequest.current && selectedRef.current === id)
        setLoading(false);
    }
  }, [cacheScope]);
  useEffect(() => {
    // SPA navigation keeps this workspace mounted, including after Agent writes.
    // Re-read authorized metadata before treating a cached miss as inaccessible.
    setLibraryLoadedFor(null);
    void loadLibraries().catch(notifyError);
  }, [loadLibraries, notifyError]);
  useEffect(() => {
    const admitted = (event: Event) => {
      const id = (event as CustomEvent<{ library: string }>).detail.library;
      if (id === selectedRef.current) void loadDocuments(id, true).catch(notifyError);
      void loadLibraries().catch(notifyError);
    };
    window.addEventListener("rag-upload-admitted", admitted);
    return () => window.removeEventListener("rag-upload-admitted", admitted);
  }, [loadDocuments, loadLibraries, notifyError]);
  useEffect(() => {
    setDocumentError("");
    setDeleting([]);
    setSourcePreview(null);
    setDocumentSearch("");
    setTrash(false);
    if (!selectedId) {
      setDocuments([]);
      setDocumentsRevalidating(false);
      setLoading(false);
      return;
    }
    const cached = readCachedDocuments(cacheScope, selectedId);
    if (cached) {
      // stale-while-revalidate：先显示上次的文档，再静默核对；表格保持可读，仅局部 aria-busy。
      setDocuments(cached);
      setLoading(false);
      setDocumentsRevalidating(true);
      void loadDocuments(selectedId, true)
        .catch(notifyError)
        .finally(() => {
          if (selectedRef.current === selectedId) setDocumentsRevalidating(false);
        });
      return;
    }
    setDocuments([]);
    setDocumentsRevalidating(false);
    void loadDocuments(selectedId).catch(notifyError);
  }, [selectedId, loadDocuments, notifyError, cacheScope]);
  useEffect(() => {
    if (
      !selectedId ||
      !documents.some((doc) => ["queued", "processing"].includes(doc.status) || ["queued", "running"].includes(doc.job?.state ?? ""))
    )
      return;
    const timer = setInterval(() => {
      loadDocuments(selectedId, true).catch(notifyError);
      loadLibraries().catch(notifyError);
    }, 3000);
    return () => clearInterval(timer);
  }, [documents, selectedId, loadDocuments, loadLibraries, notifyError]);
  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  function openModal(next: "create" | "edit" | "upload") {
    if (next === "upload") {
      if (selected) uploads.open({ id: selected.id, name: selected.name, search_mode: selected.search_mode });
      return;
    }
    setModalError("");
    setTagsInput("");
    setName("");setDescription("");setColor(0);
    setModal(next);
  }
  function openEditLibrary(selected:KnowledgeBase) {
    setEditingId(selected.id);
    setColor(catalog.prefs[selected.id]?.color??0);
    setName(selected.name);
    setDescription(selected.description || "");
    setTagsInput(selected.tags.join(", "));
    setModalError("");
    setModal("edit");
  }
  async function updateLibrary(event: FormEvent) {
    event.preventDefault();
    if (!editingId) return;
    setBusy(true);
    setModalError("");
    try {
      await request(`/knowledge-bases/${editingId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          description: description.trim() || null,
          tags: tagsInput.split(",").map((tag) => tag.trim()).filter(Boolean),
        }),
      });
      setModal(null);
      catalog.change(editingId,{color});
      setNotice({ text: "知识库信息已更新" });
      await loadLibraries();
    } catch (error) {
      setModalError(error instanceof Error ? error.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }
  async function changeLibraryArchive(action: "archive" | "restore") {
    if (!selectedId) return;
    setBusy(true);
    try {
      await request(`/knowledge-bases/${selectedId}/${action}`, {
        method: "POST",
      });
      setNotice({ text: action === "archive" ? "知识库已归档" : "知识库已恢复" });
      await refresh(selectedId);
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  }
  function openReplacement(doc: SourceDocument) {
    setModal(null);
    if (selected && doc.content_hash) uploads.open({ id: selected.id, name: selected.name, search_mode: doc.search_mode, replacement: { id: doc.id, hash: doc.content_hash }, filename: doc.filename });
  }
  async function refresh(id: string) {
    if (selectedRef.current === id) setDocumentsRevalidating(true);
    try {
      await Promise.all([
        selectedRef.current === id ? loadDocuments(id, true) : Promise.resolve(),
        loadLibraries(),
      ]);
    } finally {
      if (selectedRef.current === id) setDocumentsRevalidating(false);
    }
  }
  async function refreshDocuments() {
    if (!selectedId || loading || documentsRevalidating) return;
    setDocumentsRevalidating(true);
    try {
      await loadDocuments(selectedId, true);
    } catch (error) {
      notifyError(error);
    } finally {
      if (selectedRef.current === selectedId) setDocumentsRevalidating(false);
    }
  }
  async function createLibrary(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setModalError("");
    try {
      const created = await request<KnowledgeBase>("/knowledge-bases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          search_mode: new FormData(event.currentTarget as HTMLFormElement).get("search_mode"),
          name: name.trim(),
          description: description.trim() || null,
          tags: tagsInput.split(",").map((tag) => tag.trim()).filter(Boolean),
        }),
      });
      setLibraries((items) => {
        const next = [created, ...items];
        cacheLibraries(cacheScope, next);
        return next;
      });
      catalog.change(created.id,{color});
      openLibrary(created.id);
      setName("");
      setDescription("");
      setTagsInput("");
      setModal(null);
      setNotice({ text: "知识库已创建" });
    } catch (error) {
      setModalError(error instanceof Error ? error.message : "创建失败");
    } finally {
      setBusy(false);
    }
  }
  async function updateDocuments(
    docs: SourceDocument[],
    action: "delete" | "restore",
  ) {
    const id = selectedId;
    setBusy(true);
    try {
      const failed:string[]=[];
      for(const doc of docs){
        try{
          await request(`/documents/${doc.id}${action==="restore"?"/restore":""}`,{method:action==="delete"?"DELETE":"POST"});
        }catch{failed.push(doc.id)}
      }
      setDeleting([]);
      setChecked(failed);
      setNotice(failed.length?{error:true,text:`${failed.length} 份文档操作失败，请重试`}:{
        text: action === "delete" ? "文档已移至回收站" : "文档已恢复，请在全部文档中查看处理状态",
      });
      await refresh(id);
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  }
  async function updateJob(doc: SourceDocument, action: "retry" | "cancel") {
    if (!doc.job) return;
    setBusy(true);
    try {
      await request(`/jobs/${doc.job.id}/${action}`, { method: "POST" });
      setNotice({ text: action === "retry" ? "任务已重新排队" : "任务已取消" });
      await refresh(selectedId);
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  }
  function showDocument(doc: SourceDocument, trigger = `[data-document-preview="${doc.id}"]`) {
    setSourcePreview({ document: doc, trigger });
  }
  const linkedDocument = params.get("document");
  const openedLinkedDocument = useRef("");
  useEffect(() => {
    if (screen !== "knowledge" || !linkedDocument || openedLinkedDocument.current === linkedDocument) return;
    const doc = documents.find(item => item.id === linkedDocument && item.knowledge_base_id === selectedId);
    if (doc) {
      openedLinkedDocument.current = linkedDocument;
      void showDocument(doc);
    }
  }, [linkedDocument, documents, selectedId, screen]);
  function openLibrary(id: string) {
    setSidebarOpen(false);
    router.push(`/knowledge/${id}/documents`, { scroll: false });
  }
  // 已加载过的知识库元数据可以直接复用：SPA 切换目标时保留旧内容，等刷新后再判断不可访问。
  const selected = !libraryError
    ? libraries.find((item) => item.id === selectedId)
    : undefined;
  const activeDocuments = documents.filter((doc) => doc.status !== "deleted");
  const visibleDocuments = documents.filter(
    (doc) =>
      (doc.status === "deleted") === trash &&
      (trash || docFilter === "all" || (docFilter === "processing"
        ? doc.status === "processing" || doc.status === "queued"
        : doc.status === docFilter)) &&
      doc.filename.toLowerCase().includes(documentSearch.toLowerCase()),
  ).sort((a,b)=>sort==="name"?a.filename.localeCompare(b.filename,"zh"):Date.parse(b.updated_at??b.created_at)-Date.parse(a.updated_at??a.created_at));
  const batch=visibleDocuments.filter(d=>checked.includes(d.id));
  const canAsk=batch.length<=8&&batch.every(d=>d.is_active&&d.status==="ready"&&d.searchable!==false);
  const reading = sourcePreview && selected && !documentError &&
    (sourcePreview.ask ?? [sourcePreview.document]).every(source => documents.some(d =>
      d.id === source.id && d.knowledge_base_id === selected.id &&
      d.version_number === source.version_number && d.status === source.status &&
      (!sourcePreview.ask || (d.searchable !== false && selected.status !== "archived"))
    )) ? sourcePreview : null;
  const filteredLibraries = catalog.list(filterLibraries(libraries, librarySearch, selectedTags, statusFilter));

  return (
    <>
      <WorkspaceShell screen={screen} libraries={libraries}>
      {screen === "chat" ? (
        <ChatWorkspace libraries={libraries} conversationId={params.get("conversation")} libraryId={chatLibraryId}
          initialWork={!params.has("conversation") && params.get("audio") ? audioWork(cacheScope, params.get("audio")!) : undefined}
          libraryLoading={libraryLoading} libraryError={!!libraryError} />
      ) : <>
        {reading&&selected?<KnowledgeReader entry={reading} library={selected} libraries={libraries} scope={cacheScope}
          page={reading.document.id===linkedDocument?Math.max(1,Number(params.get("page"))||1):1}
          close={()=>{setSourcePreview(null);requestAnimationFrame(()=> (document.querySelector<HTMLElement>(reading.trigger)??documentTableRef.current)?.focus({preventScroll:true}))}}/>:
        <WorkspaceHeader title={screen === "catalog" ? "知识库" : selected?.name || "知识库"}
          titleContent={screen === "knowledge" ? (
            <KnowledgeNavigation
              screen={screen}
              selected={selected}
              filteredLibraries={filteredLibraries}
              librarySearch={librarySearch}
              libraryLoading={libraryLoading}
              canEdit={canEdit}
              onCatalog={() => router.push("/knowledge", { scroll: false })}
              onLibrarySearchChange={setLibrarySearch}
              onOpenLibrary={openLibrary}
              onCreateLibrary={() => openModal("create")}
            />
          ) : undefined}
          context={screen === "knowledge" && selected && selected.status !== "ready"
            ? <span className={`library-status ${selected.status}`}>
                {LIBRARY_STATUS[selected.status] || selected.status}
              </span>
            : undefined}
          actions={screen === "catalog" ? <button className="primary" disabled={!canEdit} onClick={() => openModal("create")}>
            <Plus size={16} />新建知识库
          </button> : selected && (
            selected.status === "archived" ? (
              <button type="button" className="secondary" disabled title="知识库已归档，恢复后可用于问答">
                <MessageSquare size={15} aria-hidden="true" />前往问答
              </button>
            ) : <Link className="secondary" href={`/?chat=1&library=${encodeURIComponent(selected.id)}`} scroll={false}>
              <MessageSquare size={15} aria-hidden="true" />前往问答
            </Link>
          )} />}
        <div className="workspace-body" hidden={!!reading}>
        {libraryError && screen === "catalog" && <div className="workspace-request-error" role="alert">
          <CircleAlert size={16} /><span>{libraryError}</span>
          <button className="secondary" onClick={() => void loadLibraries().catch(notifyError)}><RefreshCw size={15} />重试</button>
        </div>}
        {screen === "catalog" ? (
          <Motion.section
            className="catalog"
            aria-label="知识库列表"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={motionTransition.reveal}
          >
            <div className="catalog-toolbar">
              <div className="kb-line kb-tabs">{[["all","全部"],["recent","最近使用"],["pinned","已置顶"]].map(([key,title])=>
                <button key={key} aria-pressed={catalog.tab===key} onClick={()=>catalog.setTab(key)}>{title} {catalog.tab===key&&!libraryLoading&&filteredLibraries.length}</button>)}</div>
              <div className="catalog-toolbar-actions">
                <FilterMenu label="排序" value={catalog.sort} onChange={catalog.setSort} options={[{value:"recent",label:"最近使用"},{value:"date",label:"最近创建"},{value:"name",label:"名称"}]}/>
                {libraries.some((item) => item.status !== "ready") || statusFilter !== "all" ? (
                  <FilterMenu label="状态" value={statusFilter} width={160}
                    onChange={(value) => setStatusFilter(value as typeof statusFilter)}
                    options={[
                      { value: "all", label: "全部状态" },
                      { value: "ready", label: "可用" },
                      { value: "processing", label: "处理中" },
                      { value: "error", label: "处理失败" },
                      { value: "draft", label: "草稿" },
                      { value: "archived", label: "已归档" },
                    ]} />
                ) : null}
                <TagFilter tags={libraryTags} selected={selectedTags} loading={libraryLoading}
                  onToggle={toggleTag} onClear={() => setSelectedTags([])} />
                <SearchInput
                  label="搜索知识库"
                  placeholder="搜索知识库"
                  value={librarySearch}
                  onChange={(event) => setLibrarySearch(event.target.value)}
                  onClear={() => setLibrarySearch("")}
                  className="catalog-search"
                />
              </div>
            </div>
            {libraryLoading && !libraries.length && <WorkspaceSkeleton variant="cards" />}
            <LibraryGrid catalog={catalog} edit={openEditLibrary} filteredLibraries={filteredLibraries} libraryLoading={libraryLoading} openLibrary={openLibrary} />
            {!libraryLoading && !libraryError && !filteredLibraries.length && (
              <Motion.div
                className="empty-state"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
              >
                <BookOpen size={30} />
                <h2>
                  {librarySearch || selectedTags.length || statusFilter !== "all"
                      ? "没有匹配的知识库"
                      : catalog.tab==="pinned"?"还没有置顶的知识库":catalog.tab==="recent"?"暂无最近使用的知识库":"还没有知识库"}
                </h2>
                {librarySearch || selectedTags.length || statusFilter !== "all" ||catalog.tab!=="all"? (
                  <button type="button" className="text-button"
                    onClick={() => { catalog.setTab("all");setLibrarySearch(""); setSelectedTags([]); setStatusFilter("all"); }}>
                    清除筛选
                  </button>
                ) : (
                  <button type="button" className="primary" disabled={!canEdit}
                    onClick={() => openModal("create")}>
                    <Plus size={16} />新建知识库
                  </button>
                )}
              </Motion.div>
            )}
          </Motion.section>
        ) : selected ? (
          <>
            {/* 分区是同一知识库的三个视角，属于页内切换；放在主区页签里，
                左面板只保留「我在哪个库、还能去哪」，不再承担页内切换。 */}
            {screen === "knowledge" && (
              <nav className="library-tabs" aria-label="知识库分区">
                {([
                  ["documents", "文档"],
                  ["retrieval", "检索测试"],
                  ["settings", "设置"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={view === key}
                    className={view === key ? "library-tab selected" : "library-tab"}
                    disabled={key === "retrieval" && selected?.status === "archived"}
                    onClick={() => {
                      if (view === key) return;
                      router.push(`/knowledge/${selectedId}/${key}`, { scroll: false });
                    }}
                  >
                    {label}
                  </button>
                ))}
              </nav>
            )}
            {screen === "knowledge" && view === "settings" ? (
              <LibrarySettings key={selected.id} selected={selected} busy={busy} canEdit={canEdit}
                upgrade={() => setUpgrade({ library: selected })}
                documents={activeDocuments} unavailable={loading||!!documentError} refresh={loadLibraries}
                restore={() => void changeLibraryArchive("restore")} archive={() => setConfirmArchive(true)} />
            ) : screen === "knowledge" && view === "retrieval" ? (
              selected.status==="archived"?<p className="kb-empty">知识库已归档，恢复后可检索。</p>:documentError?<button onClick={()=>void refreshDocuments()}>文档加载失败，重试</button>:loading?<WorkspaceSkeleton/>:<RetrievalPanel
                key={selectedId}
                knowledgeBaseId={selectedId}
                documents={activeDocuments}
                onPreview={(document,match,trigger)=>setSourcePreview({document,match,trigger})}
              />
            ) : (
              <Motion.section
                className="documents-view"
                id="documents-view"
                aria-label="文档"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={motionTransition.reveal}
              >
                {documentError && <div className="workspace-request-error" role="alert">
                  <CircleAlert size={16} /><span>{documentError}</span>
                  <button className="secondary" onClick={() => void loadDocuments(selectedId, documents.length > 0).catch(notifyError)}><RefreshCw size={15} />重试</button>
                </div>}
                <div className="document-toolbar">
                  {/* 左侧只表达「在看什么」（文档 / 回收站），右侧是筛选与操作；
                      两类语义用一条竖线分开，避免视图切换与属性筛选混为一排。 */}
                  <div className="document-filters">
                    <button
                      className={!trash ? "active" : ""}
                      onClick={() => setTrash(false)}
                    >
                      全部文档
                      <span>{loading ? <span className="count-placeholder" aria-hidden="true" /> : activeDocuments.length}</span>
                    </button>
                    <button
                      className={trash ? "active" : ""}
                      onClick={() => setTrash(true)}
                    >
                      <Trash2 size={14} />
                      回收站
                      {!loading && documents.some((doc) => doc.status === "deleted") && (
                        <span>
                          {
                            documents.filter((doc) => doc.status === "deleted")
                              .length
                          }
                        </span>
                      )}
                    </button>
                  </div>
                  <div className="toolbar-actions">
                    <FilterMenu label="排序" value={sort} onChange={setSort} options={[{value:"date",label:"最近更新"},{value:"name",label:"名称"}]}/>
                    {!trash && <FilterMenu label="状态" value={docFilter} width={160}
                      onChange={(value) => setDocFilter(value as typeof docFilter)}
                      options={[
                        { value: "all", label: "全部状态" },
                        { value: "ready", label: "已就绪" },
                        { value: "processing", label: "处理中" },
                        { value: "failed", label: "处理失败" },
                      ]} />}
                    <span className="toolbar-separator" aria-hidden="true" />
                    <SearchInput
                      label="搜索文档"
                      placeholder="搜索文档…"
                      value={documentSearch}
                      onChange={(event) => setDocumentSearch(event.target.value)}
                      onClear={() => setDocumentSearch("")}
                      className="document-search"
                    />
                    <button
                      className="icon-button bordered"
                      title="刷新文档"
                      aria-label="刷新文档"
                      aria-disabled={loading || documentsRevalidating}
                      onClick={() => void refreshDocuments()}
                    >
                      <RefreshCw
                        size={16}
                        className={loading || documentsRevalidating ? "spin" : ""}
                      />
                    </button>
                    <button
                      className="primary"
                      disabled={!canEdit || selected.status === "archived"}
                      data-upload-trigger
                      onClick={() => openModal("upload")}
                    >
                      <Plus size={16} />
                      上传文档
                    </button>
                  </div>
                </div>
                {!!batch.length&&selected.status!=="archived"&&<div className="kb-line kb-batch">
                  <span>已选 {batch.length} 份</span>
                  {!trash && canEdit && batch.some(doc => doc.search_mode === "economy") &&
                    <button disabled={busy} onClick={() => setUpgrade({ library: selected, documents: batch })}>升级为高级模式</button>}
                  {!trash&&<button id="kb-ask" disabled={busy||!canAsk} onClick={()=>setSourcePreview({document:batch[0],ask:batch,trigger:"#kb-ask"})}>
                    <MessageSquare size={15}/>{canAsk?"询问 Agent":"最多选择 8 份已就绪文档"}</button>}
                  <button disabled={busy} onClick={()=>trash?void updateDocuments(batch,"restore"):setDeleting(batch)}>{trash?"恢复":"移至回收站"}</button>
                  <button disabled={busy} onClick={()=>setChecked([])}>取消选择</button>
                </div>}
                <div
                  className="table-wrap document-table"
                  ref={documentTableRef}
                  tabIndex={-1}
                  aria-busy={loading || documentsRevalidating}
                >
                  <DocumentTable loading={loading} visibleDocuments={visibleDocuments} trash={trash}
                    upgrade={doc => setUpgrade({ library: selected, documents: [doc] })}
                    checked={batch.map(d=>d.id)} setChecked={setChecked}
                    busy={busy} canEdit={canEdit&&selected.status!=="archived"} showDocument={showDocument} updateDocument={(doc,action)=>action==="delete"?setDeleting([doc]):void updateDocuments([doc],action)}
                    updateJob={updateJob} openReplacement={openReplacement} />
                  {!loading && !documentError && !visibleDocuments.length && (
                    trash || documentSearch || docFilter!=="all" ? (
                      <div className="empty-state">
                        <span className="empty-icon">
                          {trash
                            ? <Trash2 size={28} strokeWidth={1.4} />
                            : <Search size={28} strokeWidth={1.4} />}
                        </span>
                        <h2>{trash&&!documentSearch ? "回收站为空" : "没有匹配的文档"}</h2>
                      </div>
                    ) : (
                      <section className="empty-state document-empty-guide" aria-label="开始使用这个知识库">
                        <h2>这个知识库还没有文档</h2>
                        <p className="document-empty-hint">
                          {selected.search_mode === "economy" ? "解析完成后可按关键词检索，也可选择文档升级为高级模式。" : "处理完成后可按文字或图表内容检索。"}
                        </p>
                        <ol className="document-empty-steps">
                          <li>
                            <span className="document-empty-index" aria-hidden="true">1</span>
                            <div>
                              <strong>上传文档</strong>
                              <small>支持 PDF、Word、Markdown、TXT 等格式</small>
                            </div>
                            <button
                              type="button"
                              className="primary"
                              disabled={!canEdit || selected.status === "archived"}
                              data-upload-trigger
                              onClick={() => openModal("upload")}
                            >
                              <Upload size={15} />上传文档
                            </button>
                          </li>
                          <li>
                            <span className="document-empty-index" aria-hidden="true">2</span>
                            <div>
                              <strong>等待处理完成</strong>
                              <small>状态变为「已就绪」后才会进入检索</small>
                            </div>
                            <span className="document-empty-note">上传后在此查看进度</span>
                          </li>
                          <li>
                            <span className="document-empty-index" aria-hidden="true">3</span>
                            <div>
                              <strong>验证检索效果</strong>
                              <small>用真实问题确认召回与引用位置</small>
                            </div>
                            <button
                              type="button"
                              className="secondary"
                              disabled={selected.status === "archived"}
                              onClick={() => router.push(`/knowledge/${selectedId}/retrieval`, { scroll: false })}
                            >
                              去检索测试
                            </button>
                          </li>
                        </ol>
                      </section>
                    )
                  )}
                </div>
                {!documentError && <footer className="table-footer">
                  <span role="status" aria-live="polite" aria-atomic="true">
                    {loading
                      ? "正在加载文档…"
                      : `共 ${visibleDocuments.length} 份${trash ? "已删除" : ""}文档`}
                  </span>
                </footer>}
              </Motion.section>
            )}
          </>
        ) : libraryLoading ? (
          <WorkspaceSkeleton />
        ) : libraryError ? (
          <div className="workspace-empty">
            <CircleAlert size={34} strokeWidth={1.4} />
            <h2>知识库内容暂时无法加载</h2>
            <p>{libraryError}</p>
            <button className="secondary" onClick={() => void loadLibraries().catch(notifyError)}>
              <RefreshCw size={15} />重试
            </button>
          </div>
        ) : (
          <div className="workspace-empty">
            <Layers3 size={36} strokeWidth={1.4} />
            <h2>无法访问这个知识库</h2>
            <p>知识库可能已删除，或你没有访问权限。</p>
              <button
                className="secondary"
                onClick={() => router.replace("/knowledge", { scroll: false })}
              >
                查看全部知识库
              </button>
          </div>
        )}
        </div>
      </>}
      </WorkspaceShell>
      <AnimatePresence initial={false}>
        {notice && (
          <Motion.div
            className={`toast ${notice.error ? "error" : ""}`}
            role={notice.error ? "alert" : "status"}
            initial={{ opacity: 0, y: 18, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.98 }}
            transition={springToast}
          >
            {notice.error ? <CircleAlert size={17} /> : <Check size={17} />}
            <span>{notice.text}</span>
            <button
              className="icon-button"
              aria-label="关闭通知"
              onClick={() => setNotice(null)}
            >
              <X size={15} />
            </button>
          </Motion.div>
        )}
      </AnimatePresence>
      {upgrade && <UpgradeDialog target={upgrade} close={() => setUpgrade(undefined)} complete={count => {
        setUpgrade(undefined);
        setChecked([]);
        setNotice({ text: count ? `已提交 ${count} 份文档升级` : "已更新检索模式" });
        void refresh(upgrade.library.id).catch(notifyError);
      }} />}
      {confirmArchive && (
        <ArchiveLibraryDialog name={selected?.name} busy={busy} close={() => setConfirmArchive(false)}
          archive={() => void changeLibraryArchive("archive")} />
      )}
      {(modal === "create" || modal === "edit") && (
        <LibraryFormDialog key={modal} mode={modal} busy={busy} modalError={modalError}
          color={color} setColor={setColor}
          name={name} description={description} tagsInput={tagsInput}
          setName={setName} setDescription={setDescription} setTagsInput={setTagsInput}
          close={() => setModal(null)} submit={modal === "create" ? createLibrary : updateLibrary} />
      )}
      {!!deleting.length&&<Modal title="移至回收站" busy={busy} onClose={()=>setDeleting([])} initialFocusSelector=".secondary">
        <div className="modal-form"><p>{deleting.length===1?deleting[0].filename:`已选 ${deleting.length} 份文档`} 将不再参与检索和问答，可从回收站恢复。</p>
        <div className="modal-footer"><button className="secondary" disabled={busy} onClick={()=>setDeleting([])}>取消</button>
        <button className="button-danger" disabled={busy} onClick={()=>void updateDocuments(deleting,"delete")}>移至回收站</button></div></div>
      </Modal>}
    </>
  );
}
