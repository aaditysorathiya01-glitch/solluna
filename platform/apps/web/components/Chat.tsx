'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { every } from '@/lib/every';

export interface ChatMessage {
  id: string; body: string; createdAt: string; readAt: string | null; isInternalNote: boolean; byAgent?: boolean; senderType: 'CUSTOMER' | 'STAFF';
  sender: { id: string; name: string };
  attachments: { id: string; title: string; fileName: string; mimeType: string; sizeBytes: number }[];
  images?: string[];
}
interface History { organizationId: string; managers: { id: string; name: string }[]; messages: ChatMessage[] }

/** Photos from a phone are 4-10 MB: made smaller in the browser before upload (longest side 2000 px, JPG). Anything unreadable goes as it is. */
export async function compressPhoto(file: File, maxSide = 2000): Promise<File> {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    if (k === 1 && file.size < 900_000 && /jpeg|png/.test(file.type)) return file;
    const cv = document.createElement('canvas');
    cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
    const g = cv.getContext('2d');
    if (!g) return file;
    g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height); g.drawImage(bmp, 0, 0, cv.width, cv.height);
    const blob = await new Promise<Blob | null>((res) => cv.toBlob(res, 'image/jpeg', 0.82));
    return blob && blob.size < file.size ? new File([blob], `${file.name.replace(/\.[^.]*$/, '') || 'photo'}.jpg`, { type: 'image/jpeg' }) : file;
  } catch { return file; }
}

export async function uploadFile(file: File, fields: Record<string, string>) {
  const fd = new FormData();
  fd.append('file', file);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const res = await fetch('/api/documents', { method: 'POST', body: fd, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, Array.isArray(data.message) ? data.message.join(', ') : data.message ?? 'Upload failed');
  return data as { id: string; fileName: string };
}

const time = (d: string) => new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const size = (b: number) => (b > 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

/**
 * Manager Chat Support panel. mode=client → /api/chat; mode=staff → /api/ops/chats/:orgId (internal notes available).
 * Live updates via Server-Sent Events.
 */
export function ChatPanel({ mode, orgId, onActivity }: { mode: 'client' | 'staff'; orgId?: string; onActivity?: () => void }) {
  const base = mode === 'client' ? '/chat' : `/ops/chats/${orgId}`;
  const streamUrl = mode === 'client' ? '/api/chat/stream' : '/api/ops/chats/stream';
  const [hist, setHist] = useState<History | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [internal, setInternal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [agent, setAgent] = useState<{ enabled: boolean; paused: boolean } | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const [typing, setTyping] = useState<string | null>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async (q?: string) => {
    try {
      setHist(await api<History>(`${base}${q ? `?q=${encodeURIComponent(q)}` : ''}`));
      if (!q) await api(`${base}/read`, { method: 'POST' });
    } catch (e) { setError((e as Error).message); }
  }, [base]);

  useEffect(() => { setHist(null); setQuery(''); load(); }, [load]);
  useEffect(() => { if (mode === 'staff' && orgId) api<{ enabled: boolean; paused: boolean }>(`/ops/chats/${orgId}/agent`).then(setAgent).catch(() => setAgent(null)); }, [mode, orgId]);
  async function toggleAgent() {
    if (!agent || !orgId) return;
    try { const r = await api<{ agentPaused: boolean }>(`/ops/chats/${orgId}/agent`, { method: 'PATCH', body: { paused: !agent.paused } }); setAgent({ ...agent, paused: r.agentPaused }); }
    catch (e) { setError((e as Error).message); }
  }

  useEffect(() => {
    const es = new EventSource(streamUrl);
    es.addEventListener('message', (ev) => {
      const e = JSON.parse((ev as MessageEvent).data);
      onActivity?.();
      if (mode === 'staff' && e.organizationId !== orgId) return;
      setHist((h) => (h && !h.messages.some((m) => m.id === e.message.id) ? { ...h, messages: [...h.messages, e.message] } : h));
      if (e.message.senderType === 'STAFF') setTyping(null);
      const fromOtherSide = mode === 'client' ? e.message.senderType === 'STAFF' : e.message.senderType === 'CUSTOMER';
      if (fromOtherSide && document.visibilityState === 'visible') api(`${base}/read`, { method: 'POST' }).catch(() => {});
    });
    es.addEventListener('typing', (ev) => {
      const e = JSON.parse((ev as MessageEvent).data);
      if (mode === 'staff' && e.organizationId !== orgId) return;
      if (typingTimer.current) clearTimeout(typingTimer.current);
      setTyping(e.on ? e.name : null);
      if (e.on) typingTimer.current = setTimeout(() => setTyping(null), 60_000);
    });
    es.addEventListener('read', (ev) => {
      const e = JSON.parse((ev as MessageEvent).data);
      if (mode === 'staff' && e.organizationId !== orgId) return;
      const mine = mode === 'client' ? 'CUSTOMER' : 'STAFF';
      if (e.by === mine) return;
      setHist((h) => h && { ...h, messages: h.messages.map((m) => (m.senderType === mine && !m.readAt && !m.isInternalNote ? { ...m, readAt: e.at } : m)) });
    });
    return () => es.close();
  }, [streamUrl, base, mode, orgId, onActivity]);

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [hist?.messages.length, typing]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() && !files.length) return;
    setBusy(true); setError(null);
    try {
      const fields: Record<string, string> = { kind: 'CHAT_ATTACHMENT', ...(mode === 'staff' ? { organizationId: orgId! } : {}), ...(internal ? { visibility: 'INTERNAL' } : {}) };
      const documentIds = [];
      for (const f of files) documentIds.push((await uploadFile(f, fields)).id);
      const m = await api<ChatMessage>(`${base}/messages`, { method: 'POST', body: { body: text.trim(), documentIds, ...(mode === 'staff' ? { internal } : {}) } });
      setHist((h) => (h && !h.messages.some((x) => x.id === m.id) ? { ...h, messages: [...h.messages, m] } : h));
      setText(''); setFiles([]); if (fileRef.current) fileRef.current.value = '';
    } catch (err) { setError((err as Error).message); }
    setBusy(false);
  }

  const mineType = mode === 'client' ? 'CUSTOMER' : 'STAFF';
  return (
    <div className="card flex h-[70vh] min-h-[28rem] flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ink/10 px-5 py-3">
        <div className="text-sm">
          <p className="font-semibold">Manager Chat Support</p>
          <p className="text-xs text-ink-3">{hist?.managers.length ? `Your manager: ${hist.managers.map((m) => m.name).join(', ')}` : 'A SOLLUNA manager will reply here'}</p>
        </div>
        {mode === 'staff' && agent?.enabled && (
          <button type="button" className={`chip ${agent.paused ? 'bg-amber-50 text-amber-800' : 'bg-emerald-50 text-emerald-800'}`} onClick={toggleAgent} data-testid="agent-toggle"
            title={agent.paused ? 'You are handling this chat. Click to turn automatic replies back on.' : 'Automatic replies are on. Click to take over this chat yourself.'}>
            {agent.paused ? 'Auto replies off — you are handling' : 'Auto replies on · take over'}
          </button>
        )}
        <form onSubmit={(e) => { e.preventDefault(); load(query || undefined); }} className="flex gap-1">
          <input aria-label="Search messages" className="input w-40 py-1.5 text-xs" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} />
          {query && <button type="button" className="btn-ghost px-3 py-1 text-xs" onClick={() => { setQuery(''); load(); }}>Clear</button>}
        </form>
      </div>
      {mode === 'staff' && orgId && <PipelinesCard orgId={orgId} />}
      <div className="flex-1 space-y-3 overflow-y-auto bg-ivory/50 px-4 py-4" aria-live="polite" data-testid="chat-log">
        {!hist && !error && <p className="text-center text-sm text-ink-3">Loading conversation…</p>}
        {hist?.messages.length === 0 && <p className="text-center text-sm text-ink-3">{query ? 'No messages match.' : 'No messages yet. Ask anything about your account, listings or reports.'}</p>}
        {hist?.messages.map((m) => {
          const mine = m.senderType === mineType;
          return (
            <div key={m.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[80%] rounded-2xl px-4 py-2.5 text-sm shadow-sm ${m.isInternalNote ? 'border border-dashed border-sun bg-sun/10' : mine ? 'bg-ink text-ivory' : 'bg-white'}`} data-testid="chat-message">
                {m.isInternalNote && <p className="mb-1 text-[10px] font-bold uppercase tracking-wider text-sun-3">Internal note · not visible to client</p>}
                {!mine && <p className="mb-0.5 text-xs font-semibold opacity-70">{m.sender.name}</p>}
                {mode === 'staff' && m.byAgent && <p className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider opacity-60">Auto reply</p>}
                {m.body && <p className="whitespace-pre-wrap break-words">{m.body}</p>}
                {!!m.images?.length && (
                  <div className="mt-2 grid grid-cols-2 gap-2" data-testid="chat-images">
                    {m.images.map((src, i) => (
                      <a key={src} href={src} target="_blank" rel="noreferrer" className="block" title={`Step ${i + 1} — open full size`}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={src} alt={`Step ${i + 1}`} loading="lazy" className="w-full rounded-lg border border-ink/10" />
                        <span className="mt-0.5 block text-[10px] opacity-60">Step {i + 1} · tap to enlarge</span>
                      </a>
                    ))}
                  </div>
                )}
                {m.attachments.map((a) => (
                  <a key={a.id} href={`/api/documents/${a.id}/download`} className={`mt-1.5 flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs underline ${mine && !m.isInternalNote ? 'bg-white/10' : 'bg-ink/5'}`}>
                    📎 {a.fileName} <span className="opacity-60">({size(a.sizeBytes)})</span>
                  </a>
                ))}
                <p className="mt-1 text-[10px] opacity-60">{time(m.createdAt)}{mine && !m.isInternalNote ? (m.readAt ? ' · Seen' : ' · Sent') : ''}</p>
              </div>
            </div>
          );
        })}
        {typing && (
          <div className="flex items-center gap-2 px-1 text-xs text-ink-3" role="status" data-testid="typing">
            <span className="inline-flex gap-1" aria-hidden><span className="h-1.5 w-1.5 animate-bounce rounded-full bg-ink-3 [animation-delay:-0.3s]" /><span className="h-1.5 w-1.5 animate-bounce rounded-full bg-ink-3 [animation-delay:-0.15s]" /><span className="h-1.5 w-1.5 animate-bounce rounded-full bg-ink-3" /></span>
            {typing} is typing…
          </div>
        )}
        <div ref={endRef} />
      </div>
      <form onSubmit={send} className="space-y-2 border-t border-ink/10 p-3">
        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-1.5 text-xs text-red-800">{error}</p>}
        {files.length > 0 && <p className="text-xs text-ink-3">Attaching: {files.map((f) => f.name).join(', ')}</p>}
        <div className="flex items-end gap-2">
          <label className="btn-ghost cursor-pointer px-3" title="Attach files (PDF, images, Excel, Word, CSV)">
            📎<input ref={fileRef} type="file" multiple className="hidden" accept=".pdf,.png,.jpg,.jpeg,.webp,.xlsx,.docx,.csv,.txt" onChange={(e) => setFiles([...(e.target.files ?? [])].slice(0, 5))} data-testid="chat-file" />
          </label>
          <textarea aria-label="Message" className="input min-h-[2.75rem] flex-1 resize-none" rows={1} value={text} onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(e); } }} placeholder={internal ? 'Internal note for SOLLUNA staff…' : 'Write a message…'} />
          <button className="btn-primary" disabled={busy}>{busy ? '…' : 'Send'}</button>
        </div>
        {mode === 'staff' && (
          <label className="flex items-center gap-2 text-xs text-ink-3"><input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} /> Internal note (never shown to the client)</label>
        )}
      </form>
    </div>
  );
}

const KINDS: [string, string][] = [
  ['GST_CERT', 'GST certificate'], ['PAN', 'PAN'], ['INVOICE', 'Purchase invoice'], ['BRAND_AUTH', 'Brand authorization'],
  ['STATEMENT', 'Marketplace statement'], ['LISTING_ASSETS', 'Product images / content'], ['OTHER', 'Other'],
];
const KIND_LABEL: Record<string, string> = Object.fromEntries([...KINDS, ['REPORT', 'Report'], ['CA_DOCUMENT', 'CA document'], ['LABELS', 'Shipping labels'], ['CHAT_ATTACHMENT', 'Chat attachment']]);

interface Doc { id: string; kind: string; title: string; fileName: string; mimeType: string; sizeBytes: number; createdAt: string; uploadedById: string; visibility: string }

export function DocumentsPanel({ orgId, staff = false, myId }: { orgId?: string; staff?: boolean; myId?: string }) {
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const q = staff ? `?organizationId=${orgId}` : '';
  const load = useCallback(() => api<Doc[]>(`/documents${q}`).then(setDocs).catch((e) => setError(e.message)), [q]);
  useEffect(() => { load(); }, [load]);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const file = f.get('file') as File;
    if (!file || !file.size) { setError('Choose a file'); return; }
    setBusy(true); setError(null); setMsg(null);
    try {
      await uploadFile(file, { kind: String(f.get('kind')), title: String(f.get('title') ?? ''), ...(staff ? { organizationId: orgId!, visibility: String(f.get('visibility')) } : {}) });
      (e.target as HTMLFormElement).reset();
      setMsg('Uploaded.');
      load();
    } catch (err) { setError((err as Error).message); }
    setBusy(false);
  }

  return (
    <div className="space-y-4">
      <form onSubmit={submit} className="card grid gap-3 p-5 sm:grid-cols-[1fr_1fr_auto] sm:items-end" aria-label="Upload document">
        <div><label className="label" htmlFor="doc-file">File (PDF, image, Excel, Word, CSV · max 10 MB)</label><input id="doc-file" name="file" type="file" className="input" accept=".pdf,.png,.jpg,.jpeg,.webp,.xlsx,.docx,.csv,.txt" /></div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div><label className="label" htmlFor="doc-kind">Type</label><select id="doc-kind" name="kind" className="input">{(staff ? [...KINDS, ['REPORT', 'Report'], ['CA_DOCUMENT', 'CA document'], ['LABELS', 'Shipping labels']] : KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
          {staff
            ? <div><label className="label" htmlFor="doc-vis">Visible to</label><select id="doc-vis" name="visibility" className="input"><option value="CLIENT">Client + SOLLUNA</option><option value="INTERNAL">SOLLUNA only</option></select></div>
            : <div><label className="label" htmlFor="doc-title">Title (optional)</label><input id="doc-title" name="title" className="input" /></div>}
        </div>
        <button className="btn-primary" disabled={busy}>{busy ? 'Uploading…' : 'Upload'}</button>
        {(error || msg) && <p role={error ? 'alert' : 'status'} className={`text-sm sm:col-span-3 ${error ? 'text-red-800' : 'text-emerald-800'}`}>{error ?? msg}</p>}
      </form>
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[560px] text-sm">
          <thead><tr className="border-b border-ink/10 text-left text-xs uppercase tracking-wider text-ink-3"><th className="p-3">Document</th><th>Type</th><th>Size</th><th>Added</th><th /></tr></thead>
          <tbody>
            {docs?.map((d) => (
              <tr key={d.id} className="border-t border-ink/5">
                <td className="p-3 font-medium">{d.title || d.fileName}{d.visibility === 'INTERNAL' && <span className="chip ml-2 bg-sun/15 text-sun-3">Internal</span>}</td>
                <td className="text-ink-3">{KIND_LABEL[d.kind] ?? d.kind}</td>
                <td className="text-ink-3">{size(d.sizeBytes)}</td>
                <td className="text-ink-3">{new Date(d.createdAt).toLocaleDateString('en-IN')}</td>
                <td className="space-x-3 pr-3 text-right">
                  <a className="font-semibold underline" href={`/api/documents/${d.id}/download`}>Download</a>
                  {!staff && d.uploadedById === myId && d.kind !== 'CHAT_ATTACHMENT' && (
                    <button className="text-xs text-ink-3 underline" onClick={async () => { await api(`/documents/${d.id}`, { method: 'DELETE' }); load(); }}>Delete</button>
                  )}
                </td>
              </tr>
            ))}
            {docs?.length === 0 && <tr><td className="p-3 text-ink-3" colSpan={5}>No documents yet.</td></tr>}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-ink-3">Files are checked by their content (not just the name) and only shared with your SOLLUNA team.</p>
    </div>
  );
}

interface PipelineRow { id: string; pipeline: string; title: string; branch: string; status: string; step: { index: number; total: number; title: string; by: 'client' | 'team'; fields: { key: string; label: string; required: boolean; hint: string | null }[]; files?: { kind: string; label: string; hint: string | null; uploaded: boolean }[] } | null; data: Record<string, string>; secretFields: string[]; otpWaiting: number; forms?: { title: string; ref: string | null; sku: string | null }[] }

/** Staff only: the client's seller-account pipelines, with the team's actions (one-time OTP view, secrets, step done). */
function PipelinesCard({ orgId }: { orgId: string }) {
  const [rows, setRows] = useState<PipelineRow[]>([]);
  const [shown, setShown] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const load = useCallback(() => api<PipelineRow[]>(`/ops/chats/${orgId}/pipelines`).then(setRows).catch(() => setRows([])), [orgId]);
  useEffect(() => { load(); const stop = every(load, 15_000); return stop; }, [load]);
  const act = async (path: string, label: (r: Record<string, string>) => string, body?: unknown) => {
    setErr(null); setShown(null);
    try { const r = await api<Record<string, string>>(`/ops/chats/${orgId}/pipelines/${path}`, { method: 'POST', body }); setShown(label(r)); setInputs({}); load(); }
    catch (e) { setErr((e as Error).message); }
  };
  const active = rows.filter((r) => r.status === 'ACTIVE');
  if (!active.length) return null;
  return (
    <div className="space-y-2 border-b border-ink/10 bg-white px-5 py-3 text-xs" aria-label="Pipelines" data-testid="pipelines">
      {active.map((r) => (
        <div key={r.id} className="space-y-1">
          <p className="font-semibold">{r.title} · {r.branch.replace('_', ' · ').replace('HAS_ACCOUNT', 'admin access').replace('NEW', 'new account').replace(' · BRAND', '')} — step {(r.step?.index ?? 0) + 1}/{r.step?.total}: {r.step?.title} <span className={`chip ${r.step?.by === 'team' ? 'bg-amber-50 text-amber-800' : 'bg-ivory'}`}>{r.step?.by === 'team' ? 'Your turn' : 'With client'}</span></p>
          <p className="text-ink-3">{Object.entries(r.data).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'No details yet'}</p>
          {!!r.forms?.length && <ul className="list-disc pl-4 text-ink-2">{r.forms.map((f, i) => <li key={i}>{f.ref ?? f.title}{f.sku ? ` · SKU ${f.sku}` : ''}</li>)}</ul>}
          <div className="flex flex-wrap gap-2">
            {r.otpWaiting > 0 && <button className="btn-gold py-1 text-xs" onClick={() => act(`${r.id}/otp`, (x) => `OTP ${x.otp} (deleted now — use it right away)`)}>Show OTP (one time)</button>}
            {r.secretFields.map((f) => <button key={f} className="btn-ghost py-1 text-xs" onClick={() => act(`${r.id}/secrets/${f}`, (x) => `${f}: ${x.value}`)}>Show {f.replace('_', ' ')}</button>)}
            {r.step?.by === 'team' && r.step.fields.map((f) => (
              <label key={f.key} className="flex items-center gap-1" title={f.hint ?? ''}>
                <span className="text-ink-3">{f.label}{f.required && '*'}</span>
                {f.key === 'keywords'
                  ? <textarea className="input h-20 w-72 py-1 text-xs" value={inputs[`${r.id}.${f.key}`] ?? ''} placeholder="Paste the top 100 keywords (one per line)" onChange={(e) => setInputs({ ...inputs, [`${r.id}.${f.key}`]: e.target.value })} data-testid={`team-${f.key}`} />
                  : <input className="input w-40 py-1 text-xs" value={inputs[`${r.id}.${f.key}`] ?? ''} placeholder={f.hint ?? ''} onChange={(e) => setInputs({ ...inputs, [`${r.id}.${f.key}`]: e.target.value })} data-testid={`team-${f.key}`} />}
              </label>
            ))}
            {r.step?.by === 'team' && !!r.step.files?.length && (
              <div className="w-full space-y-1" title={r.step.files[0].hint ?? ''}>
                <p className="text-ink-3">{r.step.files[0].hint}</p>
                {r.step.files.map((f) => (
                  <label key={f.kind} className="flex items-center gap-2">
                    <span className={f.uploaded ? 'text-emerald-700' : ''}>{f.uploaded ? '✓' : '○'} {f.label} ({r.data.period})</span>
                    <input type="file" className="text-xs" data-testid={`upload-${f.kind}`} onChange={async (e) => {
                      const file = e.target.files?.[0]; if (!file) return;
                      try { await uploadFile(file, { organizationId: orgId, kind: f.kind, period: r.data.period, title: `${f.label} ${r.data.period}` }); load(); }
                      catch (err) { setErr((err as Error).message); }
                    }} />
                  </label>
                ))}
              </div>
            )}
            <button className="btn-ghost py-1 text-xs text-red-700" onClick={() => { if (window.confirm('Cancel this pipeline? The chat history stays.')) act(`${r.id}/cancel`, (x) => x.result); }}>Cancel pipeline</button>
            {r.step?.by === 'team' && <button className="btn-primary py-1 text-xs" onClick={() => act(`${r.id}/advance`, (x) => x.result, { fields: Object.fromEntries((r.step?.fields ?? []).map((f) => [f.key, inputs[`${r.id}.${f.key}`] ?? ''])) })}>Mark this step done</button>}
          </div>
        </div>
      ))}
      {shown && <p role="status" className="rounded bg-emerald-50 px-2 py-1 font-mono text-emerald-900">{shown}</p>}
      {err && <p role="alert" className="text-red-700">{err}</p>}
    </div>
  );
}
