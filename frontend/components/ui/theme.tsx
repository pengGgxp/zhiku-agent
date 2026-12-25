"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { SunMoon, Moon, Sun } from "lucide-react";
import { ChoiceMenu } from "./choice-menu";

const options = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];
const Theme = createContext<{ mode: string; choose: (value: string) => void } | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState("system");
  function apply(value: string | null) {
    const next = options.find(item => item.value === value)?.value ?? "system";
    document.documentElement.dataset.theme = next;
    setMode(next);
  }
  function choose(value: string) {
    apply(value);
    try { localStorage.setItem("youpu-theme", value); } catch { /* 禁用存储时仍在本页生效。 */ }
  }
  useEffect(() => {
    function sync(event?: StorageEvent) {
      if (event && event.key !== "youpu-theme" && event.key !== null) return;
      try { apply(localStorage.getItem("youpu-theme")); } catch { apply(null); }
    }
    sync();
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  return <Theme.Provider value={{ mode, choose }}>{children}</Theme.Provider>;
}

export function ThemeMenu({ showLabel = false }: { showLabel?: boolean }) {
  const theme = useContext(Theme);
  if (!theme) throw new Error("ThemeProvider 未挂载");
  const Icon = theme.mode === "system" ? SunMoon : theme.mode === "dark" ? Moon : Sun;
  return <ChoiceMenu label="外观" options={options} value={theme.mode} onChange={theme.choose}
    triggerClass="theme-trigger" icon={<Icon size={18} aria-hidden />} iconOnly={!showLabel} />;
}
