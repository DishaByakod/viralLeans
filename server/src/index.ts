import { existsSync, readFileSync } from "node:fs";
import { createApp } from "./app.js";
import { openDb } from "./db.js";
import { localEmbedder } from "./embed.js";
import { anthropicLlm } from "./llm.js";

// Minimal .env loader (no dependency): KEY=value lines, real env vars win.
for (const f of [".env", "../.env"]) {
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
}

const db = openDb(process.env.DB_PATH ?? "data/app.db");
const embed = localEmbedder();
const app = createApp({ db, embed, llm: anthropicLlm() });
const port = Number(process.env.PORT ?? 4000);
app.listen(port, () => {
  console.log(`API listening on :${port}`);
  if (!process.env.ANTHROPIC_API_KEY) console.warn("WARNING: ANTHROPIC_API_KEY is not set. Uploading works, but asking questions will fail.");
  embed(["warm up"]).then(() => console.log("Embedding model ready")).catch((e) => console.error("Embedding model failed to load", e));
});
