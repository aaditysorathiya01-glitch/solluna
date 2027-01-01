'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { dt, errText, useApi } from './ui';

interface Check { cost: number; assumed: boolean; keeps: { item: string; left: number }[]; loses: string[]; unknown: string[]; estimated: boolean }
interface Offer { name: string; discount: string; sellerShare: number | null; starts: string; ends: string; joinBy: string; products: string; status: string; isNew: boolean; check: Check | null }
interface View { included: boolean; running?: boolean; latest: { checkedAt: string; notes: string; month: string | null; offers: Offer[] } | null; failed: { at: string; error: string | null } | null }

/** Offers check (Growth+, 27 Dec 2026): Flipkart's recommended offers and what each does to the profit per item. Read only. */
export function OffersCheck({ orgId }: { orgId?: string }) {
  const path = orgId ? `/ops/clients/${orgId}/offers-check` : '/offers-check';
  const { data, error, reload } = useApi<View>(path);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(false);
  const running = Boolean(data?.running);
  useEffect(() => { if (!running) return; const t = setInterval(() => void reload(), 15_000); return () => clearInterval(t); }, [running, reload]);
  if (error) return <p className="card p-4 text-sm text-red-700">{error}</p>;
  if (!data) return <p className="card p-4 text-sm text-ink-3">Loading offers…</p>;
  if (!data.included) return <p className="card p-4 text-sm text-ink-3">Promotional Management is in the Growth and Premium plans{orgId ? '; this client\'s plan does not include it' : ''}.</p>;
  async function runNow() {
    setBusy(true); setMsg(null);
    try { const r = await api<{ message: string }>(`${path}/run`, { method: 'POST' }); setMsg(r.message); await reload(); }
    catch (e) { setMsg(errText(e)); } finally { setBusy(false); }
  }
  const s = data.latest;
  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-display text-lg">Offers you can join (Flipkart)</h3>
          <p className="text-xs text-ink-3">{s ? `Read ${dt(s.checkedAt)}.` : 'No read yet.'} Read every day at 8 PM. No offer is joined.</p>
        </div>
        {orgId && <button className="btn-ghost py-1.5 text-xs" disabled={busy || running} onClick={runNow}>{busy ? 'Starting…' : running ? 'Reading…' : 'Read now'}</button>}
      </div>
      {running && <p className="text-xs font-semibold text-ink-2" role="status">Reading Flipkart now, 2-3 minutes. It starts after any other bot work on this account. This page updates by itself.</p>}
      {msg && !running && <p className="text-xs text-ink-2">{msg}</p>}
      {data.failed && <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">The last read on {dt(data.failed.at)} did not work{orgId && data.failed.error ? `: ${data.failed.error}` : ''}. It tries again at the next read.</p>}
      {s && (<>
        {s.offers.length > 0 && <p className="text-xs text-ink-3">{s.month ? `Profit after returns and before ads, from your ${s.month} P&L.` : 'The profit effect shows once a Flipkart P&L is published.'} Flipkart decides which products an offer covers: check that first.</p>}
        {s.offers.length ? (
          <ul className="divide-y divide-ink/10">
            {(all ? s.offers : s.offers.slice(0, 8)).map((o, n) => (
              <li key={n} className="space-y-1 py-3 text-sm first:pt-0">
                <p className="break-words font-medium">{o.name}{o.isNew && <span className="chip ml-2 bg-moon/10 text-moon">New</span>}</p>
                <p className="break-words text-xs text-ink-2">{[o.discount, o.sellerShare !== null && `you pay ${o.sellerShare}% of it`, (o.starts || o.ends) && [o.starts, o.ends].filter(Boolean).join(' to '), o.joinBy && `join by ${o.joinBy}`, o.products, o.status].filter(Boolean).join(' · ')}</p>
                {o.check ? (
                  <div className="space-y-0.5 text-xs">
                    <p className="text-ink-2">Costs you {o.check.cost}% of the price{o.check.assumed ? ' if you pay all of it' : ''}.</p>
                    {o.check.keeps.length > 0 && <p className="break-words text-emerald-800">Keeps a profit: {o.check.keeps.map((k) => `${k.item} (${k.left}% left)`).join(', ')}</p>}
                    {o.check.loses.length > 0 && <p className="break-words text-red-700">Loses money: {o.check.loses.join(', ')}</p>}
                    {o.check.unknown.length > 0 && <p className="break-words text-ink-3">Purchase cost missing: {o.check.unknown.join(', ')}</p>}
                    {o.check.estimated && <p className="text-ink-3">Estimated: some purchase costs are not confirmed.</p>}
                  </div>
                ) : s.month && <p className="text-xs text-ink-3">Profit effect not known from this page. Open the offer to see the final price.</p>}
              </li>
            ))}
          </ul>
        ) : <p className="text-sm text-ink-3">Flipkart has no offer for this account now.</p>}
        {s.offers.length > 8 && <button type="button" className="text-xs font-semibold text-sun-deep hover:underline" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${s.offers.length} offers`}</button>}
        {orgId && s.notes && <p className="text-xs text-ink-3">Note: {s.notes}</p>}
        {!orgId && s.offers.length > 0 && <p className="text-xs text-ink-3">Want to join one? Ask your manager in Manager Chat; an offer changes your price and needs your approval.</p>}
      </>)}
    </section>
  );
}

/** Closed until pressed, like the Ads check. */
export function OffersCheckButton({ orgId }: { orgId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <button type="button" className={open ? 'btn-primary py-1.5 text-xs' : 'btn-ghost py-1.5 text-xs'} aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? 'Hide offers check' : 'Offers check'}</button>
      {open && <OffersCheck orgId={orgId} />}
    </div>
  );
}
