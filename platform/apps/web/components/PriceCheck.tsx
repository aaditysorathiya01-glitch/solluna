'use client';
import { useState } from 'react';
import { useApi } from './ui';

interface Base { sku: string; item: string; month: string; orders: number; returned: number; value: number; cut: number; payout: number; returnCost: number; cost: number | null; costConfirmed: boolean; profit: number | null; floorPayout: number | null }
interface View { included: boolean; minOrders: number; skus: (Base & { floor: [number, number] | null })[] }
interface Calc { base: Base; result: { price: number; payout: [number, number]; profit: [number, number]; now: number; floor: [number, number]; ordersNeeded: [number, number] | null } | null }

const rs = (n: number) => `${n < 0 ? '−' : ''}₹${Math.abs(n).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const span = ([a, b]: [number, number]) => (rs(a) === rs(b) ? rs(a) : `${rs(a)} to ${rs(b)}`);
const month = (p: string) => new Date(`${p}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const Row = ({ label, value, strong, tone }: { label: string; value: string; strong?: boolean; tone?: string }) => (
  <div className={`flex justify-between gap-3 py-1 ${strong ? 'border-t border-ink/10 font-semibold' : ''}`}><span className={strong ? '' : 'text-ink-2'}>{label}</span><span className={`shrink-0 text-right tabular-nums ${tone ?? ''}`}>{value}</span></div>
);

/** Price and profit calculator (Premium, 30 Dec 2026): advice from the client's own P&L; no price is changed. */
export function PriceCheck({ orgId }: { orgId?: string }) {
  const path = orgId ? `/ops/clients/${orgId}/price-check` : '/price-check';
  const { data, error } = useApi<View>(path);
  const [sku, setSku] = useState('');
  const [price, setPrice] = useState('');
  const [asked, setAsked] = useState<{ sku: string; price: string } | null>(null);
  const calc = useApi<Calc>(asked ? `${path}/calc?sku=${encodeURIComponent(asked.sku)}&price=${encodeURIComponent(asked.price)}` : null);
  if (error) return <p className="card p-4 text-sm text-red-700">{error}</p>;
  if (!data) return <p className="card p-4 text-sm text-ink-3">Loading prices…</p>;
  if (!data.included) return <p className="card p-4 text-sm text-ink-3">The price calculator is in the Premium plan{orgId ? '; this client\'s plan does not include it' : ''}.</p>;
  const b = data.skus.find((x) => x.sku === (sku || data.skus[0]?.sku));
  const valid = Number(price) > 0;
  const r = asked && b && asked.sku === b.sku && calc.data?.base.sku === b.sku && calc.data.result?.price === Math.round(Number(asked.price) * 100) / 100 ? calc.data.result : null;
  return (
    <section className="card space-y-4 p-4">
      <div>
        <h3 className="font-display text-lg">Price calculator (Flipkart)</h3>
        <p className="text-xs text-ink-3">From your own orders, one unit per order, before ads. It only calculates: no price is changed.</p>
      </div>
      {!b ? <p className="text-sm text-ink-3">It starts when a final Flipkart P&amp;L with at least {data.minOrders} delivered orders of a product is published.</p> : (<>
        <label className="block text-sm"><span className="text-xs text-ink-3">Product (SKU)</span>
          <select className="input mt-1 w-full" value={b.sku} onChange={(e) => { setSku(e.target.value); setPrice(''); setAsked(null); }}>
            {data.skus.map((x) => <option key={x.sku} value={x.sku}>{x.sku}</option>)}
          </select>
        </label>
        <div className="rounded-xl bg-ink/5 p-3 text-sm">
          <p className="mb-1 text-xs text-ink-3">Average per order kept by the customer, {month(b.month)} ({b.orders} orders)</p>
          <Row label="Order value" value={rs(b.value)} />
          <Row label="Flipkart fees and taxes" value={rs(-b.cut)} />
          {Math.round(b.payout - b.value + b.cut) !== 0 && <Row label="Other settlement amounts" value={rs(b.payout - b.value + b.cut)} />}
          <Row label="Cost of returns and cancellations" value={rs(-b.returnCost)} />
          <Row label="Purchase cost" value={b.cost === null ? 'Missing' : rs(-b.cost)} />
          {b.profit !== null && <Row strong label={b.costConfirmed ? 'Profit per order' : 'Profit per order (estimated)'} value={rs(b.profit)} tone={b.profit < 0 ? 'text-red-700' : 'text-emerald-800'} />}
        </div>
        {b.cost === null ? <p className="text-sm text-amber-800">Add the purchase cost of {b.item} in Reports to see the profit.</p> : (<>
          {b.floor && <p className="text-sm">No loss from an order value of <b>{rs(b.floor[1])}</b>, or a bank settlement of <b>{rs(b.floorPayout!)}</b>.</p>}
          <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (valid) setAsked({ sku: b.sku, price }); }}>
            <label className="min-w-0 flex-1 text-sm"><span className="text-xs text-ink-3">New price (₹)</span>
              <input className="input mt-1 w-full" inputMode="decimal" type="number" min="1" step="any" value={price} onChange={(e) => setPrice(e.target.value)} placeholder={String(Math.round(b.value))} /></label>
            <button className="btn-primary shrink-0" disabled={!valid}>Calculate</button>
          </form>
          {asked && calc.error && <p className="text-sm text-red-700">{calc.error}</p>}
          {r && (
            <div className="rounded-xl border border-ink/10 p-3 text-sm" aria-live="polite">
              <Row label="Bank settlement" value={span(r.payout)} />
              <Row strong label={`Profit per order at ${rs(r.price)}`} value={span(r.profit)} tone={r.profit[0] < 0 ? 'text-red-700' : 'text-emerald-800'} />
              <p className="mt-1 text-xs text-ink-2">{r.profit[1] < 0 ? 'This price makes a loss on every order.' : r.profit[0] < 0 ? 'This price can make a loss.' : r.ordersNeeded ? `For the same total profit as in ${month(b.month)} you need ${r.ordersNeeded[0] === r.ordersNeeded[1] ? r.ordersNeeded[0] : `${r.ordersNeeded[0]} to ${r.ordersNeeded[1]}`} orders (there were ${b.orders}).` : ''}</p>
              <p className="mt-1 text-xs text-ink-3">A range, because part of Flipkart&apos;s cut is fixed and part is a percentage. Flipkart&apos;s fee steps can change it.</p>
            </div>
          )}
        </>)}
      </>)}
    </section>
  );
}

/** Closed until pressed, like the other checks. */
export function PriceCheckButton({ orgId }: { orgId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <button type="button" className={open ? 'btn-primary py-1.5 text-xs' : 'btn-ghost py-1.5 text-xs'} aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? 'Hide price calculator' : 'Price calculator'}</button>
      {open && <PriceCheck orgId={orgId} />}
    </div>
  );
}
