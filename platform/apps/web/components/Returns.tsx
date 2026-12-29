'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { BarcodeScanner } from './BarcodeScanner';
import { PhotoCamera } from './PhotoCamera';
import { compressPhoto, uploadFile } from './Chat';
import { Empty, Flash, dt, errText, human, useApi, type FlashMsg } from './ui';
import { every } from '@/lib/every';

interface Ret { id: string; item: string; sku: string; units: number; arrivedAt: string; exactTime: boolean; orderId: string; tracking: string; type: string; reason: string; subReason: string; title: string }
type Issue = 'FAKE' | 'DAMAGED' | 'MISSING' | 'OTHER';
interface Claim { id: string; returnId: string | null; orderId: string; tracking: string; sku: string; item: string; title: string; issue: Issue | null; otherType: string | null; note: string | null; pieces: number; status: string; error: string | null; claimId: string | null; approved: number | null; result: string | null; labelDocId: string | null; photoIds: string[]; submittedAt: string | null; checkedAt: string | null; updatedAt: string; createdAt: string }
interface ClaimsView { otherTypes: string[]; claims: Claim[] }
interface ReturnsView { included: boolean; returns: Ret[]; checkedAt: string | null }

const IST = 'Asia/Kolkata';
const istDay = (iso: string) => new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(0, 10);
const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const typeLabel = (t: string) => (t === 'courier_return' ? 'RTO / courier return' : t === 'customer_return' ? 'Customer return' : t ? human(t) : '');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

const ISSUES: [Issue, string][] = [['FAKE', 'Fake'], ['DAMAGED', 'Damaged'], ['MISSING', 'Something is missing'], ['OTHER', 'Other']];
/** What the client reads for each claim status; Flipkart's own result decides the last three. */
const CLAIM: Record<string, [string, string]> = {
  QUEUED: ['Being raised', 'bg-moon/10 text-moon'], RUNNING: ['Being raised', 'bg-moon/10 text-moon'], CONFIRMING: ['Sent, waiting for claim ID', 'bg-amber-50 text-amber-800'],
  PROCESSING: ['Processing at Flipkart', 'bg-moon/10 text-moon'], SELLER_PENDING: ['Flipkart needs details', 'bg-amber-50 text-amber-800'],
  APPROVED: ['Approved', 'bg-emerald-50 text-emerald-800'], REJECTED: ['Not approved', 'bg-red-50 text-red-800'], CLOSED: ['Closed', 'bg-ink/5 text-ink-2'], FAILED: ['Not raised', 'bg-red-50 text-red-800'],
};
const CameraIcon = () => <svg aria-hidden width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 8h3l1.6-2.5h6.8L17 8h3a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 20 19H4a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 4 8Z" /><circle cx="12" cy="13" r="3.4" /></svg>;
const ClaimChip = ({ s }: { s: string }) => <span className={`chip whitespace-nowrap ${CLAIM[s]?.[1] ?? 'bg-ink/5 text-ink-2'}`}>{CLAIM[s]?.[0] ?? human(s)}</span>;
const working = (c: Claim) => ['QUEUED', 'RUNNING', 'CONFIRMING'].includes(c.status);
const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Returns & SPF (owner, 22 Dec 2026): every Flipkart return day by day, an SPF claim button on each, and the results of all claims. */
export function ReturnsArea({ orgId }: { orgId?: string }) {
  const { data, error } = useApi<ReturnsView>(orgId ? `/ops/clients/${orgId}/stock/returns` : '/stock/returns');
  const [open, setOpen] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [scanning, setScanning] = useState(false);
  const spf = orgId ? `/ops/clients/${orgId}/spf/claims` : '/spf/claims';
  const claims = useApi<ClaimsView>(spf);
  const [view, setView] = useState<'returns' | 'missing' | 'why' | 'claims'>('returns');
  const [claiming, setClaiming] = useState<Ret | null>(null);
  const [flash, setFlash] = useState<FlashMsg>(null);
  const anyWorking = claims.data?.claims.some(working) ?? false;
  const reloadClaims = claims.reload;
  // The bot raises a claim within minutes: keep its status fresh while it works.
  const anyOpen = claims.data?.claims.some((c) => c.status === 'PROCESSING') ?? false;
  useEffect(() => { if (!anyWorking && !anyOpen) return; const stop = every(() => { void reloadClaims(); }, anyWorking ? 8_000 : 60_000); return stop; }, [anyWorking, anyOpen, reloadClaims]);

  if (error) return <Empty>{error}</Empty>;
  if (!data) return <Empty>Loading returns…</Empty>;
  if (!data.included) return <Empty>Returns tracking is part of the Growth and Premium plans.</Empty>;

  const claimOf = new Map((claims.data?.claims ?? []).filter((c) => c.returnId).map((c) => [c.returnId!, c]));

  const find = q.trim().toLowerCase();
  const rows = find ? data.returns.filter((r) => [r.item, r.sku, r.orderId, r.tracking, r.title].some((x) => x.toLowerCase().includes(find))) : data.returns;
  const days = new Map<string, Ret[]>();
  for (const r of rows) { const d = istDay(r.arrivedAt); days.set(d, [...(days.get(d) ?? []), r]); }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl">Returns &amp; SPF</h1>
          <p className="mt-1 max-w-2xl text-sm text-ink-3">Every Flipkart return handed over to you, checked daily at 4 PM and 9 PM. A return handed over later than that appears the next day.</p>
        </div>
        <p className="text-xs text-ink-3">Returns checked: {data.checkedAt ? new Date(data.checkedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: IST }) : 'not yet'}</p>
      </div>

      <Flash msg={flash} onClose={() => setFlash(null)} />
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Returns and SPF claims">
        {([['returns', 'Returns'], ['missing', 'Not received'], ['why', 'Why returns'], ['claims', `SPF claim results (${claims.data?.claims.length ?? 0})`]] as const).map(([k, label]) => (
          <button key={k} role="tab" aria-selected={view === k} onClick={() => setView(k)} className={`rounded-full px-4 py-1.5 text-sm font-medium ${view === k ? 'bg-ink text-white' : 'bg-white text-ink-2'}`}>{label}</button>
        ))}
      </div>

      {view === 'claims' && (claims.error ? <Empty>{claims.error}</Empty> : <ClaimResults claims={claims.data?.claims ?? null} />)}

      {view === 'missing' && <NotReceived orgId={orgId} />}

      {view === 'why' && <WhyReturns orgId={orgId} />}

      {view === 'returns' && data.returns.length > 0 && (
        <div className="flex max-w-md items-center gap-2">
          <input className="input min-w-0 flex-1" type="search" aria-label="Search returns" placeholder="Search item, SKU, order ID or tracking ID" value={q} onChange={(e) => setQ(e.target.value)} />
          <button type="button" className="btn-ghost shrink-0 px-3" aria-label="Scan tracking barcode" title="Scan tracking barcode" onClick={() => setScanning(true)}>
            <CameraIcon />
          </button>
        </div>
      )}
      {scanning && <BarcodeScanner known={data.returns.flatMap((r) => [r.tracking, r.orderId]).filter(Boolean)} onClose={() => setScanning(false)} onFound={(code) => { setQ(code); setScanning(false); }} />}

      {view === 'returns' && (data.returns.length === 0 ? <Empty>No returns yet. They appear here after the daily 4 PM and 9 PM checks.</Empty> : rows.length === 0 ? <Empty>No return matches this search.</Empty> : (
        <div className="space-y-4">
          {[...days.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([day, rs]) => {
            const items = new Map<string, { returns: number; units: number }>();
            for (const r of rs) { const x = items.get(r.item) ?? { returns: 0, units: 0 }; x.returns++; x.units += r.units; items.set(r.item, x); }
            const shown = open === day || Boolean(find);
            return (
              <section key={day} className="card overflow-x-auto">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ink/10 p-3">
                  <h2 className="font-display text-lg">{dayLabel(day)} <span className="text-sm text-ink-3">{plural(rs.length, 'return')}</span></h2>
                  {!find && <button className="btn-ghost py-1 text-xs" aria-expanded={shown} onClick={() => setOpen(shown ? null : day)}>{shown ? 'Hide details' : `Show ${plural(rs.length, 'return')}`}</button>}
                </div>
                <table className="w-full text-sm">
                  <thead className="text-left text-xs uppercase text-ink-3"><tr><th className="p-3">Item</th><th className="p-3 text-right">Returns</th><th className="p-3 text-right">Units</th></tr></thead>
                  <tbody>
                    {[...items.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([item, x]) => (
                      <tr key={item} className="border-t border-ink/5"><td className="p-3 font-medium">{item}</td><td className="p-3 text-right">{x.returns}</td><td className="p-3 text-right font-semibold">{x.units}</td></tr>
                    ))}
                  </tbody>
                  <tfoot><tr className="border-t-2 border-ink/15 font-semibold"><td className="p-3">Total</td><td className="p-3 text-right">{rs.length}</td><td className="p-3 text-right font-display text-lg">{rs.reduce((a, r) => a + r.units, 0)}</td></tr></tfoot>
                </table>
                {shown && (
                  <table className="w-full border-t border-ink/10 bg-ivory/50 text-xs">
                    <thead className="text-left uppercase text-ink-3"><tr><th className="p-2 pl-3">Time</th><th className="p-2">Product</th><th className="p-2">Order and tracking</th><th className="p-2">Return type</th><th className="p-2">SPF claim</th><th className="p-2 pr-3 text-right">Units</th></tr></thead>
                    <tbody>
                      {rs.map((r) => (
                        <tr key={r.id} className="border-t border-ink/5 align-top">
                          <td className="whitespace-nowrap p-2 pl-3 text-ink-3">{r.exactTime ? new Date(r.arrivedAt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: IST }) : '—'}</td>
                          <td className="p-2"><span className="font-medium">{r.item}</span>{r.sku && <span className="block text-ink-3">SKU {r.sku}</span>}</td>
                          <td className="p-2">{r.orderId || '—'}{r.tracking && <span className="block text-ink-3">{r.tracking}</span>}</td>
                          <td className="p-2">{typeLabel(r.type) || '—'}{r.reason && <span className="block text-ink-3">{human(r.reason)}</span>}{r.subReason && r.subReason !== r.reason && <span className="block text-ink-3">{human(r.subReason)}</span>}</td>
                          <td className="p-2">{(() => { const c = claimOf.get(r.id); return c && c.status !== 'FAILED' ? <><ClaimChip s={c.status} />{c.approved !== null && <span className="block text-ink-3">{inr(c.approved)}</span>}</> : <>{c && <span className="mb-1 block text-red-700">{c.error ?? 'Not raised'}</span>}<button className="btn-ghost whitespace-nowrap py-1 text-xs" onClick={() => setClaiming(r)}>{c ? 'Send again' : 'SPF claim'}</button></>; })()}</td>
                          <td className="p-2 pr-3 text-right font-medium">{r.units}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>
            );
          })}
        </div>
      ))}

      {claiming && <ClaimForm key={claiming.id} ret={claiming} orgId={orgId} url={spf} otherTypes={claims.data?.otherTypes ?? []} onClose={() => setClaiming(null)}
        onDone={() => { setClaiming(null); setFlash({ kind: 'ok', text: 'SPF claim sent. SOLLUNA is raising it on Flipkart now; the claim ID will show here in a few minutes.' }); void claims.reload(); }} />}
    </div>
  );
}

interface Missing { ref: string; item: string; sku: string; units: number; orderId: string; sentOn: string; days: number; status: string; ask: boolean; lastDay: string }
interface MissingView { included: boolean; lastCheck: string | null; rows: Missing[] }
const shortDay = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: IST });

/** Returned on Flipkart, but the goods were not seen coming back (29 Dec 2026). Saved data only; nothing is sent to Flipkart. */
function NotReceived({ orgId }: { orgId?: string }) {
  const base = orgId ? `/ops/clients/${orgId}/stock/missing-returns` : '/stock/missing-returns';
  const { data, error, reload } = useApi<MissingView>(base);
  const [busy, setBusy] = useState<string | null>(null);
  const [undo, setUndo] = useState<Missing | null>(null);
  const [flash, setFlash] = useState<FlashMsg>(null);
  if (error) return <Empty>{error}</Empty>;
  if (!data) return <Empty>Loading…</Empty>;
  if (!data.lastCheck) return <Empty>This list starts after the first daily returns check.</Empty>;
  async function mark(r: Missing, received: boolean) {
    setBusy(r.ref);
    try { await api(`${base}/${encodeURIComponent(r.ref)}`, { method: 'POST', body: { received } }); setUndo(received ? r : null); setFlash(null); await reload(); }
    catch (e) { setFlash({ kind: 'err', text: errText(e) }); } finally { setBusy(null); }
  }
  const ask = data.rows.filter((r) => r.ask), wait = data.rows.filter((r) => !r.ask);
  const list = (rows: Missing[], late: boolean) => (
    <ul className="divide-y divide-ink/10">
      {rows.map((r) => (
        <li key={r.ref} className="flex items-start justify-between gap-3 py-3 text-sm">
          <span className="min-w-0"><span className="break-words font-medium">{r.item}</span>
            <span className="block break-all text-xs text-ink-3">{r.orderId || r.ref}</span>
            <span className="block text-xs text-ink-3">Sent {shortDay(r.sentOn)}, {r.days} days ago{r.units > 1 ? ` · ${r.units} units` : ''}{r.status === 'RETURN_REQUESTED' ? ' · return was still open in the last report' : ''}</span>
            {late && <span className="block text-xs text-red-700">Best to ask Flipkart before {shortDay(r.lastDay)}</span>}</span>
          <button type="button" className="btn-ghost shrink-0 py-1.5 text-xs" disabled={busy !== null} onClick={() => mark(r, true)}>{busy === r.ref ? 'Saving…' : 'I have it'}</button>
        </li>
      ))}
    </ul>
  );
  return (
    <div className="space-y-4">
      <p className="max-w-2xl text-sm text-ink-3">Flipkart shows these orders as returned, but the parcel was not among the returns handed over to you. Returns read until {shortDay(data.lastCheck)}; order status from your monthly Flipkart reports.</p>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {undo && <p className="flex items-center gap-2 text-sm text-ink-2">{undo.item} marked as received. Your stock count did not change. <button type="button" className="underline" onClick={() => mark(undo, false)}>Undo</button></p>}
      {!data.rows.length && <Empty>No returned order is missing.</Empty>}
      {ask.length > 0 && <section className="card p-4"><h2 className="font-display text-lg">Ask Flipkart ({ask.length})</h2><p className="text-xs text-ink-3">Sent 60 or more days ago. Look for the parcel first. If you do not have it, tell your manager in Manager Chat to raise a ticket.</p>{list(ask, true)}</section>}
      {wait.length > 0 && <section className="card p-4"><h2 className="font-display text-lg">May still come ({wait.length})</h2>{list(wait, false)}</section>}
    </div>
  );
}

interface Why { included: boolean; from: string; days: number; returns: number; customer: number; courier: number; orders: number; rate: number | null; items: { item: string; returns: number; customer: number; courier: number; orders: number; rate: number | null; high: boolean; reasons: { reason: string; count: number }[]; sku: { sku: string; count: number } | null; tip: string | null }[]; reasons: { reason: string; count: number; tip: string | null }[] }

/** Which items come back most and why (25 Dec 2026), from the returns already saved. */
function WhyReturns({ orgId }: { orgId?: string }) {
  const { data, error } = useApi<Why>(orgId ? `/ops/clients/${orgId}/stock/return-reasons` : '/stock/return-reasons');
  if (error) return <Empty>{error}</Empty>;
  if (!data) return <Empty>Loading return reasons…</Empty>;
  if (!data.returns) return <Empty>No returns in the last 30 days.</Empty>;
  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-3">{plural(data.days, 'day')} of Flipkart returns, since {new Date(data.from).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: IST })}.</p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {([['Returns', data.returns], ['From customers', data.customer], ['RTO / courier returns', data.courier], ['Returns per 100 orders', data.rate ?? '—']] as const).map(([label, v]) => (
          <div key={label} className="card p-4"><p className="text-xs text-ink-3">{label}</p><p className="mt-1 font-display text-2xl">{v}</p></div>
        ))}
      </div>
      {data.reasons.length > 0 && (
        <section className="card p-4">
          <h2 className="font-display text-lg">Why customers return</h2>
          <ul className="mt-3 space-y-3">
            {data.reasons.map((r) => (
              <li key={r.reason} className="text-sm">
                <div className="flex justify-between gap-3"><span>{r.reason}</span><span className="font-semibold">{r.count}</span></div>
                <div className="mt-1 h-1.5 rounded-full bg-ink/5"><div className="h-full rounded-full bg-moon" style={{ width: `${Math.max(3, (r.count / data.reasons[0].count) * 100)}%` }} /></div>
                {r.tip && <p className="mt-1 text-xs text-ink-3">{r.tip}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="card">
        <h2 className="p-4 pb-2 font-display text-lg">By item</h2>
        <ul>
          {data.items.map((i) => (
            <li key={i.item} data-why={i.item} className="border-t border-ink/5 p-4 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="font-medium">{i.item} {i.high && <span className="chip bg-amber-50 text-amber-800">Higher than usual</span>}</p>
                <p><span className="font-semibold">{plural(i.returns, 'return')}</span>{i.rate !== null && <span className="text-ink-3"> · {i.rate} per 100 orders</span>}</p>
              </div>
              <p className="mt-1 text-xs text-ink-3">{i.customer} from customers · {i.courier} RTO / courier{i.sku && i.returns > 1 ? ` · most from SKU ${i.sku.sku} (${i.sku.count})` : ''}</p>
              {i.reasons.length > 0 && <p className="mt-1">{i.reasons.map((r) => `${r.reason} (${r.count})`).join(', ')}</p>}
              {i.tip && <p className="mt-1 text-xs text-ink-2">{i.tip}</p>}
            </li>
          ))}
        </ul>
      </section>
      <p className="text-xs text-ink-3">Returns per 100 orders compares returns and orders of the same days, so it is a guide. It shows after 7 days and at least 20 orders.</p>
    </div>
  );
}

function ClaimResults({ claims }: { claims: Claim[] | null }) {
  if (!claims) return <Empty>Loading SPF claims…</Empty>;
  if (!claims.length) return <Empty>No SPF claims yet. Press “SPF claim” next to a return to raise one.</Empty>;
  const n = (...s: string[]) => claims.filter((c) => s.includes(c.status)).length;
  const money = claims.reduce((a, c) => a + (c.approved ?? 0), 0);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {([['In progress', n('QUEUED', 'RUNNING', 'CONFIRMING', 'PROCESSING', 'SELLER_PENDING')], ['Approved', n('APPROVED')], ['Not approved', n('REJECTED', 'CLOSED')], ['Money approved', inr(money)]] as const).map(([label, v]) => (
          <div key={label} className="card p-4"><p className="text-xs text-ink-3">{label}</p><p className="mt-1 font-display text-2xl">{v}</p></div>
        ))}
      </div>
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="text-left text-xs uppercase text-ink-3"><tr><th className="p-3">Raised</th><th className="p-3">Product</th><th className="p-3">Order and tracking</th><th className="p-3">Problem</th><th className="p-3">Status</th><th className="p-3 text-right">Approved</th></tr></thead>
          <tbody>
            {claims.map((c) => (
              <tr key={c.id} className="border-t border-ink/5 align-top">
                <td className="whitespace-nowrap p-3 text-ink-3">{dt(c.submittedAt ?? c.createdAt)}</td>
                <td className="p-3"><span className="font-medium">{c.item || c.title || c.sku}</span>{c.sku && <span className="block text-xs text-ink-3">SKU {c.sku}</span>}</td>
                <td className="p-3">{c.orderId}{c.tracking && <span className="block text-xs text-ink-3">{c.tracking}</span>}{c.claimId && <span className="block text-xs text-ink-3">Claim ID {c.claimId}</span>}</td>
                <td className="p-3">{c.issue ? <>{ISSUES.find(([k]) => k === c.issue)?.[1]}{c.otherType && <span className="block text-xs text-ink-3">{c.otherType}</span>}<span className="block text-xs text-ink-3">{plural(c.pieces, 'piece')} · {plural(c.photoIds.length, 'photo')}</span></> : <span className="text-ink-3">Raised on Seller Hub</span>}</td>
                <td className="p-3"><ClaimChip s={c.status} />{(c.error || c.result) && <span className="mt-1 block max-w-xs text-xs text-ink-3">{c.error ?? `Flipkart: ${c.result}`}</span>}</td>
                <td className="p-3 text-right font-semibold">{c.approved === null ? '—' : inr(c.approved)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-ink-3">Results come from Flipkart: checked 5 minutes after a claim is raised, then every day at 10 AM and 6 PM.</p>
    </div>
  );
}

function Photos({ label, hint, max, files, onChange }: { label: string; hint: string; max: number; files: File[]; onChange: (f: File[]) => void }) {
  const [urls, setUrls] = useState<string[]>([]);
  const [camera, setCamera] = useState(false);
  useEffect(() => { const u = files.map((f) => URL.createObjectURL(f)); setUrls(u); return () => u.forEach((x) => URL.revokeObjectURL(x)); }, [files]);
  return (
    <div>
      <p className="text-sm font-medium">{label}</p>
      <p className="text-xs text-ink-3">{hint}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {files.map((f, i) => (
          <div key={`${f.name}-${f.lastModified}-${i}`} className="relative">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={urls[i]} alt={`${label} ${i + 1}`} className="h-20 w-20 rounded-lg border border-ink/10 object-cover" />
            <button type="button" aria-label={`Remove ${label.toLowerCase()} ${i + 1}`} onClick={() => onChange(files.filter((_, x) => x !== i))} className="absolute -right-2 -top-2 h-6 w-6 rounded-full bg-ink text-xs text-white">×</button>
          </div>
        ))}
        {files.length < max && (
          <button type="button" aria-label={`Take ${label.toLowerCase()} with camera`} onClick={() => setCamera(true)} className="flex h-20 w-20 flex-col items-center justify-center gap-1 rounded-lg border border-ink bg-ink text-center text-xs font-semibold text-white"><CameraIcon />Camera</button>
        )}
        {files.length < max && (
          <label className="flex h-20 w-20 cursor-pointer items-center justify-center rounded-lg border border-dashed border-ink/30 text-center text-xs text-ink-2 focus-within:ring-2 focus-within:ring-sun">
            Gallery<input type="file" accept="image/jpeg,image/png,image/webp" multiple={max > 1} className="sr-only" onChange={(e) => { const add = Array.from(e.target.files ?? []); e.target.value = ''; onChange([...files, ...add].slice(0, max)); }} />
          </label>
        )}
      </div>
      {camera && <PhotoCamera title={label} room={max - files.length} onPhoto={(f) => onChange([...files, f].slice(0, max))} onClose={() => setCamera(false)} />}
    </div>
  );
}

function ClaimForm({ ret, orgId, url, otherTypes, onClose, onDone }: { ret: Ret; orgId?: string; url: string; otherTypes: string[]; onClose: () => void; onDone: () => void }) {
  const [issue, setIssue] = useState<Issue | null>(null);
  const [otherType, setOtherType] = useState('');
  const [note, setNote] = useState('');
  const [pieces, setPieces] = useState(1);
  const [label, setLabel] = useState<File[]>([]);
  const [photos, setPhotos] = useState<File[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const missing = !issue ? 'Choose what is wrong' : issue === 'OTHER' && !otherType ? 'Choose the issue from the list under Other' : !label.length ? 'Add the shipping label photo' : photos.length < 3 ? `Add ${3 - photos.length} more product photo${photos.length === 2 ? '' : 's'}` : null;

  async function send() {
    if (busy) return;
    if (missing) { setError(`${missing} before sending.`); return; }
    setError(null);
    try {
      const all = [...label, ...photos];
      const ids: string[] = [];
      for (const [i, f] of all.entries()) {
        setBusy(`Uploading photo ${i + 1} of ${all.length}…`);
        const small = await compressPhoto(f);
        ids.push((await uploadFile(small, { kind: 'SPF_PROOF', title: `SPF ${ret.orderId} ${i === 0 ? 'shipping label' : `photo ${i}`}`, ...(orgId ? { organizationId: orgId } : {}) })).id);
      }
      setBusy('Sending…');
      await api(url, { method: 'POST', body: { returnId: ret.id, issue, pieces, labelDocumentId: ids[0], photoDocumentIds: ids.slice(1), ...(note.trim() ? { note: note.trim() } : {}), ...(issue === 'OTHER' ? { otherType } : {}) } });
      onDone();
    } catch (e) { setError(errText(e)); setBusy(null); }
  }

  return (
    <div className="fixed inset-0 z-50 !mt-0 flex items-end justify-center bg-ink/40 sm:items-center sm:p-4" onClick={() => { if (!busy) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="SPF claim" className="card max-h-[92vh] w-full max-w-lg space-y-4 overflow-y-auto p-5" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3">
          <div><h2 className="font-display text-2xl">SPF claim</h2><p className="text-sm text-ink-2">{ret.item} · {plural(ret.units, 'piece')}</p><p className="text-xs text-ink-3">{ret.orderId} · {ret.tracking}</p></div>
          <button className="btn-ghost py-1 text-xs" disabled={busy !== null} onClick={onClose}>Close</button>
        </div>
        <fieldset>
          <legend className="text-sm font-medium">What is wrong?</legend>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {ISSUES.map(([k, text]) => {
              const off = k === 'MISSING' && ret.units < 2;
              return <button key={k} type="button" aria-pressed={issue === k} disabled={off} onClick={() => setIssue(k)} className={`rounded-lg border px-3 py-2 text-sm font-semibold disabled:opacity-40 ${issue === k ? 'border-ink bg-ink text-white' : 'border-ink/15 text-ink-2'}`}>{text}</button>;
            })}
          </div>
          {ret.units < 2 && <p className="mt-1 text-xs text-ink-3">“Something is missing” is for orders with more than one piece. For an empty packet choose Other.</p>}
        </fieldset>
        {issue === 'OTHER' && (
          <label className="block text-sm font-medium">Which issue? <span className="text-red-700">(required)</span>
            <select className="input mt-1" value={otherType} onChange={(e) => setOtherType(e.target.value)}><option value="">Choose…</option>{otherTypes.map((t) => <option key={t} value={t}>{t}</option>)}</select>
          </label>
        )}
        {ret.units > 1 && (
          <label className="block text-sm font-medium">{issue === 'MISSING' ? 'How many pieces are missing?' : 'How many pieces have this problem?'}
            <select className="input mt-1" value={pieces} onChange={(e) => setPieces(Number(e.target.value))}>{Array.from({ length: ret.units }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1} of {ret.units}</option>)}</select>
          </label>
        )}
        <Photos label="Shipping label photo" hint="The label on the return packet, clearly readable." max={1} files={label} onChange={setLabel} />
        <Photos label="Product photos" hint="3 to 5 clear photos that show the problem. Large photos are made smaller automatically." max={5} files={photos} onChange={setPhotos} />
        <label className="block text-sm font-medium">{issue === 'OTHER' ? 'Describe the issue (optional, but it helps the claim)' : 'Anything to add? (optional)'}
          <textarea className="input mt-1" rows={2} maxLength={issue === 'OTHER' ? 600 : 180} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        {error && <p role="alert" className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-900">{error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-ink-3">{busy ?? missing ?? 'SOLLUNA raises this claim on Flipkart as soon as you send it.'}</p>
          <button className="btn-primary" disabled={busy !== null} onClick={send}>{busy ? 'Please wait…' : 'Send SPF claim'}</button>
        </div>
      </div>
    </div>
  );
}
