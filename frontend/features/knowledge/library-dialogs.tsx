import type { FormEvent } from "react";
import { Archive, Loader2 } from "lucide-react";
import { Modal } from "../../components/ui/modal";
import {colors} from "./library-preferences";

export function ArchiveLibraryDialog({ name, busy, close, archive }: {
  name?: string; busy: boolean; close: () => void; archive: () => void;
}) {
  return (
    <Modal title="归档知识库" onClose={close} busy={busy}
      initialFocusSelector=".modal-footer .secondary">
      <div className="modal-form">
        <p className="confirm-copy">归档后将无法上传、检索或开始新问答，可随时恢复。</p>
        <p className="confirm-target" title={name}>{name}</p>
        <div className="modal-footer">
          <button type="button" className="secondary" onClick={close}>取消</button>
          <button type="button" className="button-danger" disabled={busy}
            onClick={() => { close(); archive(); }}>
            <Archive size={15} />归档知识库
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function LibraryFormDialog({ mode, busy, name, description, tagsInput, modalError,color,setColor,
  setName, setDescription, setTagsInput, close, submit }: {
  mode: "create" | "edit";
  color:number;
  setColor:(value:number)=>void;
  busy: boolean;
  name: string;
  description: string;
  tagsInput: string;
  modalError: string;
  setName: (value: string) => void;
  setDescription: (value: string) => void;
  setTagsInput: (value: string) => void;
  close: () => void;
  submit: (event: FormEvent) => void;
}) {
  const editing = mode === "edit";
  const optionalFields = <>
    <label>
      描述<span className="optional">选填</span>
      <textarea rows={3} value={description} onChange={(event) => setDescription(event.target.value)}
        maxLength={editing ? 2000 : undefined} placeholder={editing ? undefined : "知识库描述"} />
    </label>
    <label>
      标签<span className="optional">选填，用逗号分隔</span>
      <input maxLength={500} value={tagsInput} onChange={(event) => setTagsInput(event.target.value)}
        placeholder="例如：产品、技术、内部" />
    </label>
  </>;
  return (
    <Modal title={editing ? "编辑知识库" : "新建知识库"} onClose={close} busy={busy}>
      <form className="modal-form" onSubmit={submit}>
        <div className="kb-colors" role="group" aria-label="图标颜色">{colors.map((c,i)=><button key={c} type="button" style={{background:c}} aria-label={["绿色","蓝色","棕色","紫色","玫红"][i]} aria-pressed={color===i} onClick={()=>setColor(i)}/>)}</div>
        <label>
          名称
          <input
            autoFocus
            required
            maxLength={200}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={editing ? undefined : "例如：产品文档"}
          />
        </label>
        {editing ? optionalFields : <>
          <fieldset className="kb-mode" disabled={busy}>
            <legend>新文档的检索模式</legend>
            <label>
              <input type="radio" name="search_mode" value="economy" defaultChecked />
              <span>经济模式<small>用原文中的关键词查找。以后可按篇或整库升级。</small></span>
            </label>
            <label>
              <input type="radio" name="search_mode" value="smart" />
              <span>高级模式<small>也能换个说法查找，或查找图表和扫描页。创建后不能降级。</small></span>
            </label>
            <p>两种模式的解析、存储和问答均按用量计费。高级模式另计图文索引、重排和看图问答费用。</p>
          </fieldset>
          <details className="kb-optional">
            <summary>描述和标签（选填）</summary>
            {optionalFields}
          </details>
        </>}
        {modalError && (
          <p className="form-error" role="alert">
            {modalError}
          </p>
        )}
        <div className="modal-footer">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={close}
          >
            取消
          </button>
          <button
            className="primary"
            type="submit"
            disabled={busy || !name.trim()}
          >
            {busy && <Loader2 size={15} className="spin" />}{editing ? "保存修改" : "创建知识库"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
