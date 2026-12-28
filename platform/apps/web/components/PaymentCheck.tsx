'use client';
import { useEffect, useState } from 'react';
import { useApi } from './ui';

interface Unpaid { id: string; orderId: string; date: string; sku: string; qty: number; days: number; expected: number | null; due: boolean }
interface Fee { id: string; orderId: string; date: string; sku: string; charged: number; usual: number; extra: number }
interface Cut { id: string; orderId: string; date: string; sku: string; amount: number }
interface View { unpaid: Unpaid[]; fees: Fee[]; cuts: Cut[]; due: { count: number; amount: number; unpriced: number }; feeExtra: number; cutTotal: number; months: { period: string; through: string }[]; pending: boolean }

const rs = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const month = (p: string) => new Date(`${p}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const FIRST = 10;

function Orders<T extends { id: string; orderId: string; date: string; sku: string }>({ title, note, rows, right }: { title: string; note: string; rows: T[]; right: (x: T) => { main: string; sub?: string } }) {
  const [all, setAll] = useState(false);
  if (!rows.length) return null;
  return (
    <div className="space-y-1">
      <h4 className="text-sm font-semibold">{title} ({rows.length})</h4>
      <p className="text-xs text-ink-3">{note}</p>
      <ul className="divide-y divide-ink/10">
        {(all ? rows : rows.slice(0, FIRST)).map((x) => { const r = right(x); return (
          <li key={x.id} className="flex items-start justify-between gap-3 py-2 text-sm">
            <span className="min-w-0 break-words"><span className="font-medium">{x.sku}</span><span className="block break-all text-xs text-ink-3">{x.orderId} · {day(x.date)}</span></span>
            <span className="shrink-0 text-right tabular-nums">{r.main}{r.sub && <span className="block text-xs text-ink-3">{r.sub}</span>}</span>
          </li>); })}
      </ul>
      {rows.length > FIRST && <button type="button" className="btn-ghost py-1.5 text-xs" onClick={() => setAll((v) => !v)}>{all ? 'Show fewer' : `Show all ${rows.length}`}</button>}
    </div>
  );
}

/** Payment check (28 Dec 2026): delivered orders without a payment, unusual charges and cuts on cancelled orders, from saved reports. */
export function PaymentCheck({ orgId }: { orgId?: string }) {
  const path = orgId ? `/ops/clients/${orgId}/payment-check` : '/payment-check';
  const { data, error, reload } = useApi<View>(path);
  const pending = data?.pending;
  useEffect(() => { if (!pending) return; const t = setTimeout(() => { void reload(); }, 15_000); return () => clearTimeout(t); }, [pending, data, reload]);
  if (error) return <p className="card p-4 text-sm text-red-700">{error}</p>;
  if (!data) return <p className="card p-4 text-sm text-ink-3">Loading payments…</p>;
  const until = data.months.map((m) => m.through).sort().at(-1);
  const due = data.unpaid.filter((x) => x.due), wait = data.unpaid.filter((x) => !x.due);
  const any = data.unpaid.length + data.fees.length + data.cuts.length > 0;
  return (
    <section className="card space-y-4 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-display text-lg">Payment check (Flipkart)</h3>
          <p className="text-xs text-ink-3">{until ? `Orders of ${month(data.months[0].period)} to ${month(data.months.at(-1)!.period)}, payments seen until ${day(until)}. From Flipkart's own reports.` : 'Starts with your first final Flipkart P&L (after the 20th of the next month).'}</p>
        </div>
        {any && <a className="btn-ghost py-1.5 text-xs" href={`/api${path}/list.xlsx`}>Download Excel</a>}
      </div>
      {data.pending && <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">Comparing with later settlement files. Some orders below may turn out to be paid.</p>}
      {until && !any && <p className="text-sm text-emerald-800">Every delivered order has a payment, and no charge looks unusual.</p>}
      {due.length > 0 && (
        <div className="rounded-xl bg-red-50 p-3 text-sm text-red-800">
          <p className="font-medium">{due.length} delivered order{due.length > 1 ? 's' : ''} without a payment{data.due.amount > 0 ? `, about ${rs(data.due.amount)}` : ''}</p>
          {data.due.amount > 0 && data.due.unpriced > 0 && <p className="text-xs">{data.due.unpriced} of them not counted in the amount: no usual payout known.</p>}
        </div>
      )}
      <Orders title="No payment found" note="Delivered, 30 or more days since the order. Check these with Flipkart." rows={due} right={(x) => ({ main: x.expected === null ? '—' : `about ${rs(x.expected)}`, sub: `${x.days} days` })} />
      <Orders title="Charged more than usual" note="Compared with other orders of the same SKU and price. It can be a longer delivery distance or a wrong weight." rows={data.fees} right={(x) => ({ main: `${rs(x.extra)} extra`, sub: `${rs(x.charged)}, usually ${rs(x.usual)}` })} />
      <Orders title="Taken for cancelled orders" note="Flipkart took money although the order was cancelled." rows={data.cuts} right={(x) => ({ main: rs(x.amount) })} />
      <Orders title="May still come" note="Delivered, less than 30 days since the order." rows={wait} right={(x) => ({ main: x.expected === null ? '—' : `about ${rs(x.expected)}`, sub: `${x.days} days` })} />
      {!orgId && any && <p className="text-xs text-ink-3">Want us to ask Flipkart about an order? Tell your manager in Manager Chat.</p>}
    </section>
  );
}

/** Closed until pressed, like the other checks. */
export function PaymentCheckButton({ orgId }: { orgId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <button type="button" className={open ? 'btn-primary py-1.5 text-xs' : 'btn-ghost py-1.5 text-xs'} aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? 'Hide payment check' : 'Payment check'}</button>
      {open && <PaymentCheck orgId={orgId} />}
    </div>
  );
}
