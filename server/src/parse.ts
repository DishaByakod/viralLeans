import mammoth from "mammoth";

export type Block =
  | { kind: "text"; page: number; text: string }
  | { kind: "table"; page: number; rows: string[][] };

export interface Parsed {
  blocks: Block[];
  pages: number;
  warnings: string[];
}

export class ParseError extends Error {}

export async function parseDocument(name: string, buf: Buffer): Promise<Parsed> {
  const lower = name.toLowerCase();
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") return parsePdf(buf);
  if (lower.endsWith(".pdf")) throw new ParseError("This file is named .pdf but is not a valid PDF.");
  if (lower.endsWith(".docx")) return parseDocx(buf);
  if (/\.(txt|md|markdown|csv)$/.test(lower)) return parseText(buf, lower.endsWith(".csv"));
  throw new ParseError("Unsupported file type. Upload a PDF, DOCX, TXT, MD or CSV file.");
}

function parseText(buf: Buffer, csv: boolean): Parsed {
  const text = buf.toString("utf8");
  if (text.includes("\u0000")) throw new ParseError("This looks like a binary file, not text.");
  if (csv) {
    const rows = text.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split(",").map((c) => c.trim()));
    if (rows.length) return { blocks: [{ kind: "table", page: 1, rows }], pages: 1, warnings: [] };
  }
  return { blocks: paragraphs(text, 1), pages: 1, warnings: [] };
}

async function parseDocx(buf: Buffer): Promise<Parsed> {
  try {
    const { value } = await mammoth.extractRawText({ buffer: buf });
    return { blocks: paragraphs(value, 1), pages: 1, warnings: ["DOCX tables are read as plain text; page numbers are not available."] };
  } catch {
    throw new ParseError("Could not read this DOCX file.");
  }
}

function paragraphs(text: string, page: number): Block[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((t) => ({ kind: "text" as const, page, text: t }));
}

interface Item { str: string; x: number; y: number; w: number; h: number }

async function parsePdf(buf: Buffer): Promise<Parsed> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  let doc;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, isEvalSupported: false, verbosity: 0 }).promise;
  } catch (e: any) {
    if (e?.name === "PasswordException") throw new ParseError("This PDF is password-protected.");
    throw new ParseError("Could not read this PDF (it may be corrupted).");
  }
  const blocks: Block[] = [];
  const warnings: string[] = [];
  const emptyPages: number[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const items: Item[] = [];
    for (const it of content.items as any[]) {
      if (!it.str || !it.str.trim()) continue;
      items.push({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width, h: it.height || Math.abs(it.transform[3]) || 10 });
    }
    if (items.length === 0) {
      emptyPages.push(p);
      continue;
    }
    blocks.push(...pageToBlocks(items, p));
  }
  if (blocks.length === 0)
    throw new ParseError("No text found in this PDF. It is probably a scan; scanned documents (OCR) are not supported yet.");
  if (emptyPages.length)
    warnings.push(`No text on page${emptyPages.length > 1 ? "s" : ""} ${summarize(emptyPages)} (scanned or image-only); that content is not searchable.`);
  return { blocks, pages: doc.numPages, warnings };
}

function summarize(n: number[]): string {
  return n.length > 8 ? `${n.slice(0, 8).join(", ")} and ${n.length - 8} more` : n.join(", ");
}

interface Line { y: number; h: number; cells: { x: number; end: number; text: string }[] }

/** Rebuild reading-order lines, split each into cells at wide gaps, then group runs of multi-cell lines into tables. */
export function pageToBlocks(items: Item[], page: number): Block[] {
  items.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: { y: number; h: number; items: Item[] }[] = [];
  for (const it of items) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) <= Math.max(2, it.h * 0.4)) {
      last.items.push(it);
      last.h = Math.max(last.h, it.h);
    } else lines.push({ y: it.y, h: it.h, items: [it] });
  }
  const built: Line[] = lines.map((l) => {
    l.items.sort((a, b) => a.x - b.x);
    const cells: Line["cells"] = [];
    for (const it of l.items) {
      const c = cells[cells.length - 1];
      const gap = c ? it.x - c.end : 0;
      // A gap wider than ~1.2 em separates columns; narrower gaps are just word spacing.
      if (c && gap < Math.max(l.h * 1.2, 8)) {
        c.text += (gap > l.h * 0.12 ? " " : "") + it.str;
        c.end = it.x + it.w;
      } else cells.push({ x: it.x, end: it.x + it.w, text: it.str });
    }
    cells.forEach((c) => (c.text = c.text.trim()));
    return { y: l.y, h: l.h, cells };
  });

  const out: Block[] = [];
  let para: string[] = [];
  let prevY: number | null = null;
  const flushPara = () => {
    if (para.length) out.push({ kind: "text", page, text: para.join(" ").replace(/\s+/g, " ").trim() });
    para = [];
  };
  for (let i = 0; i < built.length; ) {
    const ln = built[i];
    if (ln.cells.length >= 2) {
      // collect consecutive multi-cell lines (allow a single-cell wrap line inside if columns look aligned)
      let j = i;
      const rows: Line[] = [];
      while (j < built.length && built[j].cells.length >= 2 && (rows.length === 0 || rows[rows.length - 1].y - built[j].y < built[j].h * 4)) {
        rows.push(built[j]);
        j++;
      }
      if (rows.length >= 2 && alignedColumns(rows)) {
        flushPara();
        out.push({ kind: "table", page, rows: normalizeRows(rows) });
        prevY = rows[rows.length - 1].y;
        i = j;
        continue;
      }
    }
    const text = ln.cells.map((c) => c.text).join(" ");
    if (prevY !== null && prevY - ln.y > ln.h * 1.9) flushPara();
    para.push(text);
    prevY = ln.y;
    i++;
  }
  flushPara();
  return out.filter((b) => (b.kind === "text" ? b.text.length > 0 : b.rows.length > 0));
}

/** At least two column start positions must recur across rows, otherwise it's just prose with wide spacing. */
function alignedColumns(rows: Line[]): boolean {
  const starts = rows.flatMap((r) => r.cells.map((c) => Math.round(c.x / 6)));
  const counts = new Map<number, number>();
  for (const s of starts) counts.set(s, (counts.get(s) ?? 0) + 1);
  let aligned = 0;
  for (const [, n] of counts) if (n >= Math.min(2, rows.length)) aligned++;
  return aligned >= 2;
}

/** Map each row's cells onto shared column slots by x-position so empty cells stay in the right column. */
function normalizeRows(rows: Line[]): string[][] {
  const anchors: number[] = [];
  for (const r of rows)
    for (const c of r.cells) {
      const hit = anchors.findIndex((a) => Math.abs(a - c.x) < 12);
      if (hit === -1) anchors.push(c.x);
    }
  anchors.sort((a, b) => a - b);
  return rows.map((r) => {
    const cells = anchors.map(() => "");
    for (const c of r.cells) {
      let k = 0;
      let best = Infinity;
      anchors.forEach((a, idx) => {
        const d = Math.abs(a - c.x);
        if (d < best) { best = d; k = idx; }
      });
      cells[k] = cells[k] ? cells[k] + " " + c.text : c.text;
    }
    return cells;
  });
}
