export function extension(filename: string) {
  return filename.split(".").pop()?.toUpperCase() ?? "FILE";
}

/**
 * 把时间格式化为元数据带里的短日期。
 *
 * 当年内的日期省略年份，避免「最近检索 2026-12-01」占用过宽；
 * 跨年时保留年份，防止读者误判时间。
 *
 * Args:
 *   value: ISO 时间字符串。
 *
 * Returns:
 *   形如「12-01」或「2025-12-01」的短日期。
 */
export function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return date.getFullYear() === new Date().getFullYear()
    ? `${month}-${day}`
    : `${date.getFullYear()}-${month}-${day}`;
}
