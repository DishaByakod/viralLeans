# Chat with your documents

Sign up, upload documents (PDF, DOCX, TXT, MD, CSV), ask questions in plain language, get answers with citations (document, version, page, and the exact excerpt). If your documents don't contain the answer, it says so instead of guessing.

## Run it

Requires Node 22+ (built on 26) and an Anthropic API key.

```bash
cp .env.example .env        # then put your ANTHROPIC_API_KEY in .env
npm install
npm start                   # builds the web app, starts API on :4000 and web on :3000
```

Open http://localhost:3000. `npm run dev` for hot reload, `npm test` for the server tests (no key or network needed).
The first upload downloads a ~90 MB embedding model once (cached in `~/.cache/chat-with-docs-models`; override with `MODEL_CACHE`).

## How it works

```
upload → parse (PDF text with positions → tables detected) → chunk → embed locally → SQLite
question → embed → hybrid search (vectors + BM25) over YOUR ACTIVE docs only → Claude with numbered sources
        → verify citations → answer + cited excerpts (or a refusal)
```

- **Storage:** one SQLite file (`node:sqlite`, nothing to install). Chunks, embeddings (BLOB) and an FTS5 keyword index. Vector search is exact brute-force cosine over the *user's* chunks, which is fast for personal-scale libraries and makes per-user isolation trivially correct (there is no shared index to leak across).
- **Embeddings:** local `all-MiniLM-L6-v2`. Your document text is never sent to an embedding vendor; only the few retrieved excerpts go to Claude to answer.
- **Retrieval:** embedding rank + BM25 rank merged with reciprocal rank fusion; keyword matching rescues exact terms (clause numbers, names, SKUs) that embeddings blur.
- **Tables:** PDFs are read with text positions. Rows are rebuilt by y-position, split into cells at wide gaps, and runs of aligned multi-cell lines become tables, stored as `| a | b |` rows. A table is never merged with prose, and when split, every piece repeats the header row so a number never loses its column name.
- **Trust:**
  1. Below a similarity floor with no keyword hit, the model isn't even called: refusal.
  2. The prompt allows only the provided sources and demands `[n]` citations or `NOT_FOUND`.
  3. The server verifies the answer: invalid `[n]` removed; an answer with no valid citation is replaced by the refusal. Only cited excerpts are shown.
- **Privacy:** every query is filtered by `user_id` (tested: a second user gets refusals, 404s, and the model is never called with another user's text). Passwords are scrypt-hashed; sessions are random tokens stored hashed, in httpOnly SameSite=Lax cookies; the browser talks to one origin (Next proxies `/api`).
- **Versions:** uploading a file with the same name creates version N+1. It becomes the only active version atomically when processing finishes; until then, and if processing fails, the old one keeps answering. Old versions are never retrieved; they remain visible and deletable. Past answers show which version they cited.
- **Untrusted documents:** text is wrapped in `<source>` tags and declared to be data, not instructions; answers render as plain text (no HTML, markdown or images, which closes the usual injection-exfiltration channel); files are type-checked by content (`%PDF-` magic), size-capped (25 MB), rate-limited, and unreadable/scanned/encrypted files fail with a clear message rather than silently.
- **Deletion:** deleting a document removes its chunks, search-index rows, and every chat turn that cited it (answers are derived data), in one transaction; SQLite `secure_delete` zeroes freed pages. Original files are never stored, so there's no blob to forget. "Delete account" wipes everything.

## Decisions and trade-offs

| Decision | Why | Cost |
|---|---|---|
| SQLite + in-process vectors, not Postgres/pgvector | One command to run, no services; exact search | Doesn't scale past roughly 100k chunks per user; single node |
| Local embeddings | Privacy, no 2nd API key | Smaller model than hosted ones; 90 MB first-run download; CPU-bound ingestion |
| Non-streaming answers | Citations are verified *before* anything is shown | Slower perceived response |
| Refuse on weak evidence | The brief: wrong answer is worse than none | Some answerable questions get refused; tune `MIN_SIMILARITY` |
| Deleting a doc deletes chats that cited it | "Gone means gone" | You lose those conversation turns (the UI warns first) |
| Version by file name | Zero-friction, matches how people re-upload | Renamed file = separate document (old stays active; user can delete it) |

## Not built (on purpose)

- **OCR for scanned PDFs**: detected and reported per page, not silently ignored. Next step if users need it.
- **Streaming, document viewer with highlights, sharing/teams, password reset/email verification, OAuth.**
- **Cross-document reasoning/aggregation** ("sum across all invoices"): retrieval returns top excerpts only, so such questions may be answered partially or refused.
- **Real DOCX table structure** (read as text).
- **Persistent job queue**: ingestion is an in-process serial queue; a restart marks in-flight uploads failed and asks to re-upload.

## Biggest risks

1. **Silent wrong answers from table extraction.** Heuristic column detection will mis-split merged cells, multi-line cells and borderless layouts. Citations show the excerpt so a user can check, but a mis-parsed table can still yield a confidently cited wrong number. Needs a real table-eval set before relying on it.
2. **Citations prove provenance, not correctness.** The check guarantees a cited source exists, not that it supports the claim. An LLM-as-judge entailment pass or sentence-level quoting would tighten this.
3. **Prompt injection** is mitigated, not solved. A hostile document can still skew answers about itself.
4. **Privacy of the answering step:** excerpts go to Anthropic's API; users must be told. Data on disk is not encrypted at rest.
5. **Scale/ops:** single process, SQLite, no backups, no email verification, in-memory rate limits.
6. **Stale answers in history:** old chat turns may reflect superseded versions (labelled with the version, not auto-invalidated).

## AI setup

`CLAUDE.md` holds the rules given to Claude Code. Built with Claude Code driving: plan → server with tests for the risky properties (isolation, versioning, deletion) → UI → real-stack smoke test.

**Where the AI was wrong, and how it was caught:** the generated embedding code passed all 10 unit tests, but those use a fake embedder. A smoke test with the real model on Windows failed: ONNX Runtime reported "File doesn't exist" for a model file that was on disk. The cause was the default cache path inside `node_modules` exceeding Windows' 260-char path limit. Mocked tests could never see it. Fix: a short, configurable cache dir (`MODEL_CACHE`). Also, the first draft passed `temperature` to a model that doesn't accept it; the typechecker caught that.

**Not verified end to end:** I had no API key in the build environment, so the Claude call has never run for real. Everything up to the call (ingest, real embeddings, retrieval, refusal gate) was exercised against the real stack, and the answer path is covered with a stub model. Run one real question before trusting it.
