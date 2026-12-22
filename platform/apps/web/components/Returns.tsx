'use client';
import { useState } from 'react';
import { Empty, human, useApi } from './ui';

interface Ret { id: string; item: string; sku: string; units: number; arrivedAt: string; exactTime: boolean; orderId: string; tracking: string; type: string; reason: string; subReason: string; title: string }
interface ReturnsView { included: boolean; returns: Ret[]; checkedAt: string | null }

const IST = 'Asia/Kolkata';
const istDay = (iso: string) => new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(0, 10);
const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const typeLabel = (t: string) => (t === 'courier_return' ? 'RTO / courier return' : t === 'customer_return' ? 'Customer return' : t ? human(t) : '');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Returns & SPF (owner, 22 Dec 2026): first part, every Flipkart return that reached the client, day by day. */
export function ReturnsArea({ orgId }: { orgId?: string }) {
  const { data, error } = useApi<ReturnsView>(orgId ? `/ops/clients/${orgId}/stock/returns` : '/stock/returns');
  const [open, setOpen] = useState<string | null>(null);
  const [q, setQ] = useState('');

  if (error) return <Empty>{error}</Empty>;
  if (!data) return <Empty>Loading returns…</Empty>;
  if (!data.included) return <Empty>Returns tracking is part of the Growth and Premium plans.</Empty>;

  const find = q.trim().toLowerCase();
  const rows = find ? data.returns.filter((r) => [r.item, r.sku, r.orderId, r.tracking, r.title].some((x) => x.toLowerCase().includes(find))) : data.returns;
  const days = new Map<string, Ret[]>();
  for (const r of rows) { const d = istDay(r.arrivedAt); days.set(d, [...(days.get(d) ?? []), r]); }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl">Returns &amp; SPF</h1>
          <p className="mt-1 max-w-2xl text-sm text-ink-3">Every Flipkart return handed over to you, checked daily at 4 PM. Flipkart can take a few hours to list a return, so a late one appears the next day.</p>
        </div>
        <p className="text-xs text-ink-3">Returns checked: {data.checkedAt ? new Date(data.checkedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: IST }) : 'not yet'}</p>
      </div>

      {data.returns.length > 0 && <input className="input max-w-sm" type="search" aria-label="Search returns" placeholder="Search item, SKU, order ID or tracking ID" value={q} onChange={(e) => setQ(e.target.value)} />}

      {data.returns.length === 0 ? <Empty>No returns yet. They appear here after the daily 4 PM check.</Empty> : rows.length === 0 ? <Empty>No return matches this search.</Empty> : (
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
                    <thead className="text-left uppercase text-ink-3"><tr><th className="p-2 pl-3">Time</th><th className="p-2">Product</th><th className="p-2">Order and tracking</th><th className="p-2">Return type</th><th className="p-2 pr-3 text-right">Units</th></tr></thead>
                    <tbody>
                      {rs.map((r) => (
                        <tr key={r.id} className="border-t border-ink/5 align-top">
                          <td className="whitespace-nowrap p-2 pl-3 text-ink-3">{r.exactTime ? new Date(r.arrivedAt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: IST }) : '—'}</td>
                          <td className="p-2"><span className="font-medium">{r.item}</span>{r.sku && <span className="block text-ink-3">SKU {r.sku}</span>}</td>
                          <td className="p-2">{r.orderId || '—'}{r.tracking && <span className="block text-ink-3">{r.tracking}</span>}</td>
                          <td className="p-2">{typeLabel(r.type) || '—'}{r.reason && <span className="block text-ink-3">{human(r.reason)}</span>}{r.subReason && r.subReason !== r.reason && <span className="block text-ink-3">{human(r.subReason)}</span>}</td>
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
      )}
    </div>
  );
}
