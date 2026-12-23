/** 系统管理页面的筛选状态钩子。
 *
 * 筛选值与 URL 双向同步：URL 变化（刷新/前进后退）时同步进本地状态；
 * 本地编辑只在提交时写回 URL，避免每次按键都触发路由跳转。
 */

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams, usePathname } from "next/navigation";
import {
  buildSystemFilterQuery,
  readSystemFilters,
  type SystemFilterKey,
  type SystemFilterValues,
} from "./system-filters";

/**
 * 筛选值与 URL 的同步钩子。
 *
 * Args:
 *   searchParams: 当前 URL 的搜索参数。
 *
 * Returns:
 *   本地筛选状态、逐项设置、提交与重置动作，以及是否有未写回的改动。
 */
export function useUrlSystemFilters(searchParams: URLSearchParams) {
  const router = useRouter();
  const pathname = usePathname();
  const [values, setValues] = useState<SystemFilterValues>(() =>
    readSystemFilters(searchParams),
  );
  const synced = useRef(readSystemFilters(searchParams));

  // 前进、后退或刷新导致 URL 变化时，把外部值同步进本地状态。
  useEffect(() => {
    const next = readSystemFilters(searchParams);
    if (JSON.stringify(next) === JSON.stringify(synced.current)) return;
    setValues(next);
    synced.current = next;
  }, [searchParams]);

  const setFilter = useCallback((key: SystemFilterKey, value: string) => {
    setValues((prev) => ({ ...prev, [key]: value }));
  }, []);

  const commit = useCallback(
    (next: SystemFilterValues) => {
      // 必须带上 pathname：查询串清空时 router.replace 只传空串无法移除现有筛选。
      router.replace(pathname + buildSystemFilterQuery(searchParams, next), { scroll: false });
      synced.current = next;
    },
    [router, searchParams, pathname],
  );

  const submit = useCallback(() => {
    commit({ ...values });
  }, [values, commit]);

  const reset = useCallback(() => {
    commit({ actor_id: "", action: "", target_type: "", result: "", from_date: "", to_date: "" });
  }, [commit]);

  return { values, setFilter, submit, reset, dirty: JSON.stringify(values) !== JSON.stringify(synced.current) };
}
