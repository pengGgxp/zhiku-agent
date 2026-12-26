"use client";

import { useState } from "react";
import { FilterMenu } from "../../components/ui/filter-menu";
import { policyLabels, type Policy } from "../models/model-types";
import { validCredits } from "../../lib/credit-format";

type Rate = Pick<Policy, "capability" | "unit" | "unit_size" | "credits_per_unit" | "enabled">;

export function RateTrial({ rates }: { rates: Rate[] }) {
  const [selected, select] = useState("");
  const [quantity, setQuantity] = useState("10");
  const rate = rates.find(item => item.capability === selected) ?? rates[0];
  if (!rate) return null;
  const unit = ({tokens:"Token", pages:"页", calls:"次", minutes:"分钟"} as Record<string,string>)[rate.unit] ?? rate.unit;
  const valid = validCredits(rate.credits_per_unit) && Number.isInteger(rate.unit_size) && rate.unit_size > 0;
  const count = Number(quantity);
  const estimate = valid && Number.isSafeInteger(count) && count > 0
    ? (Number(rate.credits_per_unit) * count / rate.unit_size).toLocaleString("zh-CN",{maximumFractionDigits:8}) : null;
  return <div className="desk-trial">
    <strong>基准价试算</strong>
    {rates.length > 1 && <FilterMenu label="试算能力" value={rate.capability} onChange={select}
      options={rates.map(item => ({value:item.capability,label:policyLabels[item.capability] ?? item.capability}))} />}
    <label>用量<input type="number" step="any" form="rate-trial-only" aria-label={`试算用量（${unit}）`} value={quantity}
      onChange={event => setQuantity(event.target.value)} />{unit}</label>
    <output>{!valid ? "价格待配置" : estimate === null ? "请输入正整数" : `约 ${estimate} 积分`}{!rate.enabled && " · 未启用"}</output>
  </div>;
}
