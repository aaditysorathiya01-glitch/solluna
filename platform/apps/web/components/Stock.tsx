'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
import { Empty, Modal, useApi } from './ui';

interface Item { id: string; item: string; opening: number | null; openingSetAt: string | null; balance: number; lowAt: number; low: boolean; rate: number | null; lastMoveAt: string | null; monthly: number; daysLeft: number | null; tip: number | null; fkUnits: number | null; fkSkus: number | null; fkListed: number | null; fkAt: string | null }
interface Move { id: string; item: string; sku: string; units: number; kind: 'ORDER_OUT' | 'RETURN_IN' | 'CANCEL_IN' | 'ADJUST'; note: string | null; counted: boolean; at: string }
interface Run { id: string; status: string; error: string | null; what: 'orders' | 'returns'; at: string }
interface StockView { included: boolean; paceMonths?: string[]; leadDays?: number; items: Item[]; moves: Move[]; runs: Run[] }

type Reason = 'PURCHASE' | 'OTHER_IN' | 'DAMAGED' | 'USED_OR_SALE';
const REASONS: Record<'in' | 'out', [Reason, string][]> = {
  in: [['PURCHASE', 'Purchase'], ['OTHER_IN', 'Other']],
  out: [['DAMAGED', 'Fake or damaged'], ['USED_OR_SALE', 'Used or other sale']],
};
const KIND: Record<Move['kind'], string> = { ORDER_OUT: 'Flipkart order', RETURN_IN: 'Return received', CANCEL_IN: 'Order cancelled, back in stock', ADJUST: 'Adjustment' };
const when = (s: string) => new Date(s).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/** Client stock (owner, 11 Dec 2026): opening stock once, then Flipkart orders out at 1 PM and returns in at 4 PM and 9 PM daily. */
export function StockArea({ orgId }: { orgId?: string }) {
  const base = orgId ? `/ops/clients/${orgId}/stock` : '/stock';
  const { data, error, reload } = useApi<StockView>(base);
  const [opening, setOpening] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [newItem, setNewItem] = useState('');
  const [adj, setAdj] = useState<{ item: string; qty: string; dir: 'in' | 'out'; reason: Reason; price: string; note: string } | null>(null);
  const [fill, setFill] = useState<Item | null>(null);
  const [tab, setTab] = useState<'stock' | 'history'>('stock');

  if (error) return <Empty>{error}</Empty>;
  if (!data) return <Empty>Loading stock…</Empty>;
  if (!data.included) return <Empty>Stock tracking and low stock alerts are part of the Growth and Premium plans.</Empty>;

  const pending = data.items.filter((i) => !i.openingSetAt);
  const tracked = data.items.filter((i) => i.openingSetAt);
  const low = tracked.filter((i) => i.low);
  const tips = tracked.filter((i) => i.tip !== null);
  const flipkartAt = tracked.map((i) => i.fkAt).filter((x): x is string => Boolean(x)).sort().pop();
  const atZero = (i: Item) => (i.fkUnits === null ? 0 : Math.max(0, (i.fkListed ?? 0) - (i.fkSkus ?? 0)));
  const pace = (data.paceMonths ?? []).map((p) => new Date(`${p}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'short', timeZone: 'UTC' })).join(' + ');
  const lastOrders = data.runs.find((r) => r.what === 'orders' && r.status === 'DONE');
  const lastReturns = data.runs.find((r) => r.what === 'returns' && r.status === 'DONE');

  async function act(fn: () => Promise<unknown>, ok: string) {
    setBusy(true); setMsg(null);
    try { await fn(); setMsg(ok); await reload(); } catch (e) { setMsg((e as Error).message); } finally { setBusy(false); }
  }
  const saveOpening = () => {
    const items = Object.entries(opening).filter(([, v]) => v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) >= 0).map(([item, v]) => ({ item, opening: Math.round(Number(v)) }));
    if (!items.length) { setMsg('Enter the stock you have for at least one item.'); return; }
    void act(() => api(`${base}/opening`, { method: 'POST', body: { items } }).then(() => setOpening({})), `Opening stock saved for ${items.length} item${items.length > 1 ? 's' : ''}.`);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl">Stock</h1>
          <p className="mt-1 max-w-2xl text-sm text-ink-3">Updated every day from Flipkart: orders ready to dispatch are taken out at 1 PM, and returns handed over to you, plus orders cancelled before dispatch, are added back at 4 PM and 9 PM.</p>
        </div>
        <div className="text-right text-xs text-ink-3">
          <p>Orders checked: {lastOrders ? when(lastOrders.at) : 'not yet'}</p>
          <p>Returns checked: {lastReturns ? when(lastReturns.at) : 'not yet'}</p>
          {flipkartAt && <p>Flipkart stock checked: {when(flipkartAt)}</p>}
        </div>
      </div>

      {msg && <p className="card p-3 text-sm">{msg}</p>}

      {low.length > 0 && (
        <section className="card border-l-4 border-l-red-500 p-4">
          <p className="font-medium">Low stock: {low.length} item{low.length > 1 ? 's' : ''}</p>
          <p className="mt-1 text-sm text-ink-2">{low.map((i) => `${i.item} (${i.balance})`).join(' · ')}</p>
        </section>
      )}

      {pending.length > 0 && (
        <section className="card p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-xl">Enter your opening stock</h2>
            <button className="btn-primary" disabled={busy} onClick={saveOpening}>{busy ? 'Saving…' : 'Save opening stock'}</button>
          </div>
          <p className="mt-1 text-sm text-ink-3">One time only. Count the units you have in hand right now (single pieces, not packs). After this, SOLLUNA keeps the balance from Flipkart orders and returns.</p>
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            {pending.map((i) => (
              <label key={i.id} className="flex items-center justify-between gap-3 rounded-lg border border-ink/10 px-3 py-2">
                <span className="text-sm font-medium">{i.item}</span>
                <input inputMode="numeric" className="input w-28 text-right" placeholder="Units" value={opening[i.item] ?? ''} onChange={(e) => setOpening({ ...opening, [i.item]: e.target.value.replace(/[^\d]/g, '') })} />
              </label>
            ))}
          </div>
          <div className="sticky bottom-0 z-10 -mx-5 mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-ink/10 bg-white px-5 py-3 shadow-[0_-6px_16px_rgba(0,0,0,0.06)]">
            <span className="text-sm text-ink-3">{Object.values(opening).filter((v) => v !== '').length} of {pending.length} items filled</span>
            <button className="btn-primary" disabled={busy} onClick={saveOpening}>{busy ? 'Saving…' : 'Save opening stock'}</button>
          </div>
        </section>
      )}

      <div className="flex gap-2">
        {(['stock', 'history'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={`rounded-full px-4 py-1.5 text-sm font-medium ${tab === t ? 'bg-ink text-white' : 'bg-ivory text-ink-2'}`}>{t === 'stock' ? `Stock balance (${tracked.length})` : 'History'}</button>
        ))}
      </div>

      {fill && (
        <Modal title={`Fill ${fill.item} on Flipkart`} onClose={() => setFill(null)}>
          <p className="text-sm">{atZero(fill)} SKU{atZero(fill) === 1 ? ' is' : 's are'} at 0 on Flipkart. Each single SKU at 0 gets {fill.balance}, multi packs as many as can be made from your {fill.balance} units. SKUs already on sale stay as they are.</p>
          <p className="mt-2 text-xs text-ink-3">All SKUs of an item sell from the same units. The result comes in Manager Chat.</p>
          <div className="mt-4 flex justify-end gap-2">
            <button className="btn-ghost" disabled={busy} onClick={() => setFill(null)}>Cancel</button>
            <button className="btn-primary" disabled={busy} onClick={() => { const i = fill; setFill(null); void act(() => api(`/stock/items/${i.id}/flipkart-fill`, { method: 'POST' }), `Updating ${i.item} on Flipkart. The result comes in Manager Chat.`); }}>Yes, update</button>
          </div>
        </Modal>
      )}

      {tab === 'stock' && (
        tracked.length === 0 ? <Empty>Enter the opening stock above to start tracking.</Empty> : (<>
          {pace && (
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 text-sm text-ink-2">
              <p>Days left use your average sale of {pace}. It updates every month.</p>
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2">New stock arrives in
                  <input key={data.leadDays} type="number" min={7} max={90} className="input w-20 text-right" defaultValue={data.leadDays ?? 7} onBlur={(e) => { const v = Math.round(Number(e.target.value)); if (v === data.leadDays) return; if (!(v >= 7 && v <= 90)) { e.target.value = String(data.leadDays ?? 7); setMsg('Use 7 to 90 days for new stock to arrive.'); return; } void act(() => api(`${base}/settings`, { method: 'PATCH', body: { leadDays: v } }), `Recommended alerts now allow ${v} days for new stock.`); }} />
                  days
                </label>
                {tips.length > 1 && <button className="btn-ghost py-1.5 text-xs" disabled={busy} onClick={() => void act(() => api(`${base}/use-recommended`, { method: 'POST' }), `Recommended alert set for ${tips.length} items.`)}>Use all {tips.length} recommended alerts</button>}
              </div>
            </div>
          )}
          <div className="card overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase text-ink-3"><tr><th className="sticky left-0 bg-white p-3">Item</th><th className="p-3 text-right">In stock</th><th className="p-3 text-right">On Flipkart</th><th className="p-3 text-right">Days left</th><th className="p-3 text-right">Alert at</th><th className="p-3 text-right">Rate</th><th className="p-3 text-right">Total</th><th className="p-3" /></tr></thead>
              <tbody>
                {tracked.map((i) => (
                  <tr key={i.id} className="border-t border-ink/5">
                    <td className="sticky left-0 max-w-[8.5rem] bg-white p-3 font-medium sm:max-w-none">{i.item}</td>
                    <td className={`p-3 text-right font-display text-lg ${i.balance <= 0 ? 'text-red-600' : i.low ? 'text-amber-600' : ''}`}>{i.balance}</td>
                    <td className="whitespace-nowrap p-3 text-right" data-flipkart={i.item}>
                      {i.fkUnits === null || i.fkListed === null ? <span className="text-xs text-ink-3">—</span> : i.fkListed === 0 ? <span className="text-xs text-ink-3">No active SKU</span> : (<>
                        <span className={i.fkSkus === 0 && i.balance > 0 ? 'font-semibold text-red-700' : ''}>{i.fkSkus === 0 ? 'At 0' : i.fkSkus === i.fkListed ? 'On sale' : `${i.fkSkus} of ${i.fkListed} on sale`}</span>
                        <span className="block text-xs text-ink-3">{i.fkSkus === i.fkListed || i.fkSkus === 0 ? `${i.fkListed} SKU${i.fkListed === 1 ? '' : 's'}` : `${atZero(i)} SKU${atZero(i) === 1 ? '' : 's'} at 0`}</span>
                        {!orgId && atZero(i) > 0 && i.balance > 0 && (i.daysLeft === null || i.daysLeft > 2) && <button className="py-1 text-xs font-semibold text-sun-3 underline underline-offset-2" disabled={busy} onClick={() => setFill(i)}>Fill on Flipkart</button>}
                      </>)}
                    </td>
                    <td className="whitespace-nowrap p-3 text-right" title={i.monthly ? `Sells about ${i.monthly} a month (${pace})` : undefined}>{i.daysLeft === null ? <span className="text-xs text-ink-3">No sale</span> : <span className={i.daysLeft < (data.leadDays ?? 7) ? 'font-semibold text-red-700' : ''}>{i.daysLeft > 365 ? '365+' : i.daysLeft} day{i.daysLeft === 1 ? '' : 's'}</span>}</td>
                    <td className="p-3 text-right">
                      <input key={i.lowAt} aria-label={`Alert at for ${i.item}`} inputMode="numeric" className="input w-20 text-right" defaultValue={i.lowAt} onBlur={(e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v >= 0 && v !== i.lowAt) void act(() => api(`${base}/items/${i.id}`, { method: 'PATCH', body: { lowAt: Math.round(v) } }), `Alert level for ${i.item} saved.`); }} />
                      {i.tip !== null && (
                        <span className="mt-1 flex items-center justify-end gap-1 whitespace-nowrap text-xs text-ink-3" data-tip={i.item}>
                          Recommended <b className="text-ink">{i.tip}</b>
                          <button className="px-1.5 py-1 font-semibold text-sun-3 underline underline-offset-2" disabled={busy} aria-label={`Use ${i.tip} for ${i.item}`} onClick={() => void act(() => api(`${base}/items/${i.id}`, { method: 'PATCH', body: { tip: 'USE' } }), `Alert for ${i.item} set to ${i.tip}.`)}>Use</button>
                          <button className="px-1.5 py-1 text-base leading-none hover:text-ink" disabled={busy} aria-label={`Close the suggestion for ${i.item}`} onClick={() => void act(() => api(`${base}/items/${i.id}`, { method: 'PATCH', body: { tip: 'CLOSE' } }), `Suggestion for ${i.item} closed. It comes back only when stock runs low or the sales change.`)}>×</button>
                        </span>
                      )}
                    </td>
                    <td className="p-3 text-right">
                      <input inputMode="decimal" className="input w-24 text-right" placeholder="₹" defaultValue={i.rate ?? ''} onBlur={(e) => { const v = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(v) && v >= 0 && v !== i.rate) void act(() => api(`${base}/items/${i.id}`, { method: 'PATCH', body: { rate: v } }), `Rate for ${i.item} saved: ₹${v} per unit.`); }} />
                    </td>
                    <td className="p-3 text-right font-medium">{i.rate === null ? '—' : inr(i.balance * i.rate)}</td>
                    <td className="p-3 text-right"><button className="btn-ghost py-1 text-xs" onClick={() => setAdj({ item: i.item, qty: '', dir: 'in', reason: 'PURCHASE', price: '', note: '' })}>Adjust</button></td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-ink/15 font-semibold">
                  <td className="p-3">Total</td>
                  <td className="p-3 text-right">{tracked.reduce((a, i) => a + i.balance, 0)}</td>
                  <td className="p-3" />
                  <td className="p-3" /><td className="p-3" /><td className="p-3" />
                  <td className="p-3 text-right font-display text-lg">{inr(tracked.reduce((a, i) => a + (i.rate === null ? 0 : i.balance * i.rate), 0))}</td>
                  <td className="p-3" />
                </tr>
                {tracked.some((i) => i.rate === null) && <tr><td colSpan={7} className="px-3 pb-3 text-xs text-ink-3">Rate missing for {tracked.filter((i) => i.rate === null).map((i) => i.item).join(', ')}; not in the total. Add a Purchase with price, or the purchase cost in Reports.</td></tr>}
              </tfoot>
            </table>
          </div>
        </>)
      )}

      {tab === 'history' && (
        data.moves.length === 0 ? <Empty>No stock changes yet.</Empty> : <HistoryByDay moves={data.moves} />
      )}

      <section className="card flex flex-wrap items-center gap-2 p-4">
        <span className="text-sm text-ink-3">Item missing?</span>
        <input className="input max-w-xs" placeholder="Item name, e.g. 1L" value={newItem} onChange={(e) => setNewItem(e.target.value)} />
        <button className="btn-ghost" disabled={busy || !newItem.trim()} onClick={() => act(() => api(`${base}/items`, { method: 'POST', body: { item: newItem } }).then(() => setNewItem('')), 'Item added. Enter its opening stock above.')}>Add item</button>
      </section>

      {adj && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4" onClick={() => setAdj(null)}>
          <div className="card w-full max-w-sm space-y-3 p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-display text-xl">Adjust {adj.item}</h3>
            <label className="block text-sm font-medium">Quantity (single pieces)
              <input className="input mt-1" inputMode="numeric" placeholder="e.g. 50" value={adj.qty} onChange={(e) => setAdj({ ...adj, qty: e.target.value.replace(/[^\d]/g, '') })} />
            </label>
            <div className="grid grid-cols-2 gap-2">
              {(['in', 'out'] as const).map((d) => (
                <button key={d} type="button" onClick={() => setAdj({ ...adj, dir: d, reason: REASONS[d][0][0], note: '' })} className={`rounded-lg border px-3 py-2 text-sm font-semibold ${adj.dir === d ? (d === 'in' ? 'border-green-600 bg-green-50 text-green-800' : 'border-red-600 bg-red-50 text-red-700') : 'border-ink/15 text-ink-2'}`}>{d === 'in' ? 'Inward (+)' : 'Outward (−)'}</button>
              ))}
            </div>
            <div className="space-y-1.5">
              {REASONS[adj.dir].map(([k, label]) => (
                <label key={k} className="flex items-center gap-2 text-sm"><input type="radio" name="reason" checked={adj.reason === k} onChange={() => setAdj({ ...adj, reason: k })} />{label}</label>
              ))}
            </div>
            {(adj.reason === 'OTHER_IN' || adj.reason === 'USED_OR_SALE') && (
              <input className="input" placeholder={adj.reason === 'OTHER_IN' ? 'Reason, e.g. gift from supplier' : 'Reason, e.g. offline sale to shop'} value={adj.note} onChange={(e) => setAdj({ ...adj, note: e.target.value })} />
            )}
            <label className="block text-sm font-medium">{adj.reason === 'PURCHASE' ? 'Purchase price per unit (₹)' : adj.reason === 'USED_OR_SALE' ? 'Sale price / value per unit (₹)' : 'Value per unit (₹)'}
              <input className="input mt-1" inputMode="decimal" placeholder="e.g. 135" value={adj.price} onChange={(e) => setAdj({ ...adj, price: e.target.value.replace(/[^\d.]/g, '') })} />
            </label>
            <div className="flex justify-end gap-2">
              <button className="btn-ghost" onClick={() => setAdj(null)}>Cancel</button>
              <button className="btn-primary" disabled={busy || !Number(adj.qty) || ((adj.reason === 'OTHER_IN' || adj.reason === 'USED_OR_SALE') && adj.note.trim().length < 2)} onClick={() => act(() => api(`${base}/adjust`, { method: 'POST', body: { item: adj.item, qty: Number(adj.qty), reason: adj.reason, note: adj.note.trim() || undefined, price: adj.price !== '' && Number.isFinite(Number(adj.price)) ? Number(adj.price) : undefined } }).then(() => setAdj(null)), `${adj.dir === 'in' ? 'Added' : 'Taken out'} ${adj.qty} × ${adj.item}.`)}>Save</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const istDay = (iso: string) => new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(0, 10);
const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const signed = (n: number) => (n > 0 ? `+${n}` : n === 0 ? '—' : String(n));

function HistoryByDay({ moves }: { moves: Move[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const days = new Map<string, Move[]>();
  for (const m of moves) { const d = istDay(m.at); days.set(d, [...(days.get(d) ?? []), m]); }
  const list = [...days.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  return (
    <div className="space-y-4">
      {list.map(([day, ms]) => {
        const rows = new Map<string, { out: number; inn: number; can: number; adj: number; skipped: number }>();
        for (const m of ms) {
          const r = rows.get(m.item) ?? { out: 0, inn: 0, can: 0, adj: 0, skipped: 0 };
          if (!m.counted) r.skipped += Math.abs(m.units);
          else if (m.kind === 'ORDER_OUT') r.out += m.units;
          else if (m.kind === 'RETURN_IN') r.inn += m.units;
          else if (m.kind === 'CANCEL_IN') r.can += m.units;
          else r.adj += m.units;
          rows.set(m.item, r);
        }
        const items = [...rows.entries()].filter(([, r]) => r.out || r.inn || r.can || r.adj).sort((a, b) => a[0].localeCompare(b[0]));
        if (!items.length) return null;
        const tot = items.reduce((a, [, r]) => ({ out: a.out + r.out, inn: a.inn + r.inn, can: a.can + r.can, adj: a.adj + r.adj }), { out: 0, inn: 0, can: 0, adj: 0 });
        return (
          <section key={day} className="card overflow-x-auto">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ink/10 p-3">
              <h3 className="font-display text-lg">{dayLabel(day)}</h3>
              <button className="btn-ghost py-1 text-xs" onClick={() => setOpen(open === day ? null : day)}>{open === day ? 'Hide orders and returns' : `Show ${ms.length} entries`}</button>
            </div>
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase text-ink-3"><tr><th className="p-3">Item</th><th className="p-3 text-right">Orders out</th><th className="p-3 text-right">Returns in</th><th className="p-3 text-right">Cancelled in</th><th className="p-3 text-right">Adjusted</th><th className="p-3 text-right">Net</th></tr></thead>
              <tbody>
                {items.map(([item, r]) => (
                  <tr key={item} className="border-t border-ink/5">
                    <td className="p-3 font-medium">{item}{r.skipped > 0 && <span className="block text-xs font-normal text-ink-3">{r.skipped} not counted (before opening stock)</span>}</td>
                    <td className="p-3 text-right text-red-600">{signed(r.out)}</td>
                    <td className="p-3 text-right text-green-700">{signed(r.inn)}</td>
                    <td className="p-3 text-right text-green-700">{signed(r.can)}</td>
                    <td className="p-3 text-right">{signed(r.adj)}</td>
                    <td className={`p-3 text-right font-semibold ${r.out + r.inn + r.can + r.adj < 0 ? 'text-red-600' : 'text-green-700'}`}>{signed(r.out + r.inn + r.can + r.adj)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-ink/15 font-semibold">
                  <td className="p-3">Total</td>
                  <td className="p-3 text-right text-red-600">{signed(tot.out)}</td>
                  <td className="p-3 text-right text-green-700">{signed(tot.inn)}</td>
                  <td className="p-3 text-right text-green-700">{signed(tot.can)}</td>
                  <td className="p-3 text-right">{signed(tot.adj)}</td>
                  <td className="p-3 text-right font-display text-lg">{signed(tot.out + tot.inn + tot.can + tot.adj)}</td>
                </tr>
              </tfoot>
            </table>
            {open === day && (
              <table className="w-full border-t border-ink/10 bg-ivory/50 text-xs">
                <thead className="text-left uppercase text-ink-3"><tr><th className="p-2 pl-3">Time</th><th className="p-2">Item</th><th className="p-2">What</th><th className="p-2 pr-3 text-right">Units</th></tr></thead>
                <tbody>
                  {ms.map((m) => (
                    <tr key={m.id} className="border-t border-ink/5">
                      <td className="whitespace-nowrap p-2 pl-3 text-ink-3">{new Date(m.at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })}</td>
                      <td className="p-2">{m.item}{m.sku && <span className="block text-ink-3">SKU {m.sku}</span>}</td>
                      <td className="p-2">{KIND[m.kind]}{m.note && <span className="block text-ink-3">{m.note}</span>}{!m.counted && <span className="block text-ink-3">Not counted</span>}</td>
                      <td className={`p-2 pr-3 text-right font-medium ${!m.counted ? 'text-ink-3 line-through' : m.units < 0 ? 'text-red-600' : 'text-green-700'}`}>{m.units > 0 ? `+${m.units}` : m.units}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        );
      })}
    </div>
  );
}
