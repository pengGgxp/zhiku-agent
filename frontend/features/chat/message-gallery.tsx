import { useId, useState } from "react";
import { Check, Columns2 } from "lucide-react";
import { Modal } from "../../components/ui/modal";
import { useAuth } from "../auth/session";
import { FilePreview, InlineFileImage } from "../resources/resource-preview";
import type { FileReference } from "../resources/file-preview-access";
import "./message-gallery.css";

type Picture = Extract<FileReference, { id: string }> & { version?: number };

// 奇数张先排三张，其余成对，避免最后一张独占整行。
function galleryRows(files: Picture[], sent: boolean) {
  const rows: Picture[][] = [];
  for (let i = 0; i < files.length;) {
    const remaining = files.length - i;
    const count = remaining % 2 || (sent && remaining > 4) ? 3 : 2;
    rows.push(files.slice(i, i + count));
    i += count;
  }
  return rows;
}

function studioActions(file: Picture) {
  if (file.type !== "resource" || !/\.(png|jpe?g|webp)$/i.test(file.name)) return null;
  return <div className="gallery-handoff">
    {(["edit", "reference"] as const).map(action => <a key={action} target="_blank" rel="noopener"
      href={`/image-studio?${new URLSearchParams({ action, file: file.id, ...(file.version ? { version: String(file.version) } : {}) })}`}>
      {action === "edit" ? "编辑" : "用作参考图"}
    </a>)}
  </div>;
}

export function MessageGallery({ files, sent = false }: { files: Picture[]; sent?: boolean }) {
  const { session } = useAuth();
  const scope = session.user.id;
  const id = useId();
  const [preview, setPreview] = useState<string>();
  const [selected, select] = useState<string[] | null>(null);
  const [comparing, compare] = useState(false);
  const [ratios, setRatios] = useState<Record<string, number>>({});
  const current = files.find(file => file.id === preview);
  const chosen = files.filter(file => selected?.includes(file.id));
  const multiple = files.length > 1;
  if (!files.length) return null;
  return <div className={`message-gallery${sent ? " sent-gallery" : " message-image-results"}`} data-gallery={id}>
    <div className="gallery-grid" data-count={files.length}>
      {galleryRows(files, sent).map(row => {
        const total = row.reduce((sum, file) => sum + (ratios[file.id] ?? 1), 0);
        return <div className="gallery-row" key={row[0].id}>
          {row.map(file => {
            const picked = chosen.includes(file);
            const ratio = ratios[file.id] ?? 1;
            return <div key={file.id} className="gallery-item" data-picture={file.id}
              style={{ flex: `${ratio / total} 1 0`,
                maxWidth: ratio * (multiple ? sent ? 180 : 350 : 480) }}>
              <InlineFileImage file={file} scope={scope} onOpen={() => setPreview(file.id)}
                onRatio={value => setRatios(old => old[file.id] === value ? old : { ...old, [file.id]: value })} />
              {selected && <button type="button" className="gallery-pick" aria-pressed={picked}
                aria-label={`选择 ${file.name}`} disabled={!picked && chosen.length >= 2}
                onClick={() => select(picked ? selected.filter(key => key !== file.id) : [...selected, file.id])}>
                <span>{picked && <Check size={14} />}</span>
              </button>}
              {!selected && studioActions(file)}
            </div>;
          })}
        </div>;
      })}
    </div>
    {!sent && multiple && <div className="gallery-actions">
      <button type="button" className="text-button" disabled={!!selected && chosen.length !== 2}
        onClick={() => selected ? compare(true) : select([])}>
        <Columns2 size={15} />{selected ? `比较所选 (${chosen.length}/2)` : "并排比较"}
      </button>
      {selected && <button type="button" className="text-button" onClick={() => select(null)}>取消选择</button>}
    </div>}
    {comparing && chosen.length === 2 && <Modal title="并排比较" fullScreen
      restoreFocusSelector={`[data-gallery="${id}"] .gallery-actions button`} onClose={() => compare(false)}>
      <div className="gallery-comparison" data-comparison={id}>{chosen.map(file => <figure key={file.id} data-picture={file.id}>
        <InlineFileImage file={file} scope={scope} onOpen={() => setPreview(file.id)} />
        <figcaption>{file.name}</figcaption>
      </figure>)}</div>
    </Modal>}
    {current && <FilePreview scope={scope} file={current} gallery={comparing ? chosen : files} onClose={() => setPreview(undefined)}
      imageActions={file => file.type !== "resource-path" && studioActions(file)}
      restoreFocusSelector={`[${comparing ? "data-comparison" : "data-gallery"}="${id}"] [data-picture="${current.id}"] .inline-image-open`} />}
  </div>;
}
