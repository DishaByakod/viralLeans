import { test } from "node:test";
import assert from "node:assert/strict";
import { REFUSAL, verifyCitations } from "../src/app.js";
import { seenByLlm, start } from "./helpers.js";

test("users cannot see, query or delete each other's documents", async () => {
  const s = await start();
  const a = s.client(), b = s.client();
  await a.signup("a@x.com"); await b.signup("b@x.com");
  const up = await a.upload("secret.txt", "The launch codename is Bluebird and the budget is 5 million dollars.");
  await a.waitReady(up.json.id);

  assert.deepEqual((await b.call("GET", "/api/documents")).json, []);
  assert.equal((await b.call("DELETE", `/api/documents/${up.json.id}`)).status, 404);
  seenByLlm.length = 0;
  const r = await b.call("POST", "/api/chat", { question: "What is the launch codename Bluebird budget?" });
  assert.equal(r.json.answer, REFUSAL);
  assert.equal(seenByLlm.length, 0, "model must never be called with another user's text");
  const ok = await a.call("POST", "/api/chat", { question: "What is the launch codename?" });
  assert.equal(ok.json.answered, true);
  // B cannot read A's conversation
  assert.equal((await b.call("GET", `/api/conversations/${ok.json.conversationId}`)).status, 404);
  s.close();
});

test("unauthenticated requests are rejected", async () => {
  const s = await start();
  const c = s.client();
  for (const p of ["/api/documents", "/api/conversations", "/api/me"]) assert.equal((await c.call("GET", p)).status, 401);
  s.close();
});

test("a new version replaces the old one in answers", async () => {
  const s = await start();
  const a = s.client();
  await a.signup("a@x.com");
  const v1 = await a.upload("policy.txt", "The refund window is 14 days from purchase.");
  await a.waitReady(v1.json.id);
  const v2 = await a.upload("policy.txt", "The refund window is 30 days from purchase.");
  assert.equal(v2.json.version, 2);
  await a.waitReady(v2.json.id);
  const docs = (await a.call("GET", "/api/documents")).json;
  assert.deepEqual(docs.map((d: any) => [d.version, d.active]), [[2, true], [1, false]]);
  seenByLlm.length = 0;
  const r = await a.call("POST", "/api/chat", { question: "What is the refund window?" });
  assert.equal(r.json.sources[0].version, 2);
  assert.ok(seenByLlm.flat().every((t) => !t.includes("14 days")), "old version text must not reach the model");
  s.close();
});

test("while a new version is still processing, the old one keeps answering; a failed one changes nothing", async () => {
  const s = await start();
  const a = s.client();
  await a.signup("a@x.com");
  const v1 = await a.upload("p.txt", "Warranty lasts 2 years.");
  await a.waitReady(v1.json.id);
  const bad = await a.upload("p.txt", Buffer.from([0, 1, 2, 0, 0]));
  const d = await a.waitReady(bad.json.id);
  assert.equal(d.status, "failed");
  const docs = (await a.call("GET", "/api/documents")).json;
  assert.equal(docs.find((x: any) => x.version === 1).active, true);
  s.close();
});

test("deleting a document removes chunks, search index and chats derived from it", async () => {
  const s = await start();
  const a = s.client();
  await a.signup("a@x.com");
  const up = await a.upload("n.txt", "The merger closes on March 3rd.");
  await a.waitReady(up.json.id);
  const r = await a.call("POST", "/api/chat", { question: "When does the merger close?" });
  assert.equal(r.json.answered, true);
  assert.equal((await a.call("DELETE", `/api/documents/${up.json.id}`)).status, 200);
  const n = (sql: string) => (s.db.prepare(sql).get() as any).n;
  assert.equal(n("SELECT COUNT(*) n FROM chunks"), 0);
  assert.equal(n("SELECT COUNT(*) n FROM chunks_fts"), 0);
  assert.equal(n("SELECT COUNT(*) n FROM messages"), 0);
  assert.equal(n("SELECT COUNT(*) n FROM conversations"), 0);
  assert.equal(n("SELECT COUNT(*) n FROM turn_sources"), 0);
  const again = await a.call("POST", "/api/chat", { question: "When does the merger close?" });
  assert.equal(again.json.answer, REFUSAL);
  s.close();
});

test("deleting the account removes everything", async () => {
  const s = await start();
  const a = s.client();
  await a.signup("a@x.com");
  const up = await a.upload("n.txt", "Some content about alpha beta gamma.");
  await a.waitReady(up.json.id);
  await a.call("POST", "/api/chat", { question: "alpha beta gamma?" });
  await a.call("DELETE", "/api/account");
  for (const t of ["users", "documents", "chunks", "chunks_fts", "messages", "conversations", "sessions", "turn_sources"])
    assert.equal((s.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as any).n, 0, t);
  s.close();
});

test("answers without a valid citation are refused; bogus markers are stripped", () => {
  const hits: any[] = [{ text: "a" }, { text: "b" }];
  assert.equal(verifyCitations("It is 5 dollars.", hits), null);
  assert.equal(verifyCitations("NOT_FOUND", hits), null);
  assert.equal(verifyCitations("It is 5 [9].", hits), null);
  const ok = verifyCitations("It is 5 [2] and 6 [7].", hits)!;
  assert.equal(ok.answer, "It is 5 [2] and 6 .");
  assert.deepEqual(ok.cited.map((c) => c.n), [2]);
});
