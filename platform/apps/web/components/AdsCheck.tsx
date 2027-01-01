'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { dt, errText, useApi } from './ui';

interface Campaign { name: string; status: string; budget: string; spend: string; sales: string; roi: string; views: string; clicks: string; orders: string }
interface Flag { campaign: string; flag: string; detail: string }
interface View { included: boolean; running?: boolean; latest: { checkedAt: string; period: string; campaigns: Campaign[]; flags: Flag[]; newFlags?: Flag[]; notes: string; wallet?: string; spend?: string; revenue?: string } | null; failed: { at: string; error: string | null } | null }

const COLS: [keyof Campaign, string][] = [['status', 'Status'], ['budget', 'Budget'], ['spend', 'Spend'], ['sales', 'Sales'], ['roi', 'ROI'], ['orders', 'Orders'], ['clicks', 'Clicks']];

/** Ads check (Growth+, 25 Dec 2026): the latest daily read-only read of Flipkart Campaign Manager. Staff can read it now. */
export function AdsCheck({ orgId }: { orgId?: string }) {
  const path = orgId ? `/ops/clients/${orgId}/ads-check` : '/ads-check';
  const { data, error, reload } = useApi<View>(path);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = Boolean(data?.running);
  useEffect(() => { if (!running) return; const t = setInterval(() => void reload(), 15_000); return () => clearInterval(t); }, [running, reload]);
  if (error) return <p className="card p-4 text-sm text-red-700">{error}</p>;
  if (!data) return <p className="card p-4 text-sm text-ink-3">Loading ads…</p>;
  if (!data.included) return <p className="card p-4 text-sm text-ink-3">Ads management is in the Growth and Premium plans{orgId ? '; this client\'s plan does not include it' : ''}.</p>;
  async function runNow() {
    setBusy(true); setMsg(null);
    try { const r = await api<{ message: string }>(`${path}/run`, { method: 'POST' }); setMsg(r.message); await reload(); }
    catch (e) { setMsg(errText(e)); } finally { setBusy(false); }
  }
  const s = data.latest;
  const cols = s ? COLS.filter(([k]) => s.campaigns.some((c) => c[k])) : [];
  const flagged = new Set((s?.flags ?? []).map((f) => f.campaign));
  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-display text-lg">Ads (Flipkart)</h3>
          <p className="text-xs text-ink-3">{s ? `Read ${dt(s.checkedAt)} from Campaign Manager${s.period ? `, ${s.period}` : ''}.` : 'No read yet.'} Read every day at 8 PM; nothing is changed on Flipkart.</p>
        </div>
        {orgId && <button className="btn-ghost py-1.5 text-xs" disabled={busy || running} onClick={runNow}>{busy ? 'Starting…' : running ? 'Reading…' : 'Read now'}</button>}
      </div>
      {running && <p className="text-xs font-semibold text-ink-2" role="status">Reading Flipkart now, 2-3 minutes. It starts after any other bot work on this account. This page updates by itself.</p>}
      {msg && !running && <p className="text-xs text-ink-2">{msg}</p>}
      {data.failed && <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">The last read on {dt(data.failed.at)} did not work{orgId && data.failed.error ? `: ${data.failed.error}` : ''}. It tries again at the next read.</p>}
      {s && (<>
        {(s.wallet || s.spend) && <p className="text-sm">{[s.wallet && `Ads wallet: ${s.wallet}`, s.spend && `Ad spend: ${s.spend}`, s.revenue && `Sales from ads: ${s.revenue}`].filter(Boolean).join(' · ')}</p>}
        {s.flags.length > 0 && (
          <ul className="space-y-1 rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
            {s.flags.map((f, n) => <li key={n}><span className="font-medium">{f.campaign}</span>: {f.flag} ({f.detail})</li>)}
          </ul>
        )}
        {s.campaigns.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-ink-3"><tr><th className="py-1 pr-3">Campaign</th>{cols.map(([k, l]) => <th key={k} className="py-1 pr-3">{l}</th>)}</tr></thead>
              <tbody>{s.campaigns.map((c, n) => (
                <tr key={n} className={`border-t border-ink/5 align-top ${flagged.has(c.name) ? 'bg-amber-50/50' : ''}`}>
                  <td className="py-1.5 pr-3">{c.name}</td>{cols.map(([k]) => <td key={k} className="py-1.5 pr-3 whitespace-nowrap">{c[k] || '—'}</td>)}
                </tr>
              ))}</tbody>
            </table>
          </div>
        ) : <p className="text-sm text-ink-3">No ad campaign ran on Flipkart{s.period ? ` from ${s.period}` : ''}.</p>}
        {s.notes && <p className="text-xs text-ink-3">Note: {s.notes}</p>}
        {!orgId && <p className="text-xs text-ink-3">Want a budget, bid or campaign changed? Ask your manager in Manager Chat; ad changes need your approval.</p>}
      </>)}
    </section>
  );
}

/** Closed until pressed, like the listing Health check (owner, 24 Dec 2026). */
export function AdsCheckButton({ orgId }: { orgId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <button type="button" className={open ? 'btn-primary py-1.5 text-xs' : 'btn-ghost py-1.5 text-xs'} aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? 'Hide ads check' : 'Ads check'}</button>
      {open && <AdsCheck orgId={orgId} />}
    </div>
  );
}
