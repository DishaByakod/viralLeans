"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Conv, type Doc, type Msg, type Source } from "./api";

export default function Home() {
  const [user, setUser] = useState<{ email: string } | null | undefined>(undefined);
  useEffect(() => { api("/me").then(setUser).catch(() => setUser(null)); }, []);
  if (user === undefined) return null;
  if (user === null) return <AuthForm onDone={setUser} />;
  return <Workspace email={user.email} onSignedOut={() => setUser(null)} />;
}

function AuthForm({ onDone }: { onDone: (u: { email: string }) => void }) {
  const [mode, setMode] = useState<"login" | "signup">("signup");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setErr("");
    try { onDone(await api(`/auth/${mode}`, { method: "POST", body: JSON.stringify({ email, password }) })); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <main className="min-h-screen grid place-items-center p-6">
      <form onSubmit={submit} className="w-full max-w-sm bg-white rounded-xl border border-stone-200 p-6 space-y-4 shadow-sm">
        <div>
          <h1 className="text-xl font-semibold">Chat with your documents</h1>
          <p className="text-sm text-stone-500 mt-1">Private to your account. Every answer shows where it came from.</p>
        </div>
        <input className="w-full border rounded-lg px-3 py-2 text-sm" type="email" placeholder="Email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        <input className="w-full border rounded-lg px-3 py-2 text-sm" type="password" placeholder="Password (min 8 characters)" required minLength={8} autoComplete={mode === "signup" ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} />
        {err && <p role="alert" className="text-sm text-red-600">{err}</p>}
        <button disabled={busy} className="w-full bg-stone-900 text-white rounded-lg py-2 text-sm font-medium disabled:opacity-50">{mode === "signup" ? "Create account" : "Sign in"}</button>
        <button type="button" onClick={() => { setMode(mode === "signup" ? "login" : "signup"); setErr(""); }} className="w-full text-sm text-stone-500 hover:text-stone-800">
          {mode === "signup" ? "Have an account? Sign in" : "New here? Create an account"}
        </button>
      </form>
    </main>
  );
}

function Workspace({ email, onSignedOut }: { email: string; onSignedOut: () => void }) {
  const [docs, setDocs] = useState<Doc[]>([]);
  const [convs, setConvs] = useState<Conv[]>([]);
  const [convId, setConvId] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [q, setQ] = useState("");
  const [asking, setAsking] = useState(false);
  const [err, setErr] = useState("");
  const [uploadErr, setUploadErr] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const loadDocs = useCallback(() => api<Doc[]>("/documents").then(setDocs), []);
  const loadConvs = useCallback(() => api<Conv[]>("/conversations").then(setConvs), []);
  useEffect(() => { loadDocs(); loadConvs(); }, [loadDocs, loadConvs]);
  useEffect(() => {
    if (!docs.some((d) => d.status === "processing")) return;
    const t = setInterval(loadDocs, 1500);
    return () => clearInterval(t);
  }, [docs, loadDocs]);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth" }); }, [msgs, asking]);

  const upload = async (files: FileList | null) => {
    if (!files) return;
    setUploadErr("");
    for (const f of Array.from(files)) {
      const fd = new FormData(); fd.append("file", f);
      try { await api("/documents", { method: "POST", body: fd }); } catch (e: any) { setUploadErr(`${f.name}: ${e.message}`); }
    }
    if (fileRef.current) fileRef.current.value = "";
    loadDocs();
  };

  const removeDoc = async (d: Doc) => {
    const ok = confirm(`Permanently delete "${d.name}" (version ${d.version})?\n\nThis also deletes any chat answers that cited it. This cannot be undone.`);
    if (!ok) return;
    await api(`/documents/${d.id}`, { method: "DELETE" });
    loadDocs(); loadConvs();
    if (convId) openConv(convId, true);
  };

  const openConv = async (id: string, quiet = false) => {
    try { const c = await api(`/conversations/${id}`); setConvId(id); setMsgs(c.messages); setErr(""); }
    catch { if (quiet) { setConvId(null); setMsgs([]); } }
  };

  const ask = async (e: React.FormEvent) => {
    e.preventDefault();
    const question = q.trim();
    if (!question || asking) return;
    setQ(""); setErr(""); setAsking(true);
    setMsgs((m) => [...m, { role: "user", content: question, sources: [] }]);
    try {
      const r = await api("/chat", { method: "POST", body: JSON.stringify({ question, conversationId: convId ?? undefined }) });
      setConvId(r.conversationId);
      setMsgs((m) => [...m, { role: "assistant", content: r.answer, sources: r.sources }]);
      loadConvs();
    } catch (e: any) { setErr(e.message); } finally { setAsking(false); }
  };

  const signOut = async () => { await api("/auth/logout", { method: "POST" }); onSignedOut(); };
  const deleteAccount = async () => {
    if (!confirm("Delete your account and ALL documents and chats permanently? This cannot be undone.")) return;
    await api("/account", { method: "DELETE" }); onSignedOut();
  };

  const names = [...new Set(docs.map((d) => d.name))];
  const hasReady = docs.some((d) => d.status === "ready" && d.active);

  return (
    <div className="h-screen flex">
      <aside className="w-80 shrink-0 border-r border-stone-200 bg-white flex flex-col">
        <div className="p-4 border-b border-stone-200">
          <div className="text-sm font-semibold">Your documents</div>
          <label className="mt-3 block border-2 border-dashed border-stone-300 rounded-lg p-3 text-center text-sm text-stone-500 hover:border-stone-500 cursor-pointer"
            onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); upload(e.dataTransfer.files); }}>
            Drop files or click to upload
            <div className="text-xs text-stone-400 mt-0.5">PDF, DOCX, TXT, MD, CSV · up to 25 MB</div>
            <input ref={fileRef} type="file" multiple accept=".pdf,.docx,.txt,.md,.markdown,.csv" className="hidden" onChange={(e) => upload(e.target.files)} />
          </label>
          <p className="text-xs text-stone-500 mt-2">Uploading a file with the same name adds a new version; only the newest version is used for answers.</p>
          {uploadErr && <p role="alert" className="text-xs text-red-600 mt-2">{uploadErr}</p>}
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-3">
          {names.length === 0 && <p className="text-sm text-stone-400 p-2">No documents yet.</p>}
          {names.map((n) => (
            <div key={n} className="px-2">
              <div className="text-sm font-medium break-words">{n}</div>
              {docs.filter((d) => d.name === n).map((d) => (
                <div key={d.id} className="mt-1 text-xs flex items-start gap-2">
                  <span className={`px-1.5 rounded shrink-0 ${d.status === "failed" ? "bg-red-100 text-red-800" : d.active ? "bg-emerald-100 text-emerald-800" : "bg-stone-100 text-stone-500"}`}>v{d.version}{d.status === "failed" ? " · failed" : d.status === "processing" ? " · processing" : d.active ? " · in use" : " · old"}</span>
                  <span className="flex-1 min-w-0 text-stone-500">
                    {d.status === "processing" && "Processing…"}
                    {d.status === "ready" && `${d.pages ?? "?"} page${d.pages === 1 ? "" : "s"}`}
                    {d.status === "failed" && <span className="text-red-600">{d.error}</span>}
                    {d.warnings.map((w, i) => <span key={i} className="block text-amber-700">{w}</span>)}
                  </span>
                  <button onClick={() => removeDoc(d)} className="text-stone-400 hover:text-red-600" aria-label={`Delete ${d.name} version ${d.version}`}>Delete</button>
                </div>
              ))}
            </div>
          ))}
        </div>
        <div className="border-t border-stone-200 p-2 max-h-48 overflow-y-auto">
          <div className="flex items-center justify-between px-2 py-1">
            <span className="text-sm font-semibold">Chats</span>
            <button className="text-xs text-stone-500 hover:text-stone-900" onClick={() => { setConvId(null); setMsgs([]); }}>New chat</button>
          </div>
          {convs.map((c) => (
            <div key={c.id} className={`group flex items-center rounded px-2 py-1 text-sm ${c.id === convId ? "bg-stone-100" : "hover:bg-stone-50"}`}>
              <button className="flex-1 text-left truncate" onClick={() => openConv(c.id)}>{c.title}</button>
              <button className="text-xs text-stone-400 hover:text-red-600 opacity-0 group-hover:opacity-100" aria-label="Delete chat"
                onClick={async () => { await api(`/conversations/${c.id}`, { method: "DELETE" }); if (c.id === convId) { setConvId(null); setMsgs([]); } loadConvs(); }}>✕</button>
            </div>
          ))}
        </div>
        <div className="border-t border-stone-200 p-3 text-xs text-stone-500 flex items-center justify-between gap-2">
          <span className="truncate">{email}</span>
          <span className="shrink-0 space-x-3">
            <button onClick={signOut} className="hover:text-stone-900">Sign out</button>
            <button onClick={deleteAccount} className="hover:text-red-600">Delete account</button>
          </span>
        </div>
      </aside>

      <main className="flex-1 flex flex-col min-w-0">
        <div className="flex-1 overflow-y-auto">
          <div className="max-w-3xl mx-auto p-6 space-y-6">
            {msgs.length === 0 && (
              <div className="text-center text-stone-500 mt-24">
                <h2 className="text-lg font-semibold text-stone-800">Ask your documents anything</h2>
                <p className="text-sm mt-2">{hasReady ? "Answers come only from your uploaded documents, with sources. If the documents don't say, I'll tell you." : "Upload a document to get started."}</p>
              </div>
            )}
            {msgs.map((m, i) => m.role === "user"
              ? <div key={i} className="flex justify-end"><div className="bg-stone-900 text-white rounded-2xl px-4 py-2 max-w-[80%] whitespace-pre-wrap break-words">{m.content}</div></div>
              : <Answer key={i} m={m} />)}
            {asking && <div className="text-sm text-stone-400">Searching your documents…</div>}
            {err && <p role="alert" className="text-sm text-red-600">{err}</p>}
            <div ref={endRef} />
          </div>
        </div>
        <form onSubmit={ask} className="border-t border-stone-200 bg-white p-4">
          <div className="max-w-3xl mx-auto flex gap-2">
            <input value={q} onChange={(e) => setQ(e.target.value)} maxLength={2000} placeholder={hasReady ? "Ask a question about your documents" : "Upload a document first"} disabled={!hasReady}
              className="flex-1 border border-stone-300 rounded-lg px-3 py-2 text-sm disabled:bg-stone-100" />
            <button disabled={!q.trim() || asking || !hasReady} className="bg-stone-900 text-white rounded-lg px-4 text-sm font-medium disabled:opacity-40">Ask</button>
          </div>
        </form>
      </main>
    </div>
  );
}

function Answer({ m }: { m: Msg }) {
  const [open, setOpen] = useState<number | null>(null);
  const parts = m.content.split(/(\[\d+\])/g);
  const byN = new Map(m.sources.map((s) => [s.n, s]));
  const unanswered = m.sources.length === 0;
  return (
    <div className="max-w-[90%]">
      <div className={`rounded-2xl px-4 py-3 border whitespace-pre-wrap break-words ${unanswered ? "bg-amber-50 border-amber-200 text-amber-900" : "bg-white border-stone-200"}`}>
        {parts.map((p, i) => {
          const mm = p.match(/^\[(\d+)\]$/);
          if (!mm) return <span key={i}>{p}</span>;
          const n = Number(mm[1]);
          if (!byN.has(n)) return null;
          return <button key={i} onClick={() => setOpen(open === n ? null : n)} className={`mx-0.5 align-super text-[10px] px-1.5 rounded-full ${open === n ? "bg-stone-900 text-white" : "bg-stone-200 hover:bg-stone-300"}`}>{n}</button>;
        })}
      </div>
      {m.sources.length > 0 && (
        <div className="mt-2 space-y-1">
          <div className="text-xs text-stone-500">Sources</div>
          {m.sources.map((s) => <SourceCard key={s.n} s={s} open={open === s.n} toggle={() => setOpen(open === s.n ? null : s.n)} />)}
        </div>
      )}
    </div>
  );
}

function SourceCard({ s, open, toggle }: { s: Source; open: boolean; toggle: () => void }) {
  return (
    <div className="border border-stone-200 rounded-lg bg-white text-xs">
      <button onClick={toggle} className="w-full text-left px-3 py-1.5 flex gap-2 items-center">
        <span className="bg-stone-200 rounded-full px-1.5">{s.n}</span>
        <span className="font-medium truncate">{s.document}</span>
        <span className="text-stone-500 shrink-0">v{s.version}{s.page ? ` · page ${s.page}` : ""}</span>
        <span className="ml-auto text-stone-400">{open ? "Hide" : "Show excerpt"}</span>
      </button>
      {open && <pre className="px-3 pb-3 pt-1 whitespace-pre-wrap break-words text-stone-700 font-sans border-t border-stone-100 max-h-64 overflow-y-auto">{s.excerpt}</pre>}
    </div>
  );
}
