'use client';
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { d, dt, errText, useApi } from './ui';
import { every } from '@/lib/every';

/** Client dashboard (owner, 23 Dec 2026). Plan and rules: docs/plans/CLIENT_DASHBOARD.md. */
export type HomeTab = 'chat' | 'listings' | 'labels' | 'stock' | 'returns' | 'reports' | 'notifications' | 'accounts' | 'billing';
interface Todo { key: string; urgent: boolean; title: string; detail: string; tab: HomeTab; action: string }
interface Month { period: string; label: string; marketplaces: string[]; orders: number; sale: number; payout: number; purchase: number; profit: number; missingCost: string[]; status: 'FINAL' | 'ESTIMATED' | 'TEMPORARY' }
interface Day { day: string; orders: number; returns: number }
interface Sell { id: string; item: string; balance: number; days: number; fkUnits: number; fkSkus: number; fkAt: string; busy: boolean }
interface Refill { id: string; item: string; balance: number; fkListed: number; fkAt: string; busy: boolean }
interface HomeData {
  sell?: Sell[];
  refill?: Refill[];
  todos: Todo[];
  labels: { enabled: boolean; time: string; markRtd: boolean; today: { state: 'RUNNING' | 'DONE' | 'DELAYED'; accepted: number; labeled: number; rtd: number } | null } | null;
  money: { months: Month[]; upcoming: { label: string; due: boolean } | null } | null;
  activity: Day[] | null;
  stock: { ready: boolean; items: number; low: { item: string; balance: number; lowAt: number }[]; lowCount: number; value: number; unpriced: number } | null;
  spf: { approved: number; recovered: number; processing: number; rejected: number } | null;
  tickets: { open: number; total: number; news?: number } | null;
  listings: { checkedAt: string | null; issues: number } | null;
  updates: { id: string; title: string; at: string; unread: boolean }[];
}
export interface HomeManager { name: string; lastMessage: { body: string; at: string } | null }

/** Chart colours: brand blue and gold, checked for colour-blind separation and contrast on white. */
const BLUE = '#4562B8', GOLD = '#B8860B';
const rs = (n: number) => `${n < 0 ? '−' : ''}₹${Math.abs(Math.round(n)).toLocaleString('en-IN')}`;
const short = (n: number) => { const a = Math.abs(n), s = n < 0 ? '−₹' : '₹'; return a >= 100_000 ? `${s}${(a / 100_000).toFixed(a >= 1_000_000 ? 0 : 1)}L` : a >= 1000 ? `${s}${(a / 1000).toFixed(a >= 10_000 ? 0 : 1)}K` : `${s}${Math.round(a)}`; };
const time12 = (t: string) => { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const dayName = (x: string) => new Date(`${x}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const greeting = () => { const h = new Date(Date.now() + 330 * 60_000).getUTCHours(); return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'; };

type Go = ((t: HomeTab) => void) | undefined;

export function Home({ orgId, name, manager, onGo }: { orgId?: string; name?: string; manager?: HomeManager | null; onGo?: (t: HomeTab) => void }) {
  const { data, error, reload } = useApi<HomeData>(orgId ? `/ops/clients/${orgId}/home` : '/home');
  const working = Boolean(data?.sell?.some((s) => s.busy) || data?.refill?.some((s) => s.busy));
  useEffect(() => { if (!working) return; const stop = every(() => void reload(), 20_000); return stop; }, [working, reload]);
  return (
    <div className="space-y-6" data-testid="home">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl">{greeting()}{name ? `, ${name}` : ''}</h1>
          <p className="mt-1 text-sm text-ink-3">{new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' })}</p>
        </div>
        {onGo && <button className="btn-primary" onClick={() => onGo('chat')}>{manager ? `Message ${manager.name.split(' ')[0]}` : 'Message your manager'}</button>}
      </div>
      {error && !data && <div className="card flex flex-wrap items-center justify-between gap-3 p-5 text-sm" role="alert"><span>Your dashboard could not load. {error}</span><button className="btn-ghost py-1.5 text-xs" onClick={reload}>Try again</button></div>}
      {!data && !error && <Skeleton />}
      {data && <Blocks data={data} manager={manager ?? null} go={onGo} reload={reload} />}
    </div>
  );
}

function Skeleton() {
  return (
    <div className="space-y-4" role="status" aria-label="Loading your dashboard">
      <div className="card h-28 animate-pulse bg-ivory-2/60 motion-reduce:animate-none" />
      <div className="grid gap-4 lg:grid-cols-5"><div className="card h-80 animate-pulse bg-ivory-2/60 motion-reduce:animate-none lg:col-span-3" /><div className="card h-80 animate-pulse bg-ivory-2/60 motion-reduce:animate-none lg:col-span-2" /></div>
    </div>
  );
}

function Blocks({ data, manager, go, reload }: { data: HomeData; manager: HomeManager | null; go: Go; reload: () => Promise<void> }) {
  const { labels, money, activity, stock, spf, tickets, listings, updates } = data;
  return (
    <>
      {data.sell && data.sell.length > 0 && <AlmostOut items={data.sell} act={Boolean(go)} reload={reload} />}
      {data.refill && data.refill.length > 0 && <InHandButZero items={data.refill} act={Boolean(go)} reload={reload} />}
      {(data.todos.length > 0 || !data.sell?.length) && <Todos todos={data.todos} go={go} />}
      <div className="grid items-start gap-4 lg:grid-cols-5">
        {/* On a phone the two columns fold into one list: labels, money, orders, stock, claims. */}
        <div className="contents min-w-0 lg:col-span-3 lg:block lg:space-y-4">
          {money && <div className="order-2 min-w-0"><Money money={money} go={go} /></div>}
          {activity && activity.length > 0 && <div className="order-3 min-w-0"><Activity days={activity} go={go} /></div>}
        </div>
        <div className="contents min-w-0 lg:col-span-2 lg:block lg:space-y-4">
          {labels && <div className="order-1 min-w-0"><Labels labels={labels} go={go} /></div>}
          {stock && <div className="order-4 min-w-0"><Stock stock={stock} go={go} /></div>}
          {(spf || tickets || listings) && (
            <section className="card order-5 min-w-0 divide-y divide-ink/5" aria-label="Claims, tickets and listings">
              {spf && <Line title="SPF claims" value={spf.recovered > 0 ? `${rs(spf.recovered)} recovered` : spf.processing ? `${spf.processing} in progress` : 'None in progress'} sub={spf.approved + spf.processing + spf.rejected ? `${spf.approved} approved · ${spf.processing} in progress · ${spf.rejected} not approved` : 'Damaged or wrong return? Claim it from Returns.'} go={go} tab="returns" />}
              {tickets && <Line title="Marketplace tickets" value={tickets.open ? `${tickets.open} open` : 'None open'} sub={tickets.news ? `New reply on ${tickets.news} ticket${tickets.news === 1 ? '' : 's'}.` : tickets.open ? 'We follow up and reply for you.' : 'Tell your manager about any problem.'} go={go} tab="notifications" />}
              {listings && <Line title="Listings on Flipkart" value={!listings.checkedAt ? 'Not checked yet' : listings.issues ? `${listings.issues} with a problem` : 'No problem found'} sub={listings.checkedAt ? `Checked ${dt(listings.checkedAt)}` : 'Checked every day at 7 PM.'} go={go} tab="listings" />}
            </section>
          )}
        </div>
      </div>
      <div className="grid items-start gap-4 lg:grid-cols-5">
        {go && (
          <section className="card p-5 lg:col-span-2" aria-label="Your account manager">
            <p className="label">Your account manager</p>
            {manager ? (
              <>
                <h2 className="font-display text-xl">{manager.name}</h2>
                {manager.lastMessage
                  ? <><p className="mt-2 line-clamp-3 whitespace-pre-line text-sm text-ink-2">{manager.lastMessage.body.replace(/\*\*/g, '')}</p><p className="mt-1 text-xs text-ink-3">{dt(manager.lastMessage.at)}</p></>
                  : <p className="mt-2 text-sm text-ink-3">Ask about orders, listings, payments or anything on Amazon and Flipkart.</p>}
              </>
            ) : <p className="text-sm text-ink-3">Your manager is being assigned and will message you in Manager Chat.</p>}
            <button className="btn-ghost mt-4 py-1.5 text-xs" onClick={() => go('chat')}>Open chat</button>
          </section>
        )}
        <section className={`card p-5 ${go ? 'lg:col-span-3' : 'lg:col-span-5'}`} aria-label="Latest updates">
          <Head title="Latest updates" action="All updates" go={go} tab="notifications" />
          {updates.length ? (
            <ul className="mt-2 divide-y divide-ink/5">
              {updates.map((u) => <li key={u.id} className="flex flex-wrap items-baseline justify-between gap-x-4 py-2.5 text-sm"><span className={`min-w-0 ${u.unread ? 'font-semibold' : 'text-ink-2'}`}>{u.title}{u.unread && <span className="sr-only"> (new)</span>}</span><span className="text-xs text-ink-3">{dt(u.at)}</span></li>)}
            </ul>
          ) : <p className="mt-2 text-sm text-ink-3">Updates on your orders, claims and listings appear here.</p>}
        </section>
      </div>
    </>
  );
}

function Head({ title, action, go, tab }: { title: string; action: string; go: Go; tab: HomeTab }) {
  return <div className="flex items-baseline justify-between gap-3"><h2 className="font-display text-xl">{title}</h2>{go && <button className="shrink-0 py-1 text-xs font-semibold text-sun-3 underline-offset-4 hover:underline" onClick={() => go(tab)}>{action}</button>}</div>;
}

function Line({ title, value, sub, go, tab }: { title: string; value: string; sub: string; go: Go; tab: HomeTab }) {
  const body = <><span className="flex flex-wrap items-baseline justify-between gap-x-3"><span className="text-sm text-ink-2">{title}</span><span className="text-sm font-semibold">{value}</span></span><span className="mt-0.5 block text-xs text-ink-3">{sub}</span></>;
  return go ? <button className="block w-full px-5 py-3.5 text-left first:rounded-t-2xl last:rounded-b-2xl hover:bg-ivory" onClick={() => go(tab)}>{body}</button> : <div className="px-5 py-3.5">{body}</div>;
}

/** Several items at once (1 Jan 2027): tick them, choose the stock Flipkart should show, confirm once. More than is in hand is allowed (owner), with a warning. */
const MAX_UNITS = 100_000;
function useBulk(items: { id: string; item: string; balance: number; busy: boolean }[], start: (i: { balance: number }) => number, reload: () => Promise<void>) {
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [same, setSame] = useState('');
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const free = items.filter((i) => !i.busy), on = free.filter((i) => picked[i.id] !== undefined), hand = (i: { balance: number }) => Math.max(0, i.balance);
  const wrong = (i: { id: string; balance: number }) => !/^\d+$/.test(picked[i.id] ?? '') || Number(picked[i.id]) > MAX_UNITS;
  const above = (i: { id: string; balance: number }) => !wrong(i) && Number(picked[i.id]) > hand(i);
  const change = (p: Record<string, string>) => { setPicked(p); setSure(false); setErr(null); };
  return {
    picked, on, free, same, sure, busy, err, hand, wrong, above, setSure,
    over: on.filter(above),
    bad: on.filter(wrong),
    set: (id: string, v: string) => change({ ...picked, [id]: v }),
    toggle: (i: { id: string; balance: number }) => { const p = { ...picked }; if (p[i.id] === undefined) p[i.id] = String(start(i)); else delete p[i.id]; change(p); },
    toggleAll: () => change(on.length === free.length ? {} : Object.fromEntries(free.map((i) => [i.id, picked[i.id] ?? String(start(i))]))),
    clear: () => { change({}); setSame(''); },
    sameForAll: (v: string) => { setSame(v); if (/^\d+$/.test(v)) change({ ...picked, ...Object.fromEntries(on.map((i) => [i.id, v])) }); },
    send: async () => {
      setBusy(true); setErr(null);
      try { await api('/stock/flipkart-bulk', { method: 'POST', body: { items: on.map((i) => ({ id: i.id, units: Number(picked[i.id]) })) } }); setPicked({}); setSame(''); setSure(false); await reload(); } catch (e) { setErr(errText(e)); setSure(false); } finally { setBusy(false); }
    },
  };
}
type Bulk = ReturnType<typeof useBulk>;

function BulkAll({ b, onAll }: { b: Bulk; onAll?: () => void }) {
  if (b.free.length < 2) return null;
  return (
    <label className="flex cursor-pointer items-center gap-3 border-b border-ink/5 px-5 py-2.5 text-xs font-semibold text-ink-2">
      <input type="checkbox" className="h-4 w-4 accent-ink" checked={b.on.length === b.free.length} disabled={b.busy} ref={(e) => { if (e) e.indeterminate = b.on.length > 0 && b.on.length < b.free.length; }} onChange={() => { onAll?.(); b.toggleAll(); }} />
      Select all {b.free.length} items{b.on.length > 0 ? ` (${b.on.length} selected)` : ' to update them together'}
    </label>
  );
}
function BulkTick({ b, i }: { b: Bulk; i: { id: string; item: string; balance: number; busy: boolean } }) {
  if (i.busy || b.free.length < 2) return null;
  return <input type="checkbox" className="h-4 w-4 shrink-0 accent-ink" aria-label={`Select ${i.item}`} checked={b.picked[i.id] !== undefined} disabled={b.busy} onChange={() => b.toggle(i)} />;
}
function BulkUnits({ b, i }: { b: Bulk; i: { id: string; item: string; balance: number } }) {
  const bad = b.wrong(i);
  return (
    <label className="text-xs text-ink-3">Stock on Flipkart
      <input className={`input ml-2 inline-block w-24 py-1.5 text-right ${bad ? 'border-red-400' : ''}`} inputMode="numeric" aria-label={`Stock on Flipkart for ${i.item}`} aria-invalid={bad} disabled={b.busy} value={b.picked[i.id] ?? ''} onChange={(e) => b.set(i.id, e.target.value.trim())} />
      {bad && <span className="mt-1 block text-red-700">A whole number from 0 to 1,00,000</span>}
      {b.above(i) && <span className="mt-1 block text-amber-800">Only {b.hand(i)} in hand</span>}
    </label>
  );
}
function BulkBar({ b }: { b: Bulk }) {
  const n = b.on.length, zero = b.on.filter((i) => Number(b.picked[i.id]) === 0).length;
  return (
    <>
      {n > 0 && (
        <div className="sticky bottom-0 border-t border-ink/10 bg-ivory px-5 py-3 text-sm" data-testid="bulk-bar">
          {b.sure ? (
            <>
              <p>Update {n} item{n === 1 ? '' : 's'} on Flipkart now?{n > zero ? ' Each single SKU gets the number you chose, multi packs as many as can be made from it.' : ''}{zero ? ` ${zero === n ? (n === 1 ? 'It goes' : 'All of them go') : `${zero} go${zero === 1 ? 'es' : ''}`} to 0, and customers cannot order ${zero === 1 ? 'it' : 'them'} until the stock is filled again.` : ''}</p>
              {b.over.length > 0 && <p className="mt-2 font-semibold text-amber-800">More than you have in hand: {b.over.map((i) => `${i.item} (${b.hand(i)} in hand)`).join(', ')}. Flipkart can take orders you cannot ship.</p>}
              <div className="mt-3 flex flex-wrap gap-2">
                <button className="btn-primary px-4 py-1.5 text-xs" disabled={b.busy} onClick={() => void b.send()}>{b.busy ? 'Starting…' : `Yes, update ${n}`}</button>
                <button className="btn-ghost px-4 py-1.5 text-xs" disabled={b.busy} onClick={() => b.setSure(false)}>Cancel</button>
              </div>
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
              {n > 1 && <label className="text-xs text-ink-3">Same stock for all selected<input className="input ml-2 inline-block w-24 py-1.5 text-right" inputMode="numeric" placeholder="e.g. 20" value={b.same} onChange={(e) => b.sameForAll(e.target.value.trim())} /></label>}
              <div className="ml-auto flex flex-wrap gap-2">
                <button className="btn-ghost px-4 py-1.5 text-xs" onClick={b.clear}>Clear</button>
                <button className="btn-primary px-4 py-1.5 text-xs" disabled={b.bad.length > 0} onClick={() => b.setSure(true)}>Update {n} on Flipkart</button>
              </div>
            </div>
          )}
        </div>
      )}
      {b.err && <p className="px-5 py-3 text-xs text-red-700" role="alert">{b.err}</p>}
    </>
  );
}

/** About 2 days of stock or less, but Flipkart still sells it. Nothing changes on Flipkart until the client confirms here. */
function AlmostOut({ items, act, reload }: { items: Sell[]; act: boolean; reload: () => Promise<void> }) {
  const [ask, setAsk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const bulk = useBulk(items, () => 0, reload);
  const run = async (id: string, what: 'flipkart-zero' | 'flipkart-later') => {
    setBusy(true); setErr(null);
    try { await api(`/stock/items/${id}/${what}`, { method: 'POST' }); setAsk(null); await reload(); } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <section className="card overflow-hidden ring-1 ring-red-300" aria-label="Almost out, still on sale" data-testid="almost-out">
      <div className="bg-red-50 px-5 py-3 text-red-900">
        <h2 className="font-display text-xl">Almost out, but still on sale on Flipkart</h2>
        <p className="mt-0.5 text-xs">An order you cannot send gets cancelled and hurts your account. Flipkart stock checked {dt(items[0].fkAt)}.</p>
      </div>
      {act && <BulkAll b={bulk} />}
      <ul className="divide-y divide-ink/5">
        {items.map((i) => (
          <li key={i.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-5 py-3" data-item={i.item}>
            <div className="flex min-w-0 items-center gap-3">
              {act && <BulkTick b={bulk} i={i} />}
              <div className="min-w-0">
              <p className="break-words text-sm font-semibold">{i.item}</p>
              <p className="mt-0.5 text-xs text-ink-3"><span className="font-semibold text-red-700">{i.balance <= 0 ? 'Finished' : `${i.balance} left, ${i.days < 1 ? 'less than a day' : `about ${i.days} day${i.days === 1 ? '' : 's'}`}`}</span> · on sale in {i.fkSkus} SKU{i.fkSkus === 1 ? '' : 's'} on Flipkart</p>
              </div>
            </div>
            {i.busy ? <p className="text-xs font-semibold text-ink-2" role="status">Setting to 0 on Flipkart…</p> : act && (bulk.picked[i.id] !== undefined ? <BulkUnits b={bulk} i={i} /> : ask === i.id ? (
              <div className="w-full rounded-xl bg-ivory p-3 text-sm">
                <p>Set every Flipkart SKU of {i.item} to 0, multi packs included? Customers cannot order it until its stock is filled again.</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button className="btn-primary px-4 py-1.5 text-xs" disabled={busy} onClick={() => void run(i.id, 'flipkart-zero')}>{busy ? 'Starting…' : 'Yes, set to 0'}</button>
                  <button className="btn-ghost px-4 py-1.5 text-xs" disabled={busy} onClick={() => setAsk(null)}>Cancel</button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button className="btn-primary px-4 py-1.5 text-xs" disabled={busy} onClick={() => { setErr(null); setAsk(i.id); }}>Set to 0 on Flipkart</button>
                <button className="btn-ghost px-4 py-1.5 text-xs" disabled={busy} title="Hides this for 2 days, unless the item runs out" onClick={() => void run(i.id, 'flipkart-later')}>New stock is coming</button>
              </div>
            ))}
          </li>
        ))}
      </ul>
      {act && <BulkBar b={bulk} />}
      {err && <p className="px-5 pb-3 text-xs text-red-700" role="alert">{err}</p>}
    </section>
  );
}

/** Units in hand, but Flipkart shows 0 (owner, 25 Dec 2026). The bot fills it only after the client confirms here. */
function InHandButZero({ items, act, reload }: { items: Refill[]; act: boolean; reload: () => Promise<void> }) {
  const [ask, setAsk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const bulk = useBulk(items, (i) => i.balance, reload);
  const run = async (id: string, what: 'flipkart-fill' | 'flipkart-keep-zero') => {
    setBusy(true); setErr(null);
    try { await api(`/stock/items/${id}/${what}`, { method: 'POST' }); setAsk(null); await reload(); } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  return (
    <section className="card overflow-hidden ring-1 ring-sun/50" aria-label="In stock, but 0 on Flipkart" data-testid="in-hand-but-zero">
      <div className="bg-ivory px-5 py-3">
        <h2 className="font-display text-xl">In stock, but 0 on Flipkart</h2>
        <p className="mt-0.5 text-sm" lang="hi-Latn">Hamare paas yahan stock hai, par Flipkart pe 0 dikh raha hai. Kya main isse update kar doon?</p>
        <p className="mt-0.5 text-xs text-ink-3">Flipkart stock checked {dt(items[0].fkAt)}.</p>
      </div>
      {act && <BulkAll b={bulk} onAll={() => setAll(true)} />}
      <ul className="divide-y divide-ink/5">
        {(all ? items : items.slice(0, 5)).map((i) => (
          <li key={i.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-5 py-3" data-item={i.item}>
            <div className="flex min-w-0 items-center gap-3">
              {act && <BulkTick b={bulk} i={i} />}
              <div className="min-w-0">
              <p className="break-words text-sm font-semibold">{i.item}</p>
              <p className="mt-0.5 text-xs text-ink-3"><span className="font-semibold text-ink-2">{i.balance} in hand</span> · 0 on Flipkart in {i.fkListed} SKU{i.fkListed === 1 ? '' : 's'}</p>
              </div>
            </div>
            {i.busy ? <p className="text-xs font-semibold text-ink-2" role="status">Updating on Flipkart…</p> : act && (bulk.picked[i.id] !== undefined ? <BulkUnits b={bulk} i={i} /> : ask === i.id ? (
              <div className="w-full rounded-xl bg-ivory p-3 text-sm">
                <p>Fill the Flipkart stock of {i.item} from your {i.balance} units? Each single SKU gets {i.balance}, multi packs as many as can be made from them.{i.fkListed > 1 ? ' All its SKUs sell from the same units.' : ''}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button className="btn-primary px-4 py-1.5 text-xs" disabled={busy} onClick={() => void run(i.id, 'flipkart-fill')}>{busy ? 'Starting…' : 'Yes, update'}</button>
                  <button className="btn-ghost px-4 py-1.5 text-xs" disabled={busy} onClick={() => setAsk(null)}>Cancel</button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button className="btn-primary px-4 py-1.5 text-xs" disabled={busy} onClick={() => { setErr(null); setAsk(i.id); }}>Yes, update Flipkart</button>
                <button className="btn-ghost px-4 py-1.5 text-xs" disabled={busy} title="Hides this until your stock grows" onClick={() => void run(i.id, 'flipkart-keep-zero')}>Keep at 0</button>
              </div>
            ))}
          </li>
        ))}
      </ul>
      {items.length > 5 && !all && <button className="px-5 py-3 text-xs font-semibold text-sun-3 underline-offset-4 hover:underline" onClick={() => setAll(true)}>Show all {items.length} items</button>}
      {act && <BulkBar b={bulk} />}
      {err && <p className="px-5 pb-3 text-xs text-red-700" role="alert">{err}</p>}
    </section>
  );
}

function Todos({ todos, go }: { todos: Todo[]; go: Go }) {
  if (!todos.length) return <section className="card p-5" aria-label="Needs you"><h2 className="font-display text-xl">Nothing needs you right now</h2><p className="mt-1 text-sm text-ink-3">We will list it here when something does.</p></section>;
  return (
    <section className="card overflow-hidden ring-1 ring-sun/50" aria-label="Needs you">
      <h2 className="px-5 pb-2 pt-4 font-display text-xl">Needs you <span className="chip ml-1 bg-sun text-ink align-middle">{todos.length}</span></h2>
      <ul className="divide-y divide-ink/5">
        {todos.map((t) => (
          <li key={t.key} className="flex items-center justify-between gap-4 px-5 py-3" data-todo={t.key}>
            <div className="min-w-0">
              <p className="text-sm font-semibold">{t.title}{t.urgent && <span className="chip ml-2 bg-red-50 text-red-800">Urgent</span>}</p>
              <p className="mt-0.5 break-words text-xs text-ink-3">{t.detail}</p>
            </div>
            {go && <button className="btn-ghost shrink-0 px-4 py-1.5 text-xs" onClick={() => go(t.tab)}>{t.action}</button>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Labels({ labels, go }: { labels: NonNullable<HomeData['labels']>; go: Go }) {
  const t = labels.today;
  const head = !labels.enabled && !t ? 'Daily labels are off'
    : !t ? `Labels run at ${time12(labels.time)}`
      : t.state === 'DELAYED' ? 'Labels are delayed'
        : t.state === 'RUNNING' ? 'Labels are being made'
          : t.labeled ? `${t.labeled} label${t.labeled === 1 ? '' : 's'} ready` : 'No orders to label today';
  const sub = !labels.enabled && !t ? 'Turn them on to get your Flipkart labels cropped and ready every day.'
    : !t ? 'Orders are accepted and labels made by themselves.'
      : t.state === 'DELAYED' ? 'Our team is on it. Open Labels to see where it stopped.'
        : t.state === 'RUNNING' ? 'This usually takes about 10 minutes.'
          : t.labeled ? `${labels.markRtd ? `${t.rtd} marked ready to dispatch. ` : ''}Download the file from Labels.` : 'New orders are picked up at the next run.';
  return (
    <section className="rounded-2xl bg-ink p-5 text-ivory" aria-label="Today's labels">
      <p className="text-xs font-semibold uppercase tracking-wider text-ivory/70">Flipkart labels today</p>
      <h2 className="mt-1 font-display text-2xl">{head}</h2>
      <p className="mt-1 text-sm text-ivory/80">{sub}</p>
      {go && <button className="btn-gold mt-4 py-1.5 text-xs" onClick={() => go('labels')}>{!labels.enabled && !t ? 'Turn on' : 'Open labels'}</button>}
    </section>
  );
}

function Stock({ stock, go }: { stock: NonNullable<HomeData['stock']>; go: Go }) {
  return (
    <section className="card p-5" aria-label="Stock">
      <Head title="Stock" action="Open stock" go={go} tab="stock" />
      {!stock.ready ? <p className="mt-2 text-sm text-ink-3">Enter your opening stock once. After that it updates by itself from Flipkart orders and returns.</p> : (
        <>
          <p className="mt-2 text-sm text-ink-2"><span className="font-display text-2xl text-ink">{rs(stock.value)}</span> of stock in {stock.items} items</p>
          {stock.unpriced > 0 && <p className="text-xs text-ink-3">{stock.unpriced} item{stock.unpriced === 1 ? ' has' : 's have'} no purchase price and {stock.unpriced === 1 ? 'is' : 'are'} not in this value.</p>}
          {stock.low.length ? (
            <table className="mt-3 w-full text-sm">
              <thead className="text-left text-xs text-ink-3"><tr><th className="pb-1 font-medium">Running low</th><th className="pb-1 text-right font-medium">Left</th><th className="pb-1 pl-3 text-right font-medium">Alert at</th></tr></thead>
              <tbody>{stock.low.map((i) => <tr key={i.item} className="border-t border-ink/5"><td className="break-words py-1.5 pr-2">{i.item}</td><td className={`py-1.5 text-right font-semibold tabular-nums ${i.balance <= 0 ? 'text-red-700' : ''}`}>{i.balance}</td><td className="py-1.5 pl-3 text-right tabular-nums text-ink-3">{i.lowAt}</td></tr>)}</tbody>
            </table>
          ) : <p className="mt-3 text-sm text-ink-3">Every item is above its alert level.</p>}
          {stock.lowCount > stock.low.length && <p className="mt-1 text-xs text-ink-3">and {stock.lowCount - stock.low.length} more</p>}
        </>
      )}
    </section>
  );
}

const STATUS = { FINAL: ['Final', 'bg-emerald-50 text-emerald-800'], ESTIMATED: ['Estimated', 'bg-amber-50 text-amber-800'], TEMPORARY: ['Temporary', 'bg-amber-50 text-amber-800'] } as const;
const mps = (m: Month) => m.marketplaces.map((x) => (x === 'AMAZON' ? 'Amazon' : 'Flipkart')).join(' + ');

function Money({ money, go }: { money: NonNullable<HomeData['money']>; go: Go }) {
  const { months, upcoming } = money;
  const m = months[months.length - 1];
  const next = upcoming && !(m?.status === 'TEMPORARY' && m.label === upcoming.label) && <p className="text-xs text-ink-3">{upcoming.label}: {upcoming.due ? 'the final report is being prepared.' : 'the final report comes after the 20th, when the marketplaces settle the month.'}</p>;
  if (!m) return <section className="card space-y-2 p-5" aria-label="Sale and profit"><h2 className="font-display text-xl">Sale and profit</h2><p className="text-sm text-ink-3">Your profit for each month appears here after the 20th of the next month, when the marketplaces have settled its orders.</p></section>;
  const before = months[months.length - 2];
  // Compared only when both months are final and cover the same marketplaces.
  const cmp = before && before.marketplaces.join() === m.marketplaces.join() && m.status === 'FINAL' && before.status === 'FINAL' ? m.profit - before.profit : null;
  const [tag, tone] = STATUS[m.status];
  return (
    <section className="card p-5" aria-label="Sale and profit">
      <Head title="Sale and profit" action="Full report" go={go} tab="reports" />
      <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-ink-3">{m.label} · {mps(m)} · {m.orders.toLocaleString('en-IN')} orders <span className={`chip ${tone}`}>{tag}</span></p>
      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3">
        <div className="col-span-2 sm:col-span-1"><dt className="text-xs text-ink-3">{m.status === 'FINAL' ? 'Profit' : 'Profit (estimate)'}</dt><dd className={`font-display text-3xl ${m.profit < 0 ? 'text-red-700' : ''}`}>{rs(m.profit)}</dd>{cmp !== null && <dd className="text-xs text-ink-3">{rs(Math.abs(cmp))} {cmp >= 0 ? 'more' : 'less'} than {before.label.split(' ')[0]}</dd>}</div>
        <div><dt className="text-xs text-ink-3">Sale</dt><dd className="font-display text-xl sm:mt-2">{rs(m.sale)}</dd></div>
        <div><dt className="text-xs text-ink-3">After fees and returns</dt><dd className="font-display text-xl sm:mt-2">{rs(m.payout)}</dd></div>
      </dl>
      {m.status !== 'FINAL' && <p className="mt-3 rounded-lg bg-amber-50 p-2.5 text-xs text-amber-900">{m.status === 'TEMPORARY' ? `From Flipkart’s early report. ${upcoming?.due ? 'The final report is being prepared.' : 'The final figures come after the 20th.'}` : m.missingCost.length ? `Purchase price is missing for ${m.missingCost.length} item${m.missingCost.length === 1 ? '' : 's'}, so the real profit is lower.` : 'Some purchase prices or settlements are not confirmed yet.'}</p>}
      {months.length > 1 && <ProfitChart months={months} />}
      {next && <div className="mt-3">{next}</div>}
    </section>
  );
}

function ProfitChart({ months }: { months: Month[] }) {
  const [on, setOn] = useState<number | null>(null);
  const top = Math.max(0, ...months.map((m) => m.profit)), bottom = Math.min(0, ...months.map((m) => m.profit));
  const H = 110, span = top - bottom || 1, up = (top / span) * H, down = H - up;
  const s = on === null ? null : months[on];
  // Lighter bars only mean something next to final ones.
  const unsure = months.filter((m) => m.status !== 'FINAL').length, mixed = unsure > 0 && unsure < months.length;
  return (
    <figure className="mt-5">
      <figcaption className="flex min-h-[2rem] flex-wrap items-end justify-between gap-x-3 text-xs text-ink-3"><span className="font-semibold text-ink-2">Profit by month</span><span aria-live="polite">{s ? `${s.label}: ${rs(s.profit)} profit on ${rs(s.sale)} sale` : ''}</span></figcaption>
      <div className="mt-1 flex" onMouseLeave={() => setOn(null)}>
        {months.map((m, i) => {
          const h = Math.max(2, (Math.abs(m.profit) / span) * H), neg = m.profit < 0;
          return (
            <button key={m.period} type="button" className={`min-w-0 flex-1 rounded-lg pb-1 ${on === i ? 'bg-ivory' : ''}`} onMouseEnter={() => setOn(i)} onFocus={() => setOn(i)} onClick={() => setOn(i)} aria-label={`${m.label}: ${rs(m.profit)} profit, ${STATUS[m.status][0].toLowerCase()}`}>
              <span className="flex flex-col items-center justify-end" style={{ height: up + 18 }}>{!neg && <><span className="text-[11px] tabular-nums text-ink-2">{short(m.profit)}</span><span className="w-6 rounded-t" style={{ height: h, background: BLUE, opacity: mixed && m.status !== 'FINAL' ? 0.5 : 1 }} /></>}</span>
              <span className="block h-px bg-ink/20" />
              {bottom < 0 && <span className="flex flex-col items-center" style={{ height: down + 18 }}>{neg && <><span className="w-6 rounded-b" style={{ height: h, background: BLUE, opacity: mixed && m.status !== 'FINAL' ? 0.5 : 1 }} /><span className="text-[11px] tabular-nums text-ink-2">{short(m.profit)}</span></>}</span>}
              <span className="mt-1 block text-[11px] text-ink-3">{m.label.slice(0, 3)}</span>
            </button>
          );
        })}
      </div>
      {unsure > 0 && <p className="mt-1 text-[11px] text-ink-3">{mixed ? 'Lighter bars are estimates.' : 'All of these are estimates until every purchase price is confirmed.'}</p>}
    </figure>
  );
}

function Activity({ days, go }: { days: Day[]; go: Go }) {
  const [on, setOn] = useState<number | null>(null);
  const max = Math.max(1, ...days.flatMap((x) => [x.orders, x.returns]));
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000].find((x) => max / x <= 3) ?? 10_000;
  const top = Math.ceil(max / step) * step, H = 120;
  const ticks = Array.from({ length: top / step + 1 }, (_, i) => i * step);
  const sum = days.reduce((a, x) => ({ o: a.o + x.orders, r: a.r + x.returns }), { o: 0, r: 0 });
  const s = on === null ? null : days[on];
  return (
    <section className="card p-5" aria-label="Orders and returns">
      <Head title="Orders and returns" action="Day by day" go={go} tab="stock" />
      <p className="mt-1 text-sm text-ink-3" aria-live="polite">{s ? `${dayName(s.day)}: ${s.orders} orders, ${s.returns} returns` : `Flipkart, last ${days.length} days: ${sum.o} orders to dispatch, ${sum.r} returns received`}</p>
      <div className="mt-3 flex gap-4 text-xs text-ink-2"><Key c={BLUE} t="Orders to dispatch" /><Key c={GOLD} t="Returns received" /></div>
      <div className="relative mt-4 pl-7">
        <div className="absolute inset-x-0 top-0" style={{ height: H }} aria-hidden>
          {ticks.map((t) => <div key={t} className="absolute inset-x-0 flex items-center" style={{ bottom: (t / top) * H, height: 0 }}><span className="w-7 pr-1.5 text-right text-[10px] tabular-nums text-ink-3">{t}</span><span className={`h-px flex-1 ${t ? 'bg-ink/10' : 'bg-ink/25'}`} /></div>)}
        </div>
        <div className="relative flex" onMouseLeave={() => setOn(null)}>
          {days.map((x, i) => (
            <button key={x.day} type="button" className={`min-w-0 flex-1 rounded ${on === i ? 'bg-ink/5' : ''}`} onMouseEnter={() => setOn(i)} onFocus={() => setOn(i)} onClick={() => setOn(i)} aria-label={`${dayName(x.day)}: ${x.orders} orders, ${x.returns} returns`}>
              <span className="flex items-end justify-center gap-0.5" style={{ height: H }}>
                <span className="w-[38%] max-w-[12px] rounded-t" style={{ height: (x.orders / top) * H, background: BLUE }} />
                <span className="w-[38%] max-w-[12px] rounded-t" style={{ height: (x.returns / top) * H, background: GOLD }} />
              </span>
              <span className={`mt-1 block text-[10px] text-ink-3 ${(days.length - 1 - i) % 2 ? 'invisible sm:visible' : ''}`}>{Number(x.day.slice(8))}</span>
            </button>
          ))}
        </div>
      </div>
      <p className="mt-2 text-[11px] text-ink-3">{days.length < 14 ? `Counted since ${d(days[0].day)}. ` : ''}Today&rsquo;s orders are added at 1 PM, returns at 4 PM and 9 PM.</p>
    </section>
  );
}

function Key({ c, t }: { c: string; t: string }) { return <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: c }} aria-hidden />{t}</span>; }
