"use client";

import { useState } from "react";
import { ChevronDown, Globe, Pencil, Plus } from "lucide-react";
import { Dialog } from "../../../components/ui/dialog";
import { moveSelectionFocus } from "../../../components/ui/selection-list";
import "./public-model-catalog.css";

export const modelAddTrigger = "[data-model-add-trigger]";

export function AddModelMenu({ onPublic, onManual }: { onPublic: () => void; onManual: () => void }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  return <>
    <button className="primary public-model-trigger" type="button" data-model-add-trigger
      aria-haspopup="menu" aria-expanded={!!anchor} onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown" && !anchor) { event.preventDefault(); setAnchor(event.currentTarget); }
      }}><Plus size={16} aria-hidden="true" />添加模型<ChevronDown size={15} aria-hidden="true" /></button>
    {anchor && <Dialog title="添加模型" anchor={anchor} anchorWidth={196} anchorAlign="end" anchorMotion="menu"
      restoreFocusSelector={modelAddTrigger} initialFocusSelector='[role="menuitem"]' onClose={() => setAnchor(null)}>
      <div className="account-menu-list public-model-menu" role="menu" aria-label="添加模型"
        onKeyDown={(event) => { moveSelectionFocus(event, '[role="menuitem"]'); }}>
        <button className="account-menu-item" type="button" role="menuitem" tabIndex={-1} onClick={() => { setAnchor(null); onPublic(); }}>
          <Globe size={16} aria-hidden="true" /><span>从公开目录添加</span>
        </button>
        <button className="account-menu-item" type="button" role="menuitem" tabIndex={-1} onClick={() => { setAnchor(null); onManual(); }}>
          <Pencil size={16} aria-hidden="true" /><span>手动添加</span>
        </button>
      </div>
    </Dialog>}
  </>;
}
