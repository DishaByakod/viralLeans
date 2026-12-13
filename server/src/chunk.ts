import type { Block } from "./parse.js";

export interface Chunk {
  page: number | null;
  text: string;
}

const TARGET = 900; // characters (~200 tokens): small enough for precise citations
const MAX = 1500;

/**
 * Turns parsed blocks into retrieval chunks.
 * - Paragraphs are packed together up to TARGET chars, never across pages (so a citation page is exact).
 * - A table is never mixed with prose; when it is too long it is split by rows and the header row
 *   is repeated in every piece, so a row is never separated from its column names.
 */
export function chunkBlocks(blocks: Block[]): Chunk[] {
  const out: Chunk[] = [];
  let buf: string[] = [];
  let bufPage: number | null = null;
  let bufLen = 0;
  const flush = () => {
    if (buf.length) out.push({ page: bufPage, text: buf.join("\n\n") });
    buf = [];
    bufLen = 0;
  };
  for (const b of blocks) {
    if (b.kind === "table") {
      flush();
      for (const t of splitTable(b.rows)) out.push({ page: b.page, text: t });
      continue;
    }
    if (bufPage !== null && b.page !== bufPage) flush();
    for (const piece of splitLong(b.text)) {
      if (bufLen + piece.length > TARGET && bufLen > 0) flush();
      bufPage = b.page;
      buf.push(piece);
      bufLen += piece.length + 2;
    }
  }
  flush();
  return out.filter((c) => c.text.trim().length > 0);
}

function splitLong(text: string): string[] {
  if (text.length <= MAX) return [text];
  const sentences = text.split(/(?<=[.!?])\s+/);
  const parts: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if (s.length > MAX) {
      if (cur) parts.push(cur);
      cur = "";
      for (let i = 0; i < s.length; i += MAX) parts.push(s.slice(i, i + MAX));
      continue;
    }
    if (cur.length + s.length > TARGET && cur) {
      parts.push(cur);
      cur = s;
    } else cur = cur ? cur + " " + s : s;
  }
  if (cur) parts.push(cur);
  return parts;
}

export function renderRow(cells: string[]): string {
  return "| " + cells.map((c) => c.replace(/\|/g, "/")).join(" | ") + " |";
}

function splitTable(rows: string[][]): string[] {
  const lines = rows.map(renderRow);
  const header = lines[0];
  const sep = "| " + rows[0].map(() => "---").join(" | ") + " |";
  const head = `${header}\n${sep}`;
  const pieces: string[] = [];
  let cur: string[] = [];
  let len = head.length;
  for (const line of lines.slice(1)) {
    if (len + line.length > MAX && cur.length) {
      pieces.push(`${head}\n${cur.join("\n")}`);
      cur = [];
      len = head.length;
    }
    cur.push(line);
    len += line.length + 1;
  }
  if (cur.length || pieces.length === 0) pieces.push(cur.length ? `${head}\n${cur.join("\n")}` : head);
  return pieces;
}
