export interface Doc { id: string; name: string; version: number; status: "processing" | "ready" | "failed"; active: boolean; error: string | null; pages: number | null; warnings: string[] }
export interface Source { n: number; documentId: string; document: string; version: number; page: number | null; excerpt: string }
export interface Msg { role: "user" | "assistant"; content: string; sources: Source[] }
export interface Conv { id: string; title: string }

export async function api<T = any>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, { ...init, headers: { ...(init?.body && !(init.body instanceof FormData) ? { "content-type": "application/json" } : {}), ...init?.headers } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? "Something went wrong"), { status: res.status });
  return data;
}
