import type { AddressInfo } from "node:net";
import PDFDocument from "pdfkit";
import { createApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import type { Embedder } from "../src/embed.js";
import type { Llm } from "../src/llm.js";

/** Deterministic bag-of-words embedder so tests need no model download. */
export const fakeEmbed: Embedder = async (texts) =>
  texts.map((t) => {
    const v = new Float32Array(256);
    for (const w of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      let h = 0;
      for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      v[h % 256] += 1;
    }
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n) as Float32Array;
  });

/** Fake model: cites source 1 and echoes every source it was shown, so tests can see what reached the model. */
export const seenByLlm: string[][] = [];
export const echoLlm: Llm = async (_s, _h, _q, sources) => {
  seenByLlm.push(sources.map((s) => s.text));
  return `Answer based on: ${sources[0].text.slice(0, 60)} [1]`;
};

export async function start(llm: Llm = echoLlm) {
  const db = openDb(":memory:");
  const app = createApp({ db, embed: fakeEmbed, llm });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = () => {
    let cookie = "";
    const call = async (method: string, path: string, body?: any, form?: FormData) => {
      const res = await fetch(base + path, {
        method,
        headers: { ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        body: form ?? (body ? JSON.stringify(body) : undefined),
      });
      const sc = res.headers.get("set-cookie");
      if (sc) cookie = sc.split(";")[0];
      const json = await res.json().catch(() => null);
      return { status: res.status, json };
    };
    return {
      call,
      signup: (email: string) => call("POST", "/api/auth/signup", { email, password: "password123" }),
      upload: async (name: string, content: Buffer | string) => {
        const f = new FormData();
        f.append("file", new Blob([(typeof content === "string" ? Buffer.from(content) : content) as unknown as BlobPart]), name);
        return call("POST", "/api/documents", undefined, f);
      },
      waitReady: async (id: string) => {
        for (let i = 0; i < 100; i++) {
          const d = (await call("GET", "/api/documents")).json.find((x: any) => x.id === id);
          if (d && d.status !== "processing") return d;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error("timeout");
      },
    };
  };
  return { db, client, close: () => server.close() };
}

export function makePdf(draw: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve) => {
    const doc = new PDFDocument({ size: "A4", margin: 50 });
    const bufs: Buffer[] = [];
    doc.on("data", (b) => bufs.push(b));
    doc.on("end", () => resolve(Buffer.concat(bufs)));
    draw(doc);
    doc.end();
  });
}
