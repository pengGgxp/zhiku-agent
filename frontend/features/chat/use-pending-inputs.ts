import { useEffect, useState } from "react";
import type { HeldInput } from "./chat-draft";

export function usePendingInputs(inputScope: string) {
  const [heldScope, setHeldScope] = useState("");
  const [held, setHeld] = useState<HeldInput[]>([]);
  const heldInputs = heldScope === inputScope ? held : [];
  useEffect(() => {
    let items: HeldInput[] = [];
    try { items = JSON.parse(sessionStorage.getItem(inputScope) ?? "[]"); } catch { /* Recover the empty list. */ }
    setHeld(Array.isArray(items) ? items : []);
    setHeldScope(inputScope);
  }, [inputScope]);
  useEffect(() => {
    if (heldScope !== inputScope) return;
    try {
      if (held.length) sessionStorage.setItem(inputScope, JSON.stringify(held));
      else sessionStorage.removeItem(inputScope);
    } catch { /* Storage is optional. */ }
  }, [held, heldScope, inputScope]);
  return { heldScope, held, heldInputs, setHeld };
}
