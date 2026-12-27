'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { uploadFile } from './Chat';
import { every } from '@/lib/every';

interface OwnerMsg { id: string; sender: 'OWNER' | 'MANAGER'; kind: string; body: string; createdAt: string; attachments?: { id: string; fileName: string }[] | null }
interface OwnerChatData { manager: string | null; messages: OwnerMsg[]; rules: { key: string; value: string }[] }

/** Private owner ↔ client's AI manager chat (owner, 11 Dec 2026). The client never sees it. */
export function OwnerChat({ orgId }: { orgId: string }) {
  const [x, setX] = useState<OwnerChatData | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [showRules, setShowRules] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const load = useCallback(() => api<OwnerChatData>(`/ops/chats/${orgId}/owner-chat`).then(setX).catch((e) => setErr((e as Error).message)), [orgId]);
  useEffect(() => { load(); const stop = every(load, 30_000); return stop; }, [load]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [x?.messages.length, busy]);
  const first = x?.manager?.split(' ')[0] ?? 'Manager';

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const body = text.trim(); if ((!body && !files.length) || busy) return;
    setBusy(true); setErr('');
    try {
      // Private files: uploaded as INTERNAL documents, never visible to the client.
      const docs = await Promise.all(files.map((f) => uploadFile(f, { organizationId: orgId, kind: 'OTHER', visibility: 'INTERNAL', title: `Owner chat: ${f.name}` })));
      setX((h) => h && { ...h, messages: [...h.messages, { id: `tmp-${Date.now()}`, sender: 'OWNER', kind: 'chat', body, createdAt: new Date().toISOString(), attachments: docs.map((d) => ({ id: d.id, fileName: d.fileName })) }] });
      setText(''); setFiles([]); if (fileRef.current) fileRef.current.value = '';
      setX(await api<OwnerChatData>(`/ops/chats/${orgId}/owner-chat`, { method: 'POST', body: { body, documentIds: docs.map((d) => d.id) } }));
    } catch (e2) { setErr((e2 as Error).message); }
    setBusy(false);
  }

  return (
    <div className="card flex h-[70vh] min-h-[28rem] flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ink/10 px-5 py-3">
        <div className="text-sm">
          <p className="font-semibold">You ↔ {x?.manager ?? 'Manager'}</p>
          <p className="text-xs text-ink-3">Private. The client never sees this chat.</p>
        </div>
        <button type="button" className="chip" onClick={() => setShowRules((v) => !v)}>Your instructions ({x?.rules.length ?? 0})</button>
      </div>
      {showRules && (
        <div className="border-b border-ink/10 bg-ink/[0.02] px-5 py-3 text-xs">
          {x?.rules.length ? <ul className="space-y-1">{x.rules.map((r) => <li key={r.key}><span className="font-medium">{r.key.replace(/_/g, ' ')}:</span> {r.value}</li>)}</ul>
            : <p className="text-ink-3">No instructions yet. Tell {first} what to do or not do for this client; {first} saves it and follows it in the client chat.</p>}
        </div>
      )}
      <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
        {!x?.messages.length && <p className="text-sm text-ink-3">Issues the bots find for this client, which the client is not told about, come here. Talk to {first} about this client: what to do, what not to do.</p>}
        {x?.messages.map((m) => (
          <div key={m.id} className={`flex ${m.sender === 'OWNER' ? 'justify-end' : 'justify-start'}`}>
            <div className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-sm ${m.sender === 'OWNER' ? 'bg-ink text-white' : m.kind === 'alert' ? 'border border-amber-300 bg-amber-50 text-amber-950' : 'border border-ink/10 bg-white'}`}>
              {m.sender === 'MANAGER' && <p className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide opacity-60">{m.kind === 'alert' ? 'Alert' : first}</p>}
              {m.body && <p className="whitespace-pre-wrap">{m.body}</p>}
              {m.attachments?.map((a) => <a key={a.id} href={`/api/documents/${a.id}/download`} className="mt-1.5 block text-xs underline">📎 {a.fileName}</a>)}
              <p className="mt-1 text-[11px] opacity-60">{new Date(m.createdAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</p>
            </div>
          </div>
        ))}
        {busy && <p className="text-xs text-ink-3">{first} is typing…</p>}
        <div ref={end} />
      </div>
      {err && <p role="alert" className="px-5 pb-1 text-xs text-red-700">{err}</p>}
      {files.length > 0 && <p className="px-5 pt-2 text-xs text-ink-3">Attached: {files.map((f) => f.name).join(', ')} <button type="button" className="underline" onClick={() => { setFiles([]); if (fileRef.current) fileRef.current.value = ''; }}>remove</button></p>}
      <form className="flex gap-2 border-t border-ink/10 p-3" onSubmit={send}>
        <label className="btn-ghost cursor-pointer px-3" title="Attach files (private)">
          <span aria-hidden>📎</span><span className="sr-only">Attach files</span>
          <input ref={fileRef} type="file" multiple className="hidden" accept="image/*,application/pdf,.csv,.xlsx,.xls,.doc,.docx,.txt" onChange={(e) => setFiles(Array.from(e.target.files ?? []).slice(0, 5))} />
        </label>
        <input className="input flex-1" value={text} onChange={(e) => setText(e.target.value)} placeholder={`Message ${first} about this client…`} aria-label={`Message ${first}`} />
        <button className="btn-primary" disabled={busy || (!text.trim() && !files.length)}>Send</button>
      </form>
    </div>
  );
}
