'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import { dt, errText, useApi } from './ui';

interface Seen { d: string; price: number | null; rating: number | null; stock: boolean | null }
interface Row { id: string; product: string; url: string; mine: boolean; title: string | null; checkedAt: string | null; error: string | null; now: Seen | null; before: Seen[] }
interface View { included: boolean; running: boolean; max: number; rows: Row[] }
const rs = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Competitor prices (Growth+, 1 Jan 2027): public Flipkart pages read once a day, next to the client's own price. */
export function CompetitorPrices({ orgId }: { orgId?: string }) {
  const path = orgId ? `/ops/clients/${orgId}/competitor-prices` : '/competitor-prices';
  const { data, error, reload } = useApi<View>(path);
  const [msg, setMsg] = useState<{ bad: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const running = Boolean(data?.running);
  useEffect(() => { if (!running) return; const t = setInterval(() => void reload(), 15_000); return () => clearInterval(t); }, [running, reload]);
  if (error) return <p className="card p-4 text-sm text-red-700">{error}</p>;
  if (!data) return <p className="card p-4 text-sm text-ink-3">Loading competitor prices…</p>;
  if (!data.included) return <p className="card p-4 text-sm text-ink-3">Competitor price monitoring is in the Growth and Premium plans.</p>;
  async function act(what: () => Promise<{ message?: string }>, done?: string) {
    setBusy(true); setMsg(null);
    try { const r = await what(); const text = r.message ?? done; if (text) setMsg({ bad: false, text }); await reload(); return true; }
    catch (e) { setMsg({ bad: true, text: errText(e) }); return false; } finally { setBusy(false); }
  }
  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget, f = new FormData(form);
    if (await act(() => api(path, { method: 'POST', body: { product: f.get('product'), url: f.get('url'), mine: f.get('mine') === 'yes' } }), 'Added. The price shows after the next check (daily after 8 PM).')) form.reset();
  }
  const groups = [...new Set(data.rows.map((r) => r.product))];
  return (
    <section className="card space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-display text-lg">Competitor prices (Flipkart)</h3>
          <p className="text-xs text-ink-3">Read every day after 8 PM from the public product pages. Compare the same pack size.</p>
        </div>
        {orgId && data.rows.length > 0 && <button className="btn-ghost py-1.5 text-xs" disabled={busy || running} onClick={() => void act(() => api(`${path}/run`, { method: 'POST' }))}>{running ? 'Reading…' : 'Read now'}</button>}
      </div>
      {groups.map((g) => {
        const rows = data.rows.filter((r) => r.product === g);
        const mine = rows.filter((r) => r.mine && r.now?.price && r.now.stock !== false).map((r) => r.now!.price!).sort((a, b) => a - b)[0];
        return (
          <div key={g}>
            <h4 className="break-words text-sm font-semibold">{g}</h4>
            <ul className="divide-y divide-ink/10">
              {rows.map((r) => {
                const old = [...r.before].reverse().find((x) => x.price !== null)?.price, p = r.now?.price, diff = !r.mine && p && mine && r.now?.stock !== false ? p - mine : null;
                return (
                  <li key={r.id} className="flex items-start justify-between gap-3 py-2 text-sm">
                    <div className="min-w-0">
                      <a className="break-words font-medium hover:underline" href={r.url} target="_blank" rel="noreferrer noopener">{r.title ?? 'Flipkart product'}</a>
                      <p className="text-xs text-ink-3">{r.mine ? 'Your product' : 'Competitor'}{r.now?.rating ? ` · rating ${r.now.rating}` : ''}{r.now ? ` · ${r.now.d}` : ' · not read yet'}</p>
                      {r.error && r.checkedAt && <p className="text-xs text-amber-800">Not read on {dt(r.checkedAt)}{orgId ? `: ${r.error}` : ''}.</p>}
                      <button type="button" className="text-xs text-ink-3 hover:underline" disabled={busy} onClick={() => void act(() => api(`${path}/${r.id}`, { method: 'DELETE' }))}>Remove</button>
                    </div>
                    <div className="shrink-0 text-right tabular-nums">
                      <p className="font-semibold">{!r.now ? '—' : r.now.stock === false ? 'Sold out' : p ? rs(p) : '—'}</p>
                      {p && old && old !== p && r.now?.stock !== false ? <p className={`text-xs ${p < old ? 'text-red-700' : 'text-emerald-800'}`}>{p < old ? 'down' : 'up'} from {rs(old)}</p> : null}
                      {diff !== null && <p className={`text-xs ${diff < 0 ? 'text-red-700' : 'text-ink-3'}`}>{diff === 0 ? 'same as yours' : `${rs(Math.abs(diff))} ${diff < 0 ? 'cheaper' : 'more'} than yours`}</p>}
                    </div>
                  </li>);
              })}
            </ul>
          </div>);
      })}
      <form onSubmit={(e) => void add(e)} className="grid gap-2 border-t border-ink/10 pt-3 sm:grid-cols-[1fr_2fr_auto_auto] sm:items-end">
        <div><label className="label" htmlFor="cp-product">Product</label><input id="cp-product" name="product" className="input" required maxLength={100} placeholder="500ML" list="cp-products" /><datalist id="cp-products">{groups.map((g) => <option key={g} value={g} />)}</datalist></div>
        <div><label className="label" htmlFor="cp-url">Flipkart product link</label><input id="cp-url" name="url" className="input" required maxLength={2000} placeholder="https://www.flipkart.com/…/p/itm…" /></div>
        <div><label className="label" htmlFor="cp-mine">Whose</label><select id="cp-mine" name="mine" className="input"><option value="no">Competitor</option><option value="yes">My product</option></select></div>
        <button className="btn-primary" disabled={busy || data.rows.length >= data.max}>Add</button>
      </form>
      <p className="text-xs text-ink-3">{data.rows.length} of {data.max} links.</p>
      {msg && <p role="status" className={`text-xs ${msg.bad ? 'text-red-700' : 'text-emerald-800'}`}>{msg.text}</p>}
    </section>
  );
}

export function CompetitorPricesButton({ orgId }: { orgId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <button type="button" className={open ? 'btn-primary py-1.5 text-xs' : 'btn-ghost py-1.5 text-xs'} aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? 'Hide competitor prices' : 'Competitor prices'}</button>
      {open && <CompetitorPrices orgId={orgId} />}
    </div>
  );
}
