"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Globe, Loader2, Puzzle, SlidersHorizontal, Sparkles, Wrench } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { Tooltip } from "../../components/ui/tooltip";
import type { ExtensionSelection } from "./extension-data";
import { useExtensionCatalog } from "./extension-catalog";
import "./extensions.css";

export function ExtensionPicker({ selection, disabled, supportsTools, onChange, web }: {
  web: { active: boolean; disabled: boolean; retry: boolean; status: string; toggle: () => void };
  selection: ExtensionSelection | null; disabled: boolean; supportsTools: boolean;
  onChange: (value: ExtensionSelection) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const { skills, servers, loading, error: loadError, retry } = useExtensionCatalog(open);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const anchor = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (disabled && !saving) setOpen(false); }, [disabled, saving]);
  const effective = selection ?? { skill_ids: [],
    mcp_server_ids: servers.filter(item => item.enabled && item.allowed_tools.length).map(item => item.id) };
  const unavailable = effective.mcp_server_ids.filter(id => !servers.some(item => item.id === id && item.enabled && item.allowed_tools.length)).length;
  const enabledSkills = skills.filter(item => item.enabled);
  const unavailableSkills = effective.skill_ids.filter(id => !enabledSkills.some(item => item.id === id));
  const enabledServers = servers.filter(item => item.enabled && item.allowed_tools.length);
  async function change(next: ExtensionSelection) {
    setSaving(true); setError("");
    try { await onChange(next); } catch (e) { setError(e instanceof Error ? e.message : "选择未保存"); }
    finally { setSaving(false); }
  }
  return <>
    <Tooltip content="联网搜索、Skill 和 MCP">
      <button ref={anchor} className="composer-tools" type="button" aria-label="工具" aria-expanded={open} aria-haspopup="dialog"
        disabled={disabled} onClick={() => setOpen(value => !value)}><SlidersHorizontal size={16} /><span>工具</span><ChevronDown size={12} /></button>
    </Tooltip>
    {web.active && <Tooltip content={web.status}><button type="button" className="composer-web" disabled={disabled}
      aria-label="关闭联网搜索" onClick={web.toggle}><Globe size={15} /><span>联网</span></button></Tooltip>}
    {open && <Dialog title="工具" anchor={anchor.current} anchorMotion="menu" anchorWidth={300}
      initialFocusSelector="button:not(:disabled), summary" onClose={() => setOpen(false)}>
      <div className="extension-picker-body">
        <button type="button" className="composer-web-option" disabled={web.disabled} aria-pressed={web.active}
          onClick={web.toggle}><Globe size={16} /><span>{web.retry ? "重试联网状态" : "联网搜索"}<small>{web.status}</small></span>
          {web.active && <Check size={15} />}</button>
        {!supportsTools && <p className="extension-picker-notice">当前请求无法使用扩展工具。可取消已选项，或切换到支持工具调用的模型。</p>}
        {loading ? <div className="extension-picker-loading"><Loader2 size={18} className="spin" aria-label="正在加载扩展" /><span>正在读取扩展…</span></div>
          : error || loadError ? <div className="extension-picker-error" role="alert"><p>{error || loadError}</p><button type="button" className="secondary" onClick={() => { setError(""); retry(); }}>重试</button></div> : <>
          <details className="composer-tool-group">
            <summary><Sparkles size={16} />Skills <small>{effective.skill_ids.length || ""}</small><ChevronRight size={14} /></summary>
            {enabledSkills.length ? <div className="extension-picker-list">
              {enabledSkills.map(item => (
                <button type="button" key={item.id} aria-pressed={effective.skill_ids.includes(item.id)}
                  disabled={saving || (!supportsTools && !effective.skill_ids.includes(item.id))}
                  onClick={() => void change({ ...effective, skill_ids: effective.skill_ids.includes(item.id)
                    ? effective.skill_ids.filter(id => id !== item.id) : [...effective.skill_ids, item.id] })}>
                  <span>{item.name}</span>{effective.skill_ids.includes(item.id) && <Check size={15} />}
                </button>
              ))}
            </div> : <p className="extension-picker-empty">暂无 Skill 资源</p>}
            {!!unavailableSkills.length && <p className="extension-picker-unavailable">{unavailableSkills.length} 个已选 Skill 不可用
              <button type="button" className="text-button" disabled={saving} onClick={() => void change({ ...effective,
                skill_ids: effective.skill_ids.filter(id => !unavailableSkills.includes(id)) })}>移除</button></p>}
          </details>
          <details className="composer-tool-group">
            <summary><Wrench size={16} />MCP <small>{effective.mcp_server_ids.length || ""}</small><ChevronRight size={14} /></summary>
            {enabledServers.length ? <div className="extension-picker-list">
              {enabledServers.map(item => <button type="button" key={item.id} aria-pressed={effective.mcp_server_ids.includes(item.id)}
                disabled={saving || (!supportsTools && !effective.mcp_server_ids.includes(item.id))}
                onClick={() => void change({ ...effective, mcp_server_ids: effective.mcp_server_ids.includes(item.id)
                  ? effective.mcp_server_ids.filter(id => id !== item.id) : [...effective.mcp_server_ids, item.id] })}>
                <span>{item.name}</span>{effective.mcp_server_ids.includes(item.id) && <Check size={15} />}
              </button>)}
            </div> : <p className="extension-picker-empty">暂无已授权的 MCP</p>}
          </details>
          {!!unavailable && <p className="extension-picker-unavailable">{unavailable} 个已选扩展不可用 <button type="button" className="text-button" disabled={saving} onClick={() => void change({
            ...effective,
            mcp_server_ids: effective.mcp_server_ids.filter(id => servers.some(item => item.id === id && item.enabled && item.allowed_tools.length)),
          })}>移除</button></p>}
        </>}
        <div className="extension-picker-footer">
          <Link href="/extensions"><Puzzle size={14} /><span>管理扩展</span><ChevronRight size={14} /></Link>
        </div>
      </div>
    </Dialog>}
  </>;
}
