'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { Empty, useApi } from './ui';

interface Item { id: string; item: string; opening: number | null; openingSetAt: string | null; balance: number; lowAt: number; low: boolean; lastMoveAt: string | null }
interface Move { id: string; item: string; sku: string; units: number; kind: 'ORDER_OUT' | 'RETURN_IN' | 'ADJUST'; note: string | null; counted: boolean; at: string }
interface Run { id: string; status: string; error: string | null; what: 'orders' | 'returns'; at: string }
interface StockView { included: boolean; items: Item[]; moves: Move[]; runs: Run[] }

const KIND: Record<Move['kind'], string> = { ORDER_OUT: 'Flipkart order', RETURN_IN: 'Return received', ADJUST: 'Adjustment' };
const when = (s: string) => new Date(s).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/** Client stock (owner, 11 Dec 2026): opening stock once, then Flipkart orders out at 1 PM and returns in at 4 PM daily. */
export function StockArea({ orgId }: { orgId?: string }) {
  const base = orgId ? `/ops/clients/${orgId}/stock` : '/stock';
  const { data, error, reload } = useApi<StockView>(base);
  const [opening, setOpening] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [newItem, setNewItem] = useState('');
  const [adj, setAdj] = useState<{ item: string; units: string; note: string } | null>(null);
  const [tab, setTab] = useState<'stock' | 'history'>('stock');

  if (error) return <Empty>{error}</Empty>;
  if (!data) return <Empty>Loading stock…</Empty>;
  if (!data.included) return <Empty>Stock tracking and low stock alerts are part of the Growth and Premium plans.</Empty>;

  const pending = data.items.filter((i) => !i.openingSetAt);
  const tracked = data.items.filter((i) => i.openingSetAt);
  const low = tracked.filter((i) => i.low);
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
          <p className="mt-1 max-w-2xl text-sm text-ink-3">Updated every day from Flipkart: orders ready to dispatch are taken out at 1 PM, and returns handed over to you are added back at 4 PM.</p>
        </div>
        <div className="text-right text-xs text-ink-3">
          <p>Orders checked: {lastOrders ? when(lastOrders.at) : 'not yet'}</p>
          <p>Returns checked: {lastReturns ? when(lastReturns.at) : 'not yet'}</p>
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
          <h2 className="font-display text-xl">Enter your opening stock</h2>
          <p className="mt-1 text-sm text-ink-3">One time only. Count the units you have in hand right now (single pieces, not packs). After this, SOLLUNA keeps the balance from Flipkart orders and returns.</p>
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            {pending.map((i) => (
              <label key={i.id} className="flex items-center justify-between gap-3 rounded-lg border border-ink/10 px-3 py-2">
                <span className="text-sm font-medium">{i.item}</span>
                <input inputMode="numeric" className="input w-28 text-right" placeholder="Units" value={opening[i.item] ?? ''} onChange={(e) => setOpening({ ...opening, [i.item]: e.target.value.replace(/[^\d]/g, '') })} />
              </label>
            ))}
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <button className="btn" disabled={busy} onClick={saveOpening}>Save opening stock</button>
          </div>
        </section>
      )}

      <div className="flex gap-2">
        {(['stock', 'history'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={`rounded-full px-4 py-1.5 text-sm font-medium ${tab === t ? 'bg-ink text-white' : 'bg-ivory text-ink-2'}`}>{t === 'stock' ? `Stock balance (${tracked.length})` : 'History'}</button>
        ))}
      </div>

      {tab === 'stock' && (
        tracked.length === 0 ? <Empty>Enter the opening stock above to start tracking.</Empty> : (
          <div className="card overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase text-ink-3"><tr><th className="p-3">Item</th><th className="p-3 text-right">Opening</th><th className="p-3 text-right">In stock</th><th className="p-3 text-right">Alert at</th><th className="p-3" /></tr></thead>
              <tbody>
                {tracked.map((i) => (
                  <tr key={i.id} className="border-t border-ink/5">
                    <td className="p-3 font-medium">{i.item}</td>
                    <td className="p-3 text-right text-ink-3">{i.opening}</td>
                    <td className={`p-3 text-right font-display text-lg ${i.balance <= 0 ? 'text-red-600' : i.low ? 'text-amber-600' : ''}`}>{i.balance}</td>
                    <td className="p-3 text-right">
                      <input inputMode="numeric" className="input w-20 text-right" defaultValue={i.lowAt} onBlur={(e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v >= 0 && v !== i.lowAt) void act(() => api(`${base}/items/${i.id}`, { method: 'PATCH', body: { lowAt: Math.round(v) } }), `Alert level for ${i.item} saved.`); }} />
                    </td>
                    <td className="p-3 text-right"><button className="btn-ghost py-1 text-xs" onClick={() => setAdj({ item: i.item, units: '', note: '' })}>Adjust</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      )}

      {tab === 'history' && (
        data.moves.length === 0 ? <Empty>No stock changes yet.</Empty> : (
          <div className="card overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase text-ink-3"><tr><th className="p-3">When</th><th className="p-3">Item</th><th className="p-3">What</th><th className="p-3 text-right">Units</th></tr></thead>
              <tbody>
                {data.moves.map((m) => (
                  <tr key={m.id} className="border-t border-ink/5">
                    <td className="whitespace-nowrap p-3 text-ink-3">{when(m.at)}</td>
                    <td className="p-3">{m.item}{m.sku && <span className="block text-xs text-ink-3">SKU {m.sku}</span>}</td>
                    <td className="p-3">{KIND[m.kind]}{m.note && <span className="block text-xs text-ink-3">{m.note}</span>}{!m.counted && <span className="block text-xs text-ink-3">Before opening stock, not counted</span>}</td>
                    <td className={`p-3 text-right font-medium ${m.units < 0 ? 'text-red-600' : 'text-green-700'}`}>{m.units > 0 ? `+${m.units}` : m.units}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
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
            <p className="text-xs text-ink-3">Use + for new stock received, − for damaged or lost units.</p>
            <input className="input" inputMode="numeric" placeholder="e.g. 50 or -3" value={adj.units} onChange={(e) => setAdj({ ...adj, units: e.target.value.replace(/[^\d-]/g, '') })} />
            <input className="input" placeholder="Reason, e.g. new purchase" value={adj.note} onChange={(e) => setAdj({ ...adj, note: e.target.value })} />
            <div className="flex justify-end gap-2">
              <button className="btn-ghost" onClick={() => setAdj(null)}>Cancel</button>
              <button className="btn" disabled={busy || !Number(adj.units) || adj.note.trim().length < 2} onClick={() => act(() => api(`${base}/adjust`, { method: 'POST', body: { item: adj.item, units: Number(adj.units), note: adj.note } }).then(() => setAdj(null)), 'Stock adjusted.')}>Save</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
