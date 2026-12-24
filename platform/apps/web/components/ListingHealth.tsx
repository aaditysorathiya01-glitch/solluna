'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { dt, errText, useApi } from './ui';

interface Issue { sku: string; title: string; problem: string; reason: string }
interface Snapshot { checkedAt: string; day: string; counts: Record<string, number>; issues: Issue[]; newIssues?: Issue[]; notes: string; pages: { listings: boolean; inventory: boolean } }
interface View { included: boolean; latest: Snapshot | null; history: { checkedAt: string; counts: Record<string, number>; issues: number }[]; failed: { at: string; error: string | null } | null }

const key = (i: Issue) => `${(i.sku || i.title).toLowerCase()}|${i.problem.toLowerCase()}`;

/**
 * Listing health (Growth+, 23 Dec 2026): the latest daily read-only check of the client's Flipkart My Listings and
 * Inventory Health pages. Staff (orgId given) can run a check now. Fixing a listing needs the client's approval.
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
    try { await api(`${path}/run`, { method: 'POST' }); setMsg('Checked Flipkart just now.'); await reload(); }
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
        {orgId && <button className="btn-ghost py-1.5 text-xs" disabled={busy} onClick={runNow}>{busy ? 'Checking Flipkart (2–3 min)…' : 'Check now'}</button>}
      </div>
      {msg && <p className="text-xs text-ink-2">{msg}</p>}
      {data.failed && <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">The last check on {dt(data.failed.at)} could not read Flipkart{data.failed.error ? `: ${data.failed.error}` : ''}. It tries again at the next check.</p>}
      {s && (<>
        {Object.keys(s.counts).length > 0 && (
          <div className="flex flex-wrap gap-2">
            {Object.entries(s.counts).map(([k, v]) => <div key={k} className="rounded-xl bg-ink/5 px-3 py-2"><p className="text-xs text-ink-3">{k}</p><p className="font-display text-xl">{v}</p></div>)}
          </div>
        )}
        {s.issues.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-ink-3"><tr><th className="py-1 pr-3">Listing</th><th className="py-1 pr-3">Problem</th><th className="py-1">Flipkart&apos;s reason</th></tr></thead>
              <tbody>
                {s.issues.map((i) => (
                  <tr key={key(i)} className="border-t border-ink/5 align-top">
                    <td className="py-1.5 pr-3">{i.sku || '—'}{i.title && <span className="block text-xs text-ink-3">{i.title}</span>}</td>
                    <td className="py-1.5 pr-3">{i.problem}{fresh.has(key(i)) && <span className="chip ml-2 bg-amber-50 text-amber-800">New</span>}</td>
                    <td className="py-1.5 text-ink-2">{i.reason || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="text-sm text-emerald-800">No listing with a problem was shown on Flipkart.</p>}
        {s.notes && <p className="text-xs text-ink-3">Note: {s.notes}</p>}
        {!orgId && s.issues.length > 0 && <p className="text-xs text-ink-3">Want a listing fixed? Ask your manager in Manager Chat; changes need your approval.</p>}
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
