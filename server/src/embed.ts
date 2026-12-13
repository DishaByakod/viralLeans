import { homedir } from "node:os";
import { join } from "node:path";

/** Short, stable cache path: deep project paths exceed Windows' 260-char limit, which ONNX Runtime can't open. */
export function modelCacheDir(): string {
  const dir = process.env.MODEL_CACHE ?? join(homedir(), ".cache", "chat-with-docs-models");
  // The longest file in the model repo adds ~60 chars; warn well before the 260 limit.
  if (process.platform === "win32" && dir.length > 150)
    console.warn(`MODEL_CACHE path is long (${dir.length} chars); Windows may fail to load the model. Set MODEL_CACHE to a shorter path.`);
  return dir;
}

export type Embedder = (texts: string[]) => Promise<Float32Array[]>;

/** Local embedding model: document text never leaves the machine for embedding. */
export function localEmbedder(): Embedder {
  let pipe: Promise<any> | null = null;
  return async (texts) => {
    pipe ??= import("@huggingface/transformers").then((m) => {
      m.env.cacheDir = modelCacheDir();
      return m.pipeline("feature-extraction", process.env.EMBED_MODEL ?? "Xenova/all-MiniLM-L6-v2");
    });
    const p = await pipe;
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += 16) {
      const batch = texts.slice(i, i + 16);
      const t = await p(batch, { pooling: "mean", normalize: true });
      const dim = t.dims[1];
      for (let k = 0; k < batch.length; k++) out.push(new Float32Array(t.data.slice(k * dim, (k + 1) * dim)));
    }
    return out;
  };
}

export const toBlob = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
export const fromBlob = (b: Uint8Array) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
