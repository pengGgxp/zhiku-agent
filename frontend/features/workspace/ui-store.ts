"use client";

import { create } from "zustand";

type UiState = {
  searchOrigin: HTMLElement | null;
  setSearchOrigin: (origin: HTMLElement | null) => void;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  collapsed: boolean;
  setCollapsed: (value: boolean) => void;
  historyHidden: boolean;
  toggleHistory: () => void;
};

export const useUiStore = create<UiState>((set) => ({
  searchOrigin: null,
  setSearchOrigin: (searchOrigin) => set({ searchOrigin }),
  sidebarOpen: false,
  setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
  collapsed: false,
  setCollapsed: (collapsed) => {
    set({ collapsed });
    try { localStorage.setItem("youpu-sidebar-hidden", String(collapsed)); } catch { /* 仅当前页面生效。 */ }
  },
  historyHidden: false,
  toggleHistory: () => set(state => ({ historyHidden: !state.historyHidden })),
}));
