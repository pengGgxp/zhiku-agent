/** 后台用量与消费页面的筛选状态钩子。
 *
 * 筛选值与 URL 双向同步：URL 变化（后退/前进/刷新）时同步进本地状态；
 * 本地编辑只在提交时写回 URL，避免每次按键都触发路由跳转。
 */

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { buildFilterQuery, readFilters, type FilterValues } from "./operations-filters";

/**
 * 筛选值与 URL 的同步钩子。
 *
 * Args:
 *   searchParams: 当前 URL 的搜索参数。
 *
 * Returns:
 *   本地筛选状态、逐项设置、提交与重置动作，以及是否有未写回的改动。
 */
export function useUrlFilters(searchParams: URLSearchParams) {
  const router = useRouter();
  const [values, setValues] = useState<FilterValues>(() => readFilters(searchParams));
  const synced = useRef(readFilters(searchParams));

  // 前进、后退或刷新导致 URL 变化时，把外部值同步进本地状态。
  useEffect(() => {
    const next = readFilters(searchParams);
    if (JSON.stringify(next) === JSON.stringify(synced.current)) return;
    setValues(next);
    synced.current = next;
  }, [searchParams]);

  const setFilter = useCallback((key: keyof FilterValues, value: string) => {
    setValues((prev) => ({ ...prev, [key]: value }));
  }, []);

  const commit = useCallback(
    (next: FilterValues) => {
      router.replace(buildFilterQuery(searchParams, next), { scroll: false });
      synced.current = next;
    },
    [router, searchParams],
  );

  const submit = useCallback(() => {
    commit({
      from_date: values.from_date,
      to_date: values.to_date,
      model_id: values.model_id,
      account_id: values.account_id,
    });
  }, [values, commit]);

  const reset = useCallback(() => {
    commit({ from_date: "", to_date: "", model_id: "", account_id: "" });
  }, [commit]);

  return { values, setFilter, submit, reset, dirty: JSON.stringify(values) !== JSON.stringify(synced.current) };
}
