import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type DB = DatabaseSync;

export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    -- Deleted pages are overwritten with zeros instead of lingering in the file.
    PRAGMA secure_delete = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    -- One row per uploaded file version. Same (user, name) = versions of one document.
    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL,            -- processing | ready | failed
      active INTEGER NOT NULL DEFAULT 0, -- 1 = the version answers are allowed to come from
      error TEXT,
      pages INTEGER,
      warnings TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS documents_user ON documents(user_id, name);
    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      page INTEGER,
      idx INTEGER NOT NULL,
      text TEXT NOT NULL,
      embedding BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(document_id);
    CREATE INDEX IF NOT EXISTS chunks_user ON chunks(user_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text, tokenize = 'porter unicode61');

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      sources TEXT,                    -- JSON snapshot of cited excerpts (assistant only)
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_conv ON messages(conversation_id);
    -- Which documents a turn drew on, so deleting a document can delete what was derived from it.
    CREATE TABLE IF NOT EXISTS turn_sources (
      turn_id TEXT NOT NULL,
      document_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS turn_sources_doc ON turn_sources(document_id);
  `);
  // A restart kills the in-process ingestion queue; don't leave documents stuck.
  db.prepare("UPDATE documents SET status='failed', error='Processing was interrupted. Please upload again.' WHERE status='processing'").run();
  return db;
}

/** Delete a document and everything derived from it. Returns number of chat turns removed. */
export function deleteDocument(db: DB, userId: string, documentId: string): boolean {
  const doc = db.prepare("SELECT id, name, active FROM documents WHERE id=? AND user_id=?").get(documentId, userId) as
    | { id: string; name: string; active: number }
    | undefined;
  if (!doc) return false;
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE document_id=?)").run(documentId);
    db.prepare("DELETE FROM chunks WHERE document_id=?").run(documentId);
    const turns = db.prepare("SELECT DISTINCT turn_id FROM turn_sources WHERE document_id=?").all(documentId) as { turn_id: string }[];
    for (const t of turns) db.prepare("DELETE FROM messages WHERE turn_id=?").run(t.turn_id);
    db.prepare("DELETE FROM turn_sources WHERE document_id=?").run(documentId);
    db.prepare("DELETE FROM documents WHERE id=?").run(documentId);
    db.prepare("DELETE FROM conversations WHERE user_id=? AND id NOT IN (SELECT conversation_id FROM messages)").run(userId);
    // If the active version was deleted, the newest remaining ready version takes over.
    if (doc.active) {
      const prev = db
        .prepare("SELECT id FROM documents WHERE user_id=? AND name=? AND status='ready' ORDER BY version DESC LIMIT 1")
        .get(userId, doc.name) as { id: string } | undefined;
      if (prev) db.prepare("UPDATE documents SET active=1 WHERE id=?").run(prev.id);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return true;
}

export function deleteUser(db: DB, userId: string) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE user_id=?)").run(userId);
    db.prepare("DELETE FROM turn_sources WHERE document_id IN (SELECT id FROM documents WHERE user_id=?)").run(userId);
    db.prepare("DELETE FROM users WHERE id=?").run(userId); // cascades to everything else
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
