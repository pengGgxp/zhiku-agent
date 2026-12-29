"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Wallet, X } from "lucide-react";
import * as Tabs from "../../components/ui/tabs";
import { Dialog } from "../../components/ui/dialog";
import { request } from "../../lib/http/api";
import { formatCredits as count } from "../../lib/credit-format";
import type { CreditUsage } from "./billing-panel";
import { CloudComputerUsage } from "../cloud-computer/cloud-computer-usage";
import { audioLabels, audioMeters, audioUnit } from "../models/unified-types";

type Entry = CreditUsage["entries"][number];
type Ledger = {
  days: { date: string; spent: number }[];
  total: number;
  spent: number;
  items: Entry[];
};
const shortDate = (date: string) => date.slice(5).replace("-", "/");
const stamp = (date: string) => new Date(date).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
const change = (value: number) => `${value > 0 ? "+" : ""}${count(value)}`;
function quantity(key: string, units: number) {
  if (key === "cloud_computer") return `${count(units)} 秒`;
  if (!Object.hasOwn(audioMeters, key)) return count(units);
  const suffix: Record<string, string> = { ms: "秒", characters: "字符", tokens: "Token", songs: "首", voices: "个", requests: "次" };
  const unit = audioUnit(key);
  return `${count(unit === "ms" ? units / 1000 : units)} ${suffix[unit]}`;
}

export function BillingHistory({ usage, labels, kindLabel, day, setDay, current, children }: {
  usage: CreditUsage; labels: Record<string, string>; kindLabel: (kind: string) => string;
  day: string; setDay: (date: string) => void; current: boolean; children: ReactNode;
}) {
  const [tab, setTab] = useState("ledger");
  const [capability, setCapability] = useState("");
  const [direction, setDirection] = useState("all");
  const [page, setPage] = useState(1);
  const [detail, setDetail] = useState<Entry | null>(null);
  const [ledger, setLedger] = useState<Ledger>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState("");
  const query = new URLSearchParams({ page: String(page), direction, ...(day && { day }),
    ...(capability && { capability }) }).toString();
  useEffect(() => {
    let active = true;
    setFailed(false);
    request<Ledger>(`/usage/ledger?${query}`).then(data => {
      if (active) { setLedger(data); setLoaded(query); }
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [usage, query, retry]);

  const days = ledger?.days ?? [];
  const peak = Math.max(0.0001, ...days.map(d => d.spent));
  const selectDay = (date: string) => {
    setDay(date);
    setDirection(date ? "debit" : "all");
    setPage(1);
    setCapability("");
  };
  const title = (entry: Entry) => labels[String(entry.metadata.capability)] ?? kindLabel(entry.kind);
  const ready = ledger && loaded === query;
  const units = Object.entries(usage.usage?.units ?? {});
  const usageName = (key: string) => {
    const [name, ...parts] = key.split(":");
    const meter = parts.join(":");
    return audioLabels[name] && audioMeters[meter] ? `${audioLabels[name]} · ${audioMeters[meter]}` : labels[key] ?? "其他能力";
  };
  const loading = <div className="settings-skeleton" role="status" aria-label="加载中"><span /><span /></div>;
  return <>
    {failed && <p role="alert">流水加载失败 <button className="text-button" onClick={() => setRetry(retry + 1)}>重试</button></p>}
    {days.length > 0 && <section className="credit-week" aria-label="近七天积分消耗">
      <div>近 7 天消耗<strong>{count(days.reduce((sum, d) => sum + d.spent, 0))} 积分</strong>
        <span>{shortDate(days[0].date)} 至 {shortDate(days[6].date)}</span></div>
      <div className="credit-bars">{days.map(({ date, spent }) =>
        <button key={date} aria-pressed={day === date} title={`${date} 消耗 ${count(spent)} 积分`}
          onClick={() => selectDay(date === day ? "" : date)}>
          <span>{count(spent)}</span>
          <i style={{ height: `${spent / peak * 72}px` }} />
          <span>{shortDate(date)}</span>
        </button>)}</div>
    </section>}
    <Tabs.Root value={tab} onValueChange={setTab}>
      <Tabs.List className="credit-tabs" aria-label="账单">
        <Tabs.Trigger value="ledger">积分流水</Tabs.Trigger>
        <Tabs.Trigger value="usage">使用量</Tabs.Trigger>
        <Tabs.Trigger value="orders">充值订单</Tabs.Trigger>
      </Tabs.List>
        <div className="credit-filters">
          {tab === "ledger" && <select aria-label="流水类型" value={direction} onChange={event => {
            setDirection(event.target.value); setPage(1); setCapability("");
          }}>
            <option value="all">全部类型</option><option value="credit">入账</option><option value="debit">扣减</option>
          </select>}
          {tab === "ledger" && capability && <button className="text-button" onClick={() => {
            setCapability(""); setPage(1);
          }}>{usageName(capability)}相关 <X size={14} /></button>}
          {day && <button className="text-button" onClick={() => selectDay("")} aria-label="清除日期">{shortDate(day)} <X size={14} /></button>}
          {tab === "ledger" && ready && <span>{ledger.total} 笔 · 消耗 {count(ledger.spent)} 积分</span>}
        </div>
      <Tabs.Content value="ledger">
        {!ready ? !failed && <div className="settings-skeleton" role="status" aria-label="加载流水"><span /><span /></div>
          : !ledger.items.length ? <p className="billing-muted">暂无符合条件的流水</p> :
          <div className="credit-rows">
            <div><span>项目与时间</span><span>积分变动</span><span>余额</span></div>
            {ledger.items.map(entry => <button key={entry.id} onClick={() => setDetail(entry)}>
              <span><Wallet size={16} /><span>{title(entry)}<small>{stamp(entry.created_at)}</small></span></span>
              <strong>{change(entry.amount)}</strong><span>{count(entry.balance_after)}</span><ChevronRight size={14} />
            </button>)}
          </div>}
        {ready && ledger.total > 20 && <div className="billing-pagination">
          {page} / {Math.ceil(ledger.total / 20)}
          <div><button className="icon-button" aria-label="上一页流水" disabled={page === 1} onClick={() => setPage(page - 1)}><ChevronLeft /></button>
          <button className="icon-button" aria-label="下一页流水" disabled={page * 20 >= ledger.total} onClick={() => setPage(page + 1)}><ChevronRight /></button></div>
        </div>}
      </Tabs.Content>
      <Tabs.Content value="usage">
        {!current ? loading : units.length ? <div className="credit-rows">
          <div><span>类型与用量</span><span>积分</span><span>笔数</span></div>
          {units.map(([key, value]) => <button key={key} onClick={() => {
            setCapability(key); setDirection("debit"); setPage(1); setTab("ledger");
          }}>
            <span><span>{usageName(key)}<small>{day ? shortDate(day) : "累计"} · {quantity(key.slice(key.indexOf(":") + 1), value.units)}</small></span></span>
            <strong>{count(value.credits)}</strong><span>{value.events}</span><ChevronRight size={14} />
          </button>)}
        </div> : <p className="billing-muted">暂无使用量</p>}
        {!day && <CloudComputerUsage />}
      </Tabs.Content>
      <Tabs.Content value="orders">{current ? children : loading}</Tabs.Content>
    </Tabs.Root>
    {detail && <Dialog title={title(detail)} onClose={() => setDetail(null)}>
      <dl className="settings-details credit-detail">
        <div><dt>时间（北京时间）</dt><dd>{stamp(detail.created_at)}</dd></div>
        {typeof detail.metadata.units === "number" && <div><dt>使用量</dt><dd>{count(detail.metadata.units)}</dd></div>}
        {Object.entries(detail.metadata.meters ?? {}).map(([key, value]) => typeof value === "number" &&
          <div key={key}><dt>{audioMeters[key]}</dt><dd>{quantity(key, value)}</dd></div>)}
        {typeof detail.metadata.order_id === "string" && <div><dt>充值订单号</dt><dd>{detail.metadata.order_id.replaceAll("-", "")}</dd></div>}
        <div><dt>变动前余额</dt><dd>{count(detail.balance_after - detail.amount)}</dd></div>
        <div><dt>积分变动</dt><dd>{change(detail.amount)}</dd></div>
        <div><dt>变动后余额</dt><dd>{count(detail.balance_after)}</dd></div>
        <div><dt>流水编号</dt><dd>{detail.id}</dd></div>
      </dl>
    </Dialog>}
  </>;
}
