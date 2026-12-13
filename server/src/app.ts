import express, { type NextFunction, type Request, type Response } from "express";
import cookieParser from "cookie-parser";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { COOKIE, createSession, destroySession, hashPassword, newId, requireAuth, verifyPassword } from "./auth.js";
import { deleteDocument, deleteUser, type DB } from "./db.js";
import type { Embedder } from "./embed.js";
import { enqueue, ingest } from "./ingest.js";
import { NOT_FOUND, SYSTEM, type Llm, type Turn } from "./llm.js";
import { retrieve, type Hit } from "./retrieve.js";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_DOCS_PER_USER = 200;
export const REFUSAL = "I couldn't find this in your documents, so I can't answer it.";

export interface Deps { db: DB; embed: Embedder; llm: Llm }

const creds = z.object({ email: z.string().trim().toLowerCase().email().max(200), password: z.string().min(8).max(200) });

export function createApp({ db, embed, llm }: Deps) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  const limiter = (windowMs: number, max: number) =>
    rateLimit({ windowMs, max, standardHeaders: true, legacyHeaders: false, message: { error: "Too many requests. Try again shortly." } });
  const auth = requireAuth(db);
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });

  const setCookie = (res: Response, token: string, maxAge: number) =>
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: "lax", secure: process.env.COOKIE_SECURE === "true", maxAge, path: "/" });

  // ---------- auth ----------
  app.post("/api/auth/signup", limiter(15 * 60_000, 30), async (req, res) => {
    const p = creds.safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: "Enter a valid email and a password of at least 8 characters." });
    if (db.prepare("SELECT 1 FROM users WHERE email=?").get(p.data.email)) return res.status(409).json({ error: "That email is already registered." });
    const id = newId();
    db.prepare("INSERT INTO users(id,email,password_hash,created_at) VALUES (?,?,?,?)").run(id, p.data.email, await hashPassword(p.data.password), Date.now());
    const s = createSession(db, id);
    setCookie(res, s.token, s.maxAge);
    res.status(201).json({ id, email: p.data.email });
  });

  app.post("/api/auth/login", limiter(15 * 60_000, 30), async (req, res) => {
    const p = creds.safeParse(req.body);
    const bad = () => res.status(401).json({ error: "Wrong email or password." });
    if (!p.success) return bad();
    const u = db.prepare("SELECT id, password_hash FROM users WHERE email=?").get(p.data.email) as { id: string; password_hash: string } | undefined;
    // Always run a hash comparison so response time doesn't reveal whether the email exists.
    const ok = await verifyPassword(p.data.password, u?.password_hash ?? "00:00");
    if (!u || !ok) return bad();
    const s = createSession(db, u.id);
    setCookie(res, s.token, s.maxAge);
    res.json({ id: u.id, email: p.data.email });
  });

  app.post("/api/auth/logout", (req, res) => {
    if (typeof req.cookies?.[COOKIE] === "string") destroySession(db, req.cookies[COOKIE]);
    res.clearCookie(COOKIE, { path: "/" });
    res.json({ ok: true });
  });

  app.get("/api/me", auth, (req, res) => {
    const u = db.prepare("SELECT id,email FROM users WHERE id=?").get(req.userId!);
    res.json(u);
  });

  app.delete("/api/account", auth, (req, res) => {
    deleteUser(db, req.userId!);
    res.clearCookie(COOKIE, { path: "/" });
    res.json({ ok: true });
  });

  // ---------- documents ----------
  const docRow = (d: any) => ({
    id: d.id, name: d.name, version: d.version, status: d.status, active: !!d.active, error: d.error ?? null,
    pages: d.pages ?? null, warnings: d.warnings ? JSON.parse(d.warnings) : [], createdAt: d.created_at,
  });

  app.get("/api/documents", auth, (req, res) => {
    const rows = db.prepare("SELECT * FROM documents WHERE user_id=? ORDER BY name, version DESC").all(req.userId!);
    res.json(rows.map(docRow));
  });

  app.post("/api/documents", auth, limiter(60_000, 30), upload.single("file"), (req, res) => {
    const f = req.file;
    if (!f || f.size === 0) return res.status(400).json({ error: "Choose a non-empty file to upload." });
    const raw = Buffer.from(f.originalname, "latin1").toString("utf8");
    const name = raw.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 200) || "document";
    const count = (db.prepare("SELECT COUNT(*) n FROM documents WHERE user_id=?").get(req.userId!) as { n: number }).n;
    if (count >= MAX_DOCS_PER_USER) return res.status(400).json({ error: "Document limit reached. Delete some documents first." });

    const prev = db.prepare("SELECT MAX(version) v FROM documents WHERE user_id=? AND name=?").get(req.userId!, name) as { v: number | null };
    const id = newId();
    const version = (prev.v ?? 0) + 1;
    db.prepare("INSERT INTO documents(id,user_id,name,version,status,active,created_at) VALUES (?,?,?,?, 'processing',0,?)").run(id, req.userId!, name, version, Date.now());
    const userId = req.userId!;
    enqueue(() => ingest(db, embed, id, userId, name, f.buffer));
    res.status(202).json(docRow(db.prepare("SELECT * FROM documents WHERE id=?").get(id)));
  });

  app.delete("/api/documents/:id", auth, (req, res) => {
    const ok = deleteDocument(db, req.userId!, String(req.params.id));
    res.status(ok ? 200 : 404).json(ok ? { ok: true } : { error: "Not found" });
  });

  // ---------- chat ----------
  app.get("/api/conversations", auth, (req, res) => {
    res.json(db.prepare("SELECT id,title,created_at AS createdAt FROM conversations WHERE user_id=? ORDER BY created_at DESC").all(req.userId!));
  });

  app.get("/api/conversations/:id", auth, (req, res) => {
    const c = db.prepare("SELECT id,title FROM conversations WHERE id=? AND user_id=?").get(String(req.params.id), req.userId!);
    if (!c) return res.status(404).json({ error: "Not found" });
    const msgs = db.prepare("SELECT role,content,sources,turn_id AS turnId FROM messages WHERE conversation_id=? ORDER BY id").all(String(req.params.id)) as any[];
    res.json({ ...c, messages: msgs.map((m) => ({ ...m, sources: m.sources ? JSON.parse(m.sources) : [] })) });
  });

  app.delete("/api/conversations/:id", auth, (req, res) => {
    const id = String(req.params.id);
    const turns = db.prepare("SELECT DISTINCT turn_id FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE id=? AND user_id=?)").all(id, req.userId!) as { turn_id: string }[];
    for (const t of turns) db.prepare("DELETE FROM turn_sources WHERE turn_id=?").run(t.turn_id);
    const r = db.prepare("DELETE FROM conversations WHERE id=? AND user_id=?").run(id, req.userId!);
    res.status(r.changes ? 200 : 404).json(r.changes ? { ok: true } : { error: "Not found" });
  });

  const chatBody = z.object({ question: z.string().trim().min(1).max(2000), conversationId: z.string().uuid().optional() });

  app.post("/api/chat", auth, limiter(60_000, 20), async (req, res) => {
    const p = chatBody.safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: "Enter a question (up to 2000 characters)." });
    const userId = req.userId!;
    let convId = p.data.conversationId;
    if (convId) {
      if (!db.prepare("SELECT 1 FROM conversations WHERE id=? AND user_id=?").get(convId, userId)) return res.status(404).json({ error: "Conversation not found" });
    }
    const history: Turn[] = convId
      ? (db.prepare("SELECT role,content FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 6").all(convId) as unknown as Turn[])
          .reverse()
          .map((t) => ({ ...t, content: stripCitations(t.content) }))
      : [];

    // Short follow-ups ("and in 2023?") carry no search signal on their own; borrow the previous question.
    const prevQ = [...history].reverse().find((m) => m.role === "user")?.content;
    const query = p.data.question.split(/\s+/).length < 6 && prevQ ? `${prevQ} ${p.data.question}` : p.data.question;

    let answer = REFUSAL;
    let cited: { n: number; hit: Hit }[] = [];
    try {
      const hits = await retrieve(db, embed, userId, query);
      if (hits.length) {
        const raw = await llm(SYSTEM, history, p.data.question, hits);
        const checked = verifyCitations(raw, hits);
        if (checked) ({ answer, cited } = checked);
      }
    } catch (e: any) {
      console.error("chat failed", e?.message ?? e);
      return res.status(502).json({ error: e?.message?.includes("ANTHROPIC_API_KEY") ? e.message : "The answer service failed. Please try again." });
    }

    const turnId = newId();
    if (!convId) {
      convId = newId();
      db.prepare("INSERT INTO conversations(id,user_id,title,created_at) VALUES (?,?,?,?)").run(convId, userId, p.data.question.slice(0, 80), Date.now());
    }
    const sources = cited.map(({ n, hit }) => ({ n, documentId: hit.documentId, document: hit.docName, version: hit.version, page: hit.page, excerpt: hit.text }));
    const now = Date.now();
    db.prepare("INSERT INTO messages(conversation_id,turn_id,role,content,created_at) VALUES (?,?,?,?,?)").run(convId, turnId, "user", p.data.question, now);
    db.prepare("INSERT INTO messages(conversation_id,turn_id,role,content,sources,created_at) VALUES (?,?,?,?,?,?)").run(convId, turnId, "assistant", answer, JSON.stringify(sources), now);
    for (const d of new Set(sources.map((s) => s.documentId))) db.prepare("INSERT INTO turn_sources(turn_id,document_id) VALUES (?,?)").run(turnId, d);
    res.json({ conversationId: convId, answer, sources, answered: sources.length > 0 });
  });

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err?.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: `File too large (max ${MAX_UPLOAD_BYTES / 1024 / 1024} MB).` });
    if (err instanceof multer.MulterError) return res.status(400).json({ error: "Upload failed." });
    if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Bad request." });
    console.error(err);
    res.status(500).json({ error: "Server error" });
  });
  return app;
}

/** Source numbers are renumbered every question, so old [n] markers in history would collide with the new ones. */
export function stripCitations(text: string): string {
  return text.replace(/\s?\[\d+\]/g, "");
}

/**
 * Trust nothing the model says about its own grounding. An answer is only shown if it
 * cites at least one real source; invalid [n] markers are removed. Otherwise we refuse.
 */
export function verifyCitations(raw: string, hits: Hit[]): { answer: string; cited: { n: number; hit: Hit }[] } | null {
  const text = raw.trim();
  if (!text || text === NOT_FOUND || text.startsWith(NOT_FOUND)) return null;
  const used = new Set<number>();
  const cleaned = text.replace(/\[(\d+)\]/g, (m, d) => {
    const n = Number(d);
    if (n >= 1 && n <= hits.length) {
      used.add(n);
      return m;
    }
    return "";
  });
  if (used.size === 0) return null;
  return { answer: cleaned.replace(/[ \t]{2,}/g, " ").trim(), cited: [...used].sort((a, b) => a - b).map((n) => ({ n, hit: hits[n - 1] })) };
}
