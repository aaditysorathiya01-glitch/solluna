'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { dt, errText, useApi } from './ui';

interface Issue { sku: string; title: string; problem: string; reason: string }
interface Quality { sku: string; title: string; issue: string; fix: string }
interface KeywordTip { sku: string; title: string; topic: string; missing: string[]; tip: string }
interface Rating { sku: string; title: string; rating: number; count: number | null; best: number; since: string | null; change: number; fell: boolean; why?: { read: boolean; reasons: { reason: string; quotes: string[] }[] } }
interface Snapshot { checkedAt: string; day: string; counts: Record<string, number>; issues: Issue[]; newIssues?: Issue[]; notes: string; pages: { listings: boolean; inventory: boolean }; quality?: Quality[]; keywords?: { topics: { topic: string; at: string; keywords: string[] }[]; listings: KeywordTip[] } }
interface View { included: boolean; latest: Snapshot | null; ratings: Rating[] | null; history: { checkedAt: string; counts: Record<string, number>; issues: number }[]; failed: { at: string; error: string | null } | null }

const key = (i: Issue) => `${(i.sku || i.title).toLowerCase()}|${i.problem.toLowerCase()}`;

/**
 * Listing health (Growth+, 23 Dec 2026; content per owner 24 Dec 2026): what helps improve listings — quality tips and
 * keywords each title misses — plus a collapsed list of listings not buyable / not active. No state counts. Staff (orgId given) can run a check now. Fixing a listing needs the client's approval.
 */
export function ListingHealth({ orgId }: { orgId?: string }) {
  const path = orgId ? `/ops/clients/${orgId}/listing-health` : '/listing-health';
  const { data, error, reload } = useApi<View>(path);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  if (error) return <p className="card p-4 text-sm text-red-700">{error}</p>;
  if (!data) return <p className="card p-4 text-sm text-ink-3">Loading listing health…</p>;
  if (!data.included) return <p className="card p-4 text-sm text-ink-3">Listing Health Monitoring is in the Growth and Premium plans{orgId ? '; this client\'s plan does not include it' : ''}.</p>;

  async function runNow() {
    setBusy(true); setMsg(null);
    try { const r = await api<{ message: string }>(`${path}/run`, { method: 'POST' }); setMsg(r.message); setTimeout(() => { void reload(); }, 5 * 60_000); }
    catch (e) { setMsg(errText(e)); }
    finally { setBusy(false); }
  }

  const s = data.latest;
  const fresh = new Set((s?.newIssues ?? []).map(key));
  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-display text-lg">Listing health (Flipkart)</h3>
          <p className="text-xs text-ink-3">{s ? `Checked ${dt(s.checkedAt)}. Checked every day at 7 PM.` : 'First check runs today at 7 PM.'} Read only: nothing is changed on Flipkart.</p>
        </div>
        {orgId && <button className="btn-ghost py-1.5 text-xs" disabled={busy} onClick={runNow}>{busy ? 'Starting…' : 'Check now'}</button>}
      </div>
      {msg && <p className="text-xs text-ink-2">{msg}</p>}
      {data.failed && <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">The last check on {dt(data.failed.at)} could not read Flipkart{data.failed.error ? `: ${data.failed.error}` : ''}. It tries again at the next check.</p>}
      {s && (<>
        <div className="space-y-2">
          <h4 className="text-sm font-semibold">Ratings</h4>
          {!data.ratings ? <p className="text-xs text-ink-3">Not read in this check.</p> : data.ratings.length ? (<>
            <p className="text-xs text-ink-3">As Flipkart shows them, compared with the best rating of the last 30 days of checks.</p>
            <ul className="divide-y divide-ink/10">
              {data.ratings.map((r, n) => (
                <li key={n} className="py-2 text-sm">
                  <div className="flex items-start justify-between gap-3">
                  <span className="min-w-0 break-words font-medium">{r.sku || r.title}{r.sku && r.title && <span className="block text-xs font-normal text-ink-3">{r.title}</span>}</span>
                  <span className="shrink-0 text-right tabular-nums">
                    {r.rating.toFixed(1)} / 5
                    <span className={`block text-xs ${r.fell ? 'text-red-700' : 'text-ink-3'}`}>{r.fell ? `Fell from ${r.best.toFixed(1)}` : r.since ? 'No big change' : 'First check'}{r.count !== null ? ` · ${r.count.toLocaleString('en-IN')} ratings` : ''}</span>
                  </span>
                  </div>
                  {r.fell && r.why && (r.why.reasons.length ? (
                    <ul className="mt-1 space-y-1 text-xs text-ink-2">
                      {r.why.reasons.map((x, i) => <li key={i} className="break-words">{x.reason}: {x.quotes.map((q) => `“${q}”`).join(', ')}</li>)}
                    </ul>
                  ) : <p className="mt-1 text-xs text-ink-3">{r.why.read ? 'The comments shown give no clear reason.' : 'The review comments could not be read.'}</p>)}
                </li>
              ))}
            </ul>
          </>) : <p className="text-xs text-ink-3">Flipkart showed no product rating on its quality page.</p>}
        </div>
        <div className="space-y-2">
          <h4 className="text-sm font-semibold">Listing quality</h4>
          {s.quality === undefined ? <p className="text-xs text-ink-3">Not checked yet in this result.</p> : s.quality.length ? (
            <ul className="space-y-2">
              {s.quality.map((q, n) => (
                <li key={n} className="rounded-xl bg-ink/5 p-3 text-sm">
                  <p className="font-medium">{q.sku || q.title}{q.sku && q.title && <span className="block text-xs font-normal text-ink-3">{q.title}</span>}</p>
                  <p className="mt-1 text-ink-2">{q.issue}</p>
                  {q.fix && <p className="mt-1"><span className="text-xs text-ink-3">Fix: </span>{q.fix}</p>}
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-emerald-800">Flipkart flagged no quality or content issue.</p>}
        </div>
        <div className="space-y-2">
          <h4 className="text-sm font-semibold">Keywords to add</h4>
          {s.keywords === undefined ? <p className="text-xs text-ink-3">Not checked yet in this result.</p> : s.keywords.listings.length ? (<>
            <p className="text-xs text-ink-3">From Flipkart Search Trends (1,000+ weekly searches, no other brand){s.keywords.topics.length ? `: ${s.keywords.topics.map((t) => t.topic).join(', ')}` : ''}. Your titles do not use these yet.</p>
            <ul className="space-y-2">
              {s.keywords.listings.map((k, n) => (
                <li key={n} className="rounded-xl bg-ink/5 p-3 text-sm">
                  <p className="font-medium">{k.sku || k.title}{k.sku && k.title && <span className="block text-xs font-normal text-ink-3">{k.title}</span>}</p>
                  <div className="mt-1 flex flex-wrap gap-1">{k.missing.map((w) => <span key={w} className="chip bg-moon/10 text-moon">{w}</span>)}</div>
                  {k.tip && <p className="mt-1 text-xs text-ink-2">{k.tip}</p>}
                </li>
              ))}
            </ul>
          </>) : <p className="text-sm text-emerald-800">Your titles already use the main search keywords.</p>}
        </div>
        {s.issues.length > 0 && (
          <details className="text-sm">
            <summary className="cursor-pointer text-xs text-ink-2">Listings not buyable or not active ({s.issues.length}){(s.newIssues?.length ?? 0) > 0 ? ` · ${s.newIssues!.length} new` : ''}</summary>
            <ul className="mt-2 space-y-1">
              {s.issues.map((i) => (
                <li key={key(i)} className="text-ink-2">{i.sku || i.title}: {i.problem}{i.reason ? ` (${i.reason})` : ''}{fresh.has(key(i)) && <span className="chip ml-2 bg-amber-50 text-amber-800">New</span>}</li>
              ))}
            </ul>
          </details>
        )}
        {s.notes && <p className="text-xs text-ink-3">Note: {s.notes}</p>}
        {!orgId && <p className="text-xs text-ink-3">Want a listing improved? Ask your manager in Manager Chat; changes need your approval.</p>}
      </>)}
    </section>
  );
}

/**
 * Owner, 24 Dec 2026: the health panel stays closed while the client works in Listings & Mapping; it opens (and loads)
 * only when "Health check" is pressed.
 */
export function ListingHealthButton({ orgId }: { orgId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <button type="button" className={open ? 'btn-primary py-1.5 text-xs' : 'btn-ghost py-1.5 text-xs'} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? 'Hide health check' : 'Health check'}
      </button>
      {open && <ListingHealth orgId={orgId} />}
    </div>
  );
}
