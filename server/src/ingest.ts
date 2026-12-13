import type { DB } from "./db.js";
import { chunkBlocks } from "./chunk.js";
import { toBlob, type Embedder } from "./embed.js";
import { parseDocument, ParseError } from "./parse.js";

/** Serial queue so embedding a big file doesn't starve the server or exhaust memory. */
let tail: Promise<void> = Promise.resolve();
export function enqueue(job: () => Promise<void>) {
  tail = tail.then(job).catch((e) => console.error("ingest job crashed", e));
}

export async function ingest(db: DB, embed: Embedder, docId: string, userId: string, name: string, buf: Buffer) {
  try {
    const parsed = await parseDocument(name, buf);
    const chunks = chunkBlocks(parsed.blocks);
    if (chunks.length === 0) throw new ParseError("No readable text found in this file.");
    const vectors = await embed(chunks.map((c) => c.text));

    db.exec("BEGIN");
    try {
      const ins = db.prepare("INSERT INTO chunks(document_id,user_id,page,idx,text,embedding) VALUES (?,?,?,?,?,?)");
      const fts = db.prepare("INSERT INTO chunks_fts(rowid,text) VALUES (?,?)");
      chunks.forEach((c, i) => {
        const r = ins.run(docId, userId, c.page, i, c.text, toBlob(vectors[i]));
        fts.run(r.lastInsertRowid, c.text);
      });
      const doc = db.prepare("SELECT name FROM documents WHERE id=? AND user_id=?").get(docId, userId) as { name: string } | undefined;
      if (!doc) throw new Error("deleted while processing"); // user deleted it mid-ingest
      // Atomic cut-over: the new version becomes the only active one in the same transaction it becomes ready.
      db.prepare("UPDATE documents SET active=0 WHERE user_id=? AND name=?").run(userId, doc.name);
      db.prepare("UPDATE documents SET status='ready', active=1, pages=?, warnings=? WHERE id=?").run(
        parsed.pages,
        parsed.warnings.length ? JSON.stringify(parsed.warnings) : null,
        docId,
      );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  } catch (e: any) {
    const msg = e instanceof ParseError ? e.message : "Something went wrong while processing this file.";
    if (!(e instanceof ParseError)) console.error("ingest failed", e);
    db.prepare("UPDATE documents SET status='failed', error=? WHERE id=? AND user_id=?").run(msg, docId, userId);
  }
}
