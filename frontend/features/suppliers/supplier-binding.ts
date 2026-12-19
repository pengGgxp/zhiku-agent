export const SUPPLIER_PAGE = "/admin/model-connections";
export type BindingMode = "manual" | "discover";

export function catalogBindingHref(connectionId: string, mode: BindingMode, upstream: string) {
  const alias = upstream.trim();
  const target = new URLSearchParams({ binding: mode, upstream_model: alias });
  const query = new URLSearchParams({
    catalog: "1",
    catalog_query: alias,
    return_to: `${SUPPLIER_PAGE}/${encodeURIComponent(connectionId)}/models?${target}`,
  });
  return `/admin/unified-models?${query}`;
}

/** 上游按连接内逐字去重；大小写可能表示不同的上游 ID。 */
export function duplicateUpstream(upstream: string, aliases: ReadonlySet<string>) {
  const alias = upstream.trim();
  return alias !== "" && aliases.has(alias);
}
