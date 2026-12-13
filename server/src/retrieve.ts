import type { DB } from "./db.js";
import { dot, fromBlob, type Embedder } from "./embed.js";

export interface Hit {
  chunkId: number;
  documentId: string;
  docName: string;
  version: number;
  page: number | null;
  text: string;
  sim: number;
  score: number;
}

const TOP_K = 8;
const MIN_SIM = Number(process.env.MIN_SIMILARITY ?? 0.25);

// Function words match almost every document; counting them as keyword hits would defeat the refusal gate.
const STOP = new Set(
  "a an and are as at be been but by can did do does for from had has have how i if in into is it its me my of on or our so than that the their them then there these they this to was we were what when where which who whom why will with would you your about any all not no".split(" "),
);

export function ftsQuery(q: string): string | null {
  const toks = (q.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((t) => !STOP.has(t)).slice(0, 24);
  return toks.length ? toks.map((t) => `"${t}"`).join(" OR ") : null;
}

/**
 * Hybrid retrieval: embedding similarity + BM25 keyword rank, fused with reciprocal rank fusion.
 * Hard scoping: only this user's chunks, only from the ACTIVE version of each document.
 * Returns [] when nothing is plausibly relevant, so the caller can refuse without asking the LLM.
 */
export async function retrieve(db: DB, embed: Embedder, userId: string, query: string): Promise<Hit[]> {
  const rows = db
    .prepare(
      `SELECT c.id, c.document_id, c.page, c.text, c.embedding, d.name, d.version
       FROM chunks c JOIN documents d ON d.id = c.document_id
       WHERE c.user_id = ? AND d.user_id = ? AND d.active = 1 AND d.status = 'ready'`,
    )
    .all(userId, userId) as any[];
  if (rows.length === 0) return [];

  const [qv] = await embed([query]);
  const sims = new Map<number, number>();
  for (const r of rows) sims.set(r.id, dot(qv, fromBlob(r.embedding)));
  const byVec = [...rows].sort((a, b) => sims.get(b.id)! - sims.get(a.id)!).slice(0, 20);

  const q = ftsQuery(query);
  let byKw: number[] = [];
  if (q) {
    byKw = (
      db
        .prepare(
          `SELECT f.rowid AS id FROM chunks_fts f
           JOIN chunks c ON c.id = f.rowid JOIN documents d ON d.id = c.document_id
           WHERE chunks_fts MATCH ? AND c.user_id = ? AND d.user_id = ? AND d.active = 1 AND d.status = 'ready'
           ORDER BY bm25(chunks_fts) LIMIT 20`,
        )
        .all(q, userId, userId) as { id: number }[]
    ).map((r) => r.id);
  }

  const score = new Map<number, number>();
  byVec.forEach((r, i) => score.set(r.id, (score.get(r.id) ?? 0) + 1 / (60 + i)));
  byKw.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 1 / (60 + i)));

  const byId = new Map(rows.map((r) => [r.id, r]));
  const hits: Hit[] = [...score.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_K)
    .map(([id, s]) => {
      const r = byId.get(id)!;
      return { chunkId: id, documentId: r.document_id, docName: r.name, version: r.version, page: r.page, text: r.text, sim: sims.get(id)!, score: s };
    });

  const best = Math.max(...hits.map((h) => h.sim));
  if (best < MIN_SIM && byKw.length === 0) return [];
  return hits;
}
