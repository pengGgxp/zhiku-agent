export type Line = {
  segment: string; text: string; role: string; voice_id: string; model_id: string | null;
  rate: number; pitch: number;
};
export function splitScript(text: string, dialogue: boolean): Line[] {
  const rows = text.split(/\r?\n/).map(row => row.trim()).filter(Boolean);
  return rows.map(row => {
    const match = dialogue && /^([^：:]{1,32})[：:]\s*(.+)$/.exec(row);
    return { segment: crypto.randomUUID(), role: match ? match[1].trim() : "", text: match ? match[2] : row,
      voice_id: "", model_id: null, rate: 1, pitch: 1 };
  });
}
