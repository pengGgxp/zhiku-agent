import type { FormEvent } from "react";
import { Trash2 } from "lucide-react";
import { Modal } from "../../components/ui/modal";

type DialogProps = { title: string; modalBusy: boolean; modalError: string; close: () => void };

export function RenameConversationDialog({ title, modalBusy, modalError, close, setTitle, rename }: DialogProps & {
  setTitle: (value: string) => void;
  rename: (event: FormEvent) => void;
}) {
  return (
    <Modal
      title="重命名对话"
      busy={modalBusy}
      initialFocusSelector='.modal-form input'
      onClose={close}
    >
      <form className="modal-form" onSubmit={(event) => void rename(event)}>
        <label>
          名称
          <input
            autoFocus
            required
            maxLength={200}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        {modalError && (
          <p className="form-error" role="alert">
            {modalError}
          </p>
        )}
        <div className="modal-footer">
          <button
            className="secondary"
            type="button"
            disabled={modalBusy}
            onClick={close}
          >
            取消
          </button>
          <button
            className="primary"
            disabled={modalBusy || !title.trim()}
            type="submit"
          >
            保存
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function DeleteConversationDialog({ title, modalBusy, modalError, close, remove }: DialogProps & {
  remove: () => void;
}) {
  return (
    <Modal
      title="删除对话"
      busy={modalBusy}
      initialFocusSelector='.modal-footer .secondary'
      onClose={close}
    >
      <div className="modal-form">
        <p className="confirm-copy">将删除这条对话及其消息，删除后不可恢复。</p>
        <p className="confirm-target" title={title}>{title}</p>
        {modalError && (
          <p className="form-error" role="alert">
            {modalError}
          </p>
        )}
        <div className="modal-footer">
          <button
            className="secondary"
            disabled={modalBusy}
            onClick={close}
          >
            取消
          </button>
          <button
            className="button-danger"
            disabled={modalBusy}
            onClick={() => void remove()}
          >
            <Trash2 size={15} />
            删除
          </button>
        </div>
      </div>
    </Modal>
  );
}
