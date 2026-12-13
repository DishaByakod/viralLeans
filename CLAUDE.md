# Project rules (used while building this with Claude Code)

Chat-with-your-documents RAG app. Next.js + Tailwind (web/), Express (server/), TypeScript everywhere.

Non-negotiables (each maps to a user requirement in the brief):
- Every DB read of chunks/documents/conversations is scoped by `user_id`. Never trust an id from the client without joining on the owner.
- Retrieval only ever sees `documents.active = 1 AND status = 'ready'`. A new version becomes active in the same transaction it becomes ready.
- Never show a model answer that has no valid `[n]` citation (`verifyCitations`). Refusing beats guessing.
- Document text is untrusted: it goes in `<source>` tags, the system prompt says it is data, and the UI renders answers as plain text (no HTML/markdown/images).
- Deleting a document deletes chunks, FTS rows, and chat turns that cited it. Add a test for any new place derived data is stored.
- No secrets in the repo; config via env (`.env.example` lists them).

Workflow: write the behaviour as a test in server/test first for anything touching isolation, versioning or deletion. Run `npm test` and `npm run typecheck` before committing. Smoke-test with the REAL embedder at least once; the unit tests use a fake one.
