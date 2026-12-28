export type Passage = { text: string; char_start: number; char_end: number; page_number?: number | null; source_locations?: { block_type: string }[] };

/** 服务端按 Unicode 码点计数。仅当范围匹配或片段唯一时返回 UTF-16 偏移。 */
export function passageOffset(text: string, match?: Passage) {
  if (!match?.text) return;
  const first = text.indexOf(match.text);
  if (first < 0) return;
  if (first === text.lastIndexOf(match.text)) return first;
  if (match.char_start < 0 || match.char_end <= match.char_start) return;
  let position = 0;
  let offset = 0;
  for (const point of text) {
    if (position === match.char_start) break;
    position++;
    offset += point.length;
  }
  if (text.startsWith(match.text, offset) && Array.from(match.text).length === match.char_end - match.char_start)
    return offset;
}
