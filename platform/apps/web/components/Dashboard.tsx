'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { api, ApiError, inr, SECTIONS, SECTION_LABEL } from '@/lib/api';
import { loadRazorpay } from '@/lib/razorpay';
import Link from 'next/link';
import { Logo } from './Logo';
import { ChatPanel, DocumentsPanel } from './Chat';
import { ClientReporting } from './Reporting';
import { MarketplaceAccounts } from './ClientCatalog';
import { CatalogForms } from './CatalogForms';
import { ClientFulfilment } from './Fulfilment';
import { LabelCropper } from './LabelCropper';
import { ReturnsArea } from './Returns';
import { ListingHealthButton } from './ListingHealth';
import { AdsCheckButton } from './AdsCheck';
import { OffersCheckButton } from './OffersCheck';
import { CompetitorPricesButton } from './CompetitorPrices';
import { PaymentCheckButton } from './PaymentCheck';
import { PriceCheckButton } from './PriceCheck';
import { StockArea } from './Stock';
import { Home } from './Home';
import { Modal, SubTabs } from './ui';
import { AccountSettings, type MeFull } from './Settings';
import { every } from '@/lib/every';

type Me = MeFull;
interface Feature { key: string; label: string; section: string; skill: string; enabled: boolean; limit: number | null; used: number | null; access: string; remaining: number | null; meta: { mode?: string } | null }
interface Catalog { plan: { code: string; name: string; status: string; currentPeriodEnd: string } | null; subscriptionVerified: boolean | null; features: Feature[] }
interface Approval { id: string; actionType: string; parameters: Record<string, unknown>; status: string; createdAt: string; task: { title: string; requestId: string } | null }
interface BillingProfile { legalName: string; gstin: string | null; address: string | null; city: string | null; pincode: string | null; stateCode: string | null }
interface Billing {
  paymentsConfigured: boolean;
  profile: BillingProfile;
  profileComplete: boolean;
  gst: { rateBps: number; supplierState: string | null };
  states: Record<string, string>;
  subscriptions: { id: string; status: string; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean; plan: { code: string; name: string; pricePaise: number } }[];
  payments: { id: string; amountPaise: number; status: string; failureReason: string | null; createdAt: string }[];
  invoices: { id: string; number: string; amountPaise: number; taxablePaise: number; gstPaise: number; issuedAt: string }[];
}
interface PlanFeatureRow { key: string; label: string; section: string; enabled: boolean; limit: number | null; meta: { mode?: string } | null }
interface Plan { code: string; name: string; pricePaise: number; features: PlanFeatureRow[] }
interface ChatSummary { managerPending: { assignBy: string } | null; managers: { id: string; name: string; staffRole: string }[]; messages: { id: string; body: string; senderType: string; createdAt: string; sender: { id: string; name: string } }[] }
interface Notification { id: string; title: string; body: string; createdAt: string; readAt: string | null; link?: string | null }

/** Client navigation: the dashboard first (owner, 23 Dec 2026), then Manager Chat and the work areas. Settings, plan & billing and documents live in the account menu (top right). */
const TABS = ['home', 'chat', 'listings', 'labels', 'stock', 'returns', 'reports', 'notifications'] as const;
const MENU = ['accounts', 'settings', 'billing', 'documents'] as const;
type Tab = (typeof TABS)[number] | (typeof MENU)[number];
const ALL: readonly string[] = [...TABS, ...MENU];
/** Older links (?tab=overview, catalog, approvals …) still land somewhere sensible. */
const ALIAS: Record<string, Tab> = { overview: 'home', dashboard: 'home', services: 'chat', requests: 'notifications', approvals: 'notifications', tickets: 'notifications', inventory: 'stock', catalog: 'listings' };
const TAB_LABEL: Record<Tab, string> = { home: 'Dashboard', chat: 'Manager Chat', listings: 'Listings & Mapping', labels: 'Labels', stock: 'Stock', returns: 'Returns & SPF', reports: 'Reports', notifications: 'Notifications', accounts: 'Seller accounts', settings: 'Settings', billing: 'Plan & billing', documents: 'Documents' };
const toTab = (p: string | null): Tab => (p && ALL.includes(p) ? (p as Tab) : (p && ALIAS[p]) || 'home');

export { Status, human } from './ui';
import { Status, human } from './ui';
import { CONTACT } from './Site';

export function Dashboard() {
  const router = useRouter();
  const params = useSearchParams();
  const [tab, setTab] = useState<Tab>(toTab(params.get('tab')));
  const [me, setMe] = useState<Me | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [billing, setBilling] = useState<Billing | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [flash, setFlash] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [chat, setChat] = useState<ChatSummary | null>(null);
  const [unread, setUnread] = useState(0);

  const refreshUnread = useCallback(() => api<{ count: number }>('/notifications/unread-count').then((r) => setUnread(r.count)).catch(() => undefined), []);
  const load = useCallback(async () => {
    try {
      const m = await api<Me>('/auth/me');
      if (m.user.type === 'STAFF') { router.replace('/ops'); return; }
      setMe(m);
      const [c, a, b, p] = await Promise.all([api<Catalog>('/features'), api<Approval[]>('/approvals'), api<Billing>('/billing'), api<Plan[]>('/plans')]);
      setCatalog(c); setApprovals(a); setBilling(b); setPlans(p);
      if (c.plan) setChat(await api<ChatSummary>('/chat').catch(() => null));
      refreshUnread();
    } catch (e) {
      if ((e as ApiError).status === 401) router.replace('/login');
      else setFlash({ kind: 'err', text: (e as Error).message });
    }
  }, [router, refreshUnread]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { const stop = every(refreshUnread, 60_000); return stop; }, [refreshUnread]);

  const pendingApprovals = approvals.filter((a) => a.status === 'REQUESTED');

  async function logout() { await api('/auth/logout', { method: 'POST' }); router.replace('/login'); }

  if (!me || !catalog || !billing) {
    return <main className="flex min-h-screen items-center justify-center text-ink-3">{flash?.text ?? 'Loading your dashboard…'}</main>;
  }

  const hasPlan = Boolean(catalog.plan);
  const allowed = (k: string) => catalog.features.some((f) => f.key === k && (f.access === 'ALLOWED' || f.access === 'LIMIT_REACHED'));
  // Before the first plan: plans only. After a plan has lapsed: renew, plus read access to past reports and updates.
  const lapsed = !hasPlan && billing.subscriptions.some((x) => ['ACTIVE', 'GRACE_PERIOD', 'PAST_DUE', 'EXPIRED', 'CANCELLED'].includes(x.status) && x.currentPeriodEnd);
  const visible: Tab[] = hasPlan ? [...TABS] : lapsed ? ['reports', 'notifications'] : [];
  const menu: Tab[] = hasPlan || lapsed ? [...MENU] : [];
  const reachable = [...visible, ...menu];
  const current: Tab | null = reachable.includes(tab) ? tab : hasPlan ? 'home' : null;
  const go = (t: Tab) => { setTab(t); window.history.replaceState(null, '', `?tab=${t}`); if (t === 'notifications') refreshUnread(); };
  const header = (
    <header className="border-b border-ink/10 bg-white">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-4 sm:px-6">
        <Logo href="/dashboard" onClick={() => go('home')} />
        <AccountMenu name={me.organization?.brandName ?? me.organization?.legalName ?? me.user.name} items={menu} labels={TAB_LABEL} onPick={go} onLogout={logout} />
      </div>
      {visible.length > 0 && (
        <nav className="mx-auto flex max-w-6xl gap-1 overflow-x-auto px-4 sm:px-6" aria-label="Dashboard">
          {visible.map((t) => (
            <button key={t} onClick={() => go(t)} aria-current={current === t ? 'page' : undefined} className={`relative whitespace-nowrap px-3 py-3 text-sm font-medium ${current === t ? 'text-ink' : 'text-ink-3 hover:text-ink'}`}>
              {TAB_LABEL[t]}
              {t === 'notifications' && unread + pendingApprovals.length > 0 && <span className="ml-1.5 chip bg-sun text-ink">{unread + pendingApprovals.length}</span>}
              {current === t && <span className="absolute inset-x-2 bottom-0 h-0.5 rounded bg-sun" />}
            </button>
          ))}
        </nav>
      )}
    </header>
  );
  const flashBox = flash && (
    <div role="status" className={`mb-6 rounded-xl px-4 py-3 text-sm ${flash.kind === 'ok' ? 'bg-emerald-50 text-emerald-900' : 'bg-red-50 text-red-900'}`}>
      {flash.text} <button className="ml-2 underline" onClick={() => setFlash(null)}>Dismiss</button>
    </div>
  );

  if (!current) {
    return (
      <div className="min-h-screen">
        {header}
        <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
          {flashBox}
          <PlanPicker
            firstName={me.user.name.split(' ')[0]} billing={billing} plans={plans} preselect={params.get('plan') ?? me.organization?.invitedPlanCode ?? null} lapsed={lapsed}
            verifying={catalog.subscriptionVerified === null}
            onDone={(m, activated) => { setFlash(m); if (activated) go('chat'); load(); }}
          />
        </main>
      </div>
    );
  }

  const manager = chat?.managers[0] ?? null;
  const lastReply = [...(chat?.messages ?? [])].reverse().find((m) => m.senderType === 'STAFF' && m.body.trim());

  return (
    <div className="min-h-screen">
      {header}
      <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
        {flashBox}

        {current === 'home' && <Home name={me.user.name.split(' ')[0]} manager={manager && { name: manager.name, lastMessage: lastReply ? { body: lastReply.body, at: lastReply.createdAt } : null }} onGo={go} />}
        {current === 'chat' && (
          <div className="space-y-4">
            <section className="card flex flex-wrap items-center justify-between gap-4 p-5" aria-label="Your account manager">
              {manager ? (
                <div className="flex items-center gap-4">
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-ink font-display text-base text-sun-2" aria-hidden>{manager.name.split(' ').map((w) => w[0]).slice(0, 2).join('')}</span>
                  <div><p className="label !mb-0">Your account manager</p><p className="font-display text-lg">{manager.name}</p><p className="text-xs text-ink-3">{human(manager.staffRole)} · Mon–Sat, 10 AM–7 PM IST</p></div>
                </div>
              ) : (
                <div>
                  <p className="label !mb-0">Your account manager</p>
                  <p className="font-display text-lg">Assigned within 1 hour</p>
                  <p className="text-xs text-ink-3">Your dedicated manager is being assigned{chat?.managerPending ? ` (by ${new Date(chat.managerPending.assignBy).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })})` : ''} and will message you here.</p>
                </div>
              )}
              {catalog.plan && <button className="chip bg-ivory px-3 py-1 text-ink-2" onClick={() => go('billing')}>{catalog.plan.name} plan · renews {new Date(catalog.plan.currentPeriodEnd).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</button>}
            </section>
            <ChatPanel mode="client" />
          </div>
        )}
        {current === 'listings' && <div className="space-y-4"><ListingHealthButton /><CatalogForms /></div>}
        {current === 'accounts' && <div className="space-y-4"><h1 className="font-display text-3xl">Seller accounts</h1><MarketplaceAccounts onFlash={(m) => setFlash(m)} /></div>}
        {current === 'labels' && <LabelsArea managerLabels={allowed('SHIPPING_LABEL_GENERATION') || allowed('PERSONALIZED_THANK_YOU_NOTES')} />}
        {current === 'stock' && <StockArea />}
        {current === 'returns' && <ReturnsArea />}
        {current === 'reports' && <div className="space-y-8"><PaymentCheckButton /><PriceCheckButton /><AdsCheckButton /><OffersCheckButton /><CompetitorPricesButton />{hasPlan && <CaRequest onDone={setFlash} />}<ClientReporting /></div>}
        {current === 'notifications' && <NotificationsCenter approvals={pendingApprovals} onDecide={decide} onRead={refreshUnread} />}
        {current === 'settings' && <AccountSettings me={me} onDone={(m) => { setFlash(m); api<Me>('/auth/me').then(setMe).catch(() => undefined); }} />}
        {current === 'documents' && <div className="space-y-4"><h1 className="font-display text-3xl">Documents</h1><DocumentsPanel myId={me.user.id} /></div>}
        {current === 'billing' && <BillingTab billing={billing} plans={plans} current={catalog.plan?.code} preselect={params.get('plan') ?? me.organization?.invitedPlanCode ?? null} onDone={(m) => { setFlash(m); load(); }} />}
      </main>
    </div>
  );

  async function decide(id: string, decision: 'APPROVED' | 'DECLINED') {
    try {
      await api(`/approvals/${id}/decision`, { method: 'POST', body: { decision } });
      setFlash({ kind: 'ok', text: decision === 'APPROVED' ? 'Approved. Your manager has been notified.' : 'Declined. No action will be taken.' });
      load();
    } catch (e) { setFlash({ kind: 'err', text: (e as Error).message }); }
  }
}

function AccountMenu({ name, items, labels, onPick, onLogout }: { name: string; items: Tab[]; labels: Record<Tab, string>; onPick: (t: Tab) => void; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [open]);
  return (
    <div className="relative" onClick={(e) => e.stopPropagation()}>
      <button className="btn-ghost gap-2 py-1.5" aria-haspopup="menu" aria-expanded={open} aria-label="Account menu" onClick={() => setOpen(!open)}>
        <span className="max-w-[40vw] truncate">{name}</span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d="m6 9 6 6 6-6" /></svg>
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-40 mt-2 w-52 overflow-hidden rounded-2xl border border-ink/10 bg-white py-1 shadow-xl">
          {items.map((t) => <button key={t} role="menuitem" className="block w-full px-4 py-2.5 text-left text-sm hover:bg-ivory" onClick={() => { setOpen(false); onPick(t); }}>{labels[t]}</button>)}
          <button role="menuitem" className="block w-full border-t border-ink/10 px-4 py-2.5 text-left text-sm hover:bg-ivory" onClick={onLogout}>Sign out</button>
        </div>
      )}
    </div>
  );
}

const NOTE_GROUPS: [string, string, (type: string) => boolean][] = [
  ['all', 'All', () => true],
  ['tickets', 'Tickets', (t) => t.startsWith('ticket.')],
  ['work', 'Ads, promotions & requests', (t) => /^(request|task|approval)\./.test(t)],
  ['listings', 'Listings', (t) => /^(listing|mapping|marketplace)\./.test(t)],
  ['labels', 'Labels, stock & SPF', (t) => /^(labels|stock|spf|thank_you)\./.test(t)],
  ['account', 'Plan & account', (t) => /^(subscription|payment|manager|chat|report|announcement|account)\./.test(t)],
];

function NotificationsCenter({ approvals, onDecide, onRead }: { approvals: Approval[]; onDecide: (id: string, d: 'APPROVED' | 'DECLINED') => void; onRead: () => void }) {
  const [items, setItems] = useState<(Notification & { type: string })[] | null>(null);
  const [group, setGroup] = useState('all');
  const load = useCallback(() => api<(Notification & { type: string })[]>('/notifications').then(setItems).catch(() => setItems([])), []);
  useEffect(() => { load(); }, [load]);
  const test = NOTE_GROUPS.find((g) => g[0] === group)![2];
  const shown = (items ?? []).filter((n) => test(n.type));
  async function readAll() { await api('/notifications/read-all', { method: 'POST' }); await load(); onRead(); }
  async function readOne(n: Notification) { if (n.readAt) return; await api(`/notifications/${n.id}/read`, { method: 'POST' }); await load(); onRead(); }
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="font-display text-3xl">Notifications</h1><p className="mt-1 text-sm text-ink-3">Updates on your tickets, ads, promotions, listings and labels.</p></div>
        {(items ?? []).some((n) => !n.readAt) && <button className="btn-ghost py-1.5 text-xs" onClick={readAll}>Mark all read</button>}
      </div>
      {approvals.length > 0 && (
        <section className="space-y-3" aria-label="Needs your approval">
          <h2 className="label">Needs your approval</h2>
          {approvals.map((a) => (
            <div key={a.id} className="card p-5 ring-2 ring-sun">
              <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-semibold">{a.task?.title ?? human(a.actionType)}</h3><span className="text-xs uppercase tracking-wider text-ink-3">{human(a.actionType)}</span></div>
              <dl className="mt-3 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                {Object.entries(a.parameters).map(([k, v]) => <div key={k} className="flex justify-between gap-3 border-b border-ink/5 py-1"><dt className="text-ink-3">{human(k.replace(/([a-z])([A-Z])/g, '$1_$2')).replace(/ inr$/, ' (₹)')}</dt><dd className="font-medium">{String(v)}</dd></div>)}
              </dl>
              <p className="mt-3 text-xs text-ink-3">Nothing is spent or changed until you approve.</p>
              <div className="mt-3 flex gap-2"><button className="btn-primary" onClick={() => onDecide(a.id, 'APPROVED')}>Approve</button><button className="btn-ghost" onClick={() => onDecide(a.id, 'DECLINED')}>Decline</button></div>
            </div>
          ))}
        </section>
      )}
      <div className="flex flex-wrap gap-1" role="tablist" aria-label="Filter notifications">
        {NOTE_GROUPS.map(([k, label]) => <button key={k} role="tab" aria-selected={group === k} className={group === k ? 'btn-primary py-1.5 text-xs' : 'btn-ghost py-1.5 text-xs'} onClick={() => setGroup(k)}>{label}</button>)}
      </div>
      {group === 'tickets' && <MarketplaceTickets />}
      {group !== 'tickets' && <ul className="card divide-y divide-ink/5">
        {shown.map((n) => (
          <li key={n.id}>
            <button className="flex w-full gap-3 p-4 text-left hover:bg-ivory" onClick={() => readOne(n)}>
              <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${n.readAt ? 'bg-transparent' : 'bg-sun'}`} aria-label={n.readAt ? undefined : 'Unread'} />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-baseline justify-between gap-2"><span className={`text-sm ${n.readAt ? '' : 'font-semibold'}`}>{n.title}</span><span className="text-xs text-ink-3">{new Date(n.createdAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</span></span>
                <span className="mt-0.5 block whitespace-pre-line text-xs text-ink-3">{n.body.replace(/\*\*/g, '')}</span>
              </span>
            </button>
            {n.link && <div className="-mt-2 px-4 pb-4 pl-9"><a className="btn-gold py-1.5 text-xs" href={n.link} onClick={() => readOne(n)} data-testid="notification-download">Download</a></div>}
          </li>
        ))}
        {items && !shown.length && <li className="p-4 text-sm text-ink-3">No updates here yet.</li>}
        {!items && <li className="p-4 text-sm text-ink-3">Loading…</li>}
      </ul>}
    </div>
  );
}

interface TicketMsg { from: 'SOLLUNA' | 'FLIPKART' | 'AMAZON'; at: string; text: string; files?: string[] }
interface MpTicket { client?: string; id: string; marketplace: 'FLIPKART' | 'AMAZON'; ticketId: string; subject: string; status: string; closed: boolean; createdAt: string; updatedAt: string; thread: TicketMsg[]; news?: number }
const when = (at: string) => (/^\d{4}-\d{2}-\d{2}T/.test(at) ? new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : at);
const statusTone = (s: string) => (/resolved/i.test(s) ? 'bg-emerald-50 text-emerald-800 ring-emerald-200' : /closed|reject/i.test(s) ? 'bg-ink/5 text-ink-2 ring-ink/15' : /seller/i.test(s) ? 'bg-sun/15 text-ink ring-sun/40' : 'bg-sky-50 text-sky-900 ring-sky-200');

/** Notifications → Tickets (owner, 9 Dec 2026): one card per marketplace ticket; open it to read the whole conversation. */
export function MarketplaceTickets({ path = '/chat/marketplace-tickets' }: { path?: string } = {}) {
  const [list, setList] = useState<MpTicket[] | null>(null);
  const [open, setOpen] = useState<MpTicket | null>(null);
  useEffect(() => { api<MpTicket[]>(path).then(setList).catch(() => setList([])); }, [path]);
  const show = (t: MpTicket) => {
    setOpen(t);
    if (!t.news) return;
    void api(`${path}/${t.id}/seen`, { method: 'POST', body: { messages: t.thread.length } }).then(() => setList((l) => l && l.map((x) => (x.id === t.id ? { ...x, news: 0 } : x)))).catch(() => undefined);
  };
  if (!list) return <p className="card p-4 text-sm text-ink-3">Loading…</p>;
  if (!list.length) return <p className="card p-4 text-sm text-ink-3">No tickets yet. Tell your manager about any marketplace problem in Manager Chat and we raise the ticket for you.</p>;
  const mpName = (m: string) => (m === 'AMAZON' ? 'Amazon' : 'Flipkart');
  return (
    <>
      <ul className="grid gap-3" data-testid="mp-tickets">
        {list.map((t) => {
          const last = t.thread[t.thread.length - 1];
          return (
            <li key={t.id}>
              <button className="card w-full p-5 text-left transition hover:shadow-md" onClick={() => show(t)}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs uppercase tracking-wider text-ink-3">{t.client ? `${t.client} · ` : ''}{mpName(t.marketplace)} ticket · {t.ticketId}</p>
                    <h3 className="mt-1 font-semibold">{t.subject}</h3>
                  </div>
                  <span className="flex shrink-0 flex-wrap items-center gap-2">{!!t.news && <span className="chip bg-sun text-ink">{t.news === 1 ? 'New reply' : `${t.news} new replies`}</span>}<span className={`rounded-full px-3 py-1 text-xs font-semibold ring-1 ${statusTone(t.status)}`}>{t.status}</span></span>
                </div>
                <p className="mt-3 line-clamp-2 text-sm text-ink-2"><span className="font-semibold">{last.from === 'SOLLUNA' ? 'SOLLUNA' : mpName(last.from)}:</span> {last.text.split('\n').filter(Boolean).slice(last.from === 'SOLLUNA' && t.thread.length === 1 ? 1 : 0).join(' ')}</p>
                <p className="mt-3 flex flex-wrap justify-between gap-2 text-xs text-ink-3"><span>Raised {when(t.createdAt)}</span><span>{t.thread.length} message{t.thread.length === 1 ? '' : 's'} · View conversation →</span></p>
              </button>
            </li>
          );
        })}
      </ul>
      {open && (
        <Modal title={open.subject} onClose={() => setOpen(null)}>
          <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-ink-3">
            <span>{mpName(open.marketplace)} ticket · {open.ticketId}</span>
            <span className={`rounded-full px-3 py-1 font-semibold ring-1 ${statusTone(open.status)}`}>{open.status}</span>
          </div>
          <ol className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
            {open.thread.map((m, i) => (
              <li key={i} className={`flex ${m.from === 'SOLLUNA' ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm ${m.from === 'SOLLUNA' ? 'bg-ink text-ivory' : 'border border-ink/10 bg-ivory text-ink'}`}>
                  <p className={`mb-1 text-xs font-semibold ${m.from === 'SOLLUNA' ? 'text-ivory/70' : 'text-ink-3'}`}>{m.from === 'SOLLUNA' ? 'SOLLUNA (for you)' : `${mpName(m.from)} Seller Support`} · {when(m.at)}</p>
                  <p className="whitespace-pre-line">{m.text}</p>
                  {!!m.files?.length && <p className={`mt-2 text-xs ${m.from === 'SOLLUNA' ? 'text-ivory/70' : 'text-ink-3'}`}>Attached: {m.files.join(', ')}</p>}
                </div>
              </li>
            ))}
          </ol>
          <p className="mt-4 text-xs text-ink-3">{open.closed ? 'This ticket is closed.' : `SOLLUNA checks this ticket every day at 10 AM and 6 PM and answers ${mpName(open.marketplace)} for you. New replies show here.`}</p>
        </Modal>
      )}
    </>
  );
}

/** Asks SOLLUNA to prepare the month's CA documentation pack and share it with the client's Chartered Accountant. */
interface CaList { marketplace: 'FLIPKART' | 'AMAZON'; period: string; label: string; files: { kind: string; label: string; id: string | null; fileName: string | null; sizeBytes: number | null }[]; ready: boolean; any: boolean }
/**
 * "Send reports to your CA" (owner, 25 Nov 2026): pick Flipkart or Amazon → last month's CA files (fetched on the 5th)
 * → one click downloads all of them. Older months: ask the manager.
 */
function CaRequest(_: { onDone: (m: { kind: 'ok' | 'err'; text: string }) => void }) {
  const [open, setOpen] = useState(false);
  const [mp, setMp] = useState<'FLIPKART' | 'AMAZON' | null>(null);
  const [d, setD] = useState<CaList | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (!mp) return; setD(null); setErr(null); api<CaList>(`/reports/ca-files?mp=${mp}`).then(setD).catch((e) => setErr((e as Error).message)); }, [mp]);
  const kb = (b: number | null) => (b === null ? '' : b > 1_048_576 ? `${(b / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
  return (
    <section className="card p-6" aria-label="Send to my CA">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h2 className="font-semibold">Send reports to your CA</h2><p className="text-xs text-ink-3">Last month&apos;s marketplace tax files (GSTR return, Sales and TDS reports) for your Chartered Accountant, in one download.</p></div>
        {!open && <button className="btn-gold" onClick={() => setOpen(true)}>Request CA pack</button>}
      </div>
      {open && (
        <div className="mt-4 space-y-4">
          <div className="inline-flex rounded-xl border border-ink/15 bg-ivory p-1" role="tablist" aria-label="Marketplace for CA files">
            {(['FLIPKART', 'AMAZON'] as const).map((k) => (
              <button key={k} role="tab" aria-selected={mp === k} onClick={() => setMp(k)} className={`rounded-lg px-5 py-1.5 text-sm font-semibold transition ${mp === k ? 'bg-ink text-ivory shadow' : 'text-ink-2 hover:text-ink'}`}>{k === 'FLIPKART' ? 'Flipkart' : 'Amazon'}</button>
            ))}
          </div>
          {!mp && <p className="text-sm text-ink-3">Choose Flipkart or Amazon.</p>}
          {err && <p className="text-sm text-red-700" role="alert">{err}</p>}
          {mp && d && (
            <div className="space-y-3" data-testid="ca-files">
              <p className="text-sm font-medium">{d.marketplace === 'FLIPKART' ? 'Flipkart' : 'Amazon'} · {d.label}</p>
              <ul className="divide-y divide-ink/5 rounded-xl border border-ink/10">
                {d.files.map((f) => (
                  <li key={f.kind} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                    <span>{f.label}</span>
                    <span className={`text-xs ${f.id ? 'text-emerald-700' : 'text-ink-3'}`}>{f.id ? `Ready · ${kb(f.sizeBytes)}` : 'Being prepared'}</span>
                  </li>
                ))}
              </ul>
              {d.any
                ? <a className="btn-primary inline-flex" href={`/api/reports/ca-files.zip?mp=${d.marketplace}&period=${d.period}`} data-testid="ca-download">Download all ({d.files.filter((f) => f.id).length} files)</a>
                : <p className="text-sm text-ink-3">{d.marketplace === 'AMAZON' ? 'Amazon CA files are being set up; your manager will share them.' : 'These files are fetched from Flipkart on the 5th of every month; they will appear here soon.'}</p>}
            </div>
          )}
          <p className="text-xs text-ink-3">Need the files for an older month? Tell your manager in Manager Chat Support which month and marketplace you need.</p>
          <button className="btn-ghost py-1.5 text-xs" onClick={() => { setOpen(false); setMp(null); }}>Close</button>
        </div>
      )}
    </section>
  );
}


/** Labels: the self-serve cropper on every plan; batches prepared by the manager on Growth and Premium. */
function LabelsArea({ managerLabels }: { managerLabels: boolean }) {
  const [view, setView] = useState<'cropper' | 'manager'>('cropper');
  return (
    <div className="space-y-5">
      <div><h1 className="font-display text-3xl">Labels</h1><p className="mt-1 text-sm text-ink-3">Crop Amazon and Flipkart label PDFs into print-ready sheets{managerLabels ? ', and download the daily batches your manager prepares' : ''}.</p></div>
      {managerLabels && <SubTabs tabs={[['cropper', 'Label cropper'], ['manager', 'From your manager']] as const} value={view} onChange={setView} />}
      {view === 'cropper' || !managerLabels ? <LabelCropper /> : <ClientFulfilment />}
    </div>
  );
}

const CROP_MODE_TEXT: Record<string, string> = { MANUAL: 'manual crop', AUTO_MANUAL: 'auto + manual', AUTO_SPECIAL_MANUAL: 'auto + specialised + manual' };

const PLAN_PITCH: Record<string, string> = {
  RESELLER: 'For sellers starting out: catalog, listings, reports and a dedicated manager.',
  GROWTH: 'We run your ads, stock alerts and daily shipping labels as you scale.',
  PREMIUM: 'Everything, plus strategy, priority calls and branded thank-you notes.',
};

/** Opens Razorpay Checkout for a plan; activation happens only after server-side signature verification. */
async function startCheckout(code: string, onDone: (m: { kind: 'ok' | 'err'; text: string }, activated?: boolean) => void, setBusy: (b: string | null) => void, promoCode?: string) {
  setBusy(code);
  try {
    const res = await api<{ free?: boolean; orderId: string; amount: number; currency: string; keyId: string; plan: { name: string } }>('/billing/checkout', { method: 'POST', body: { planCode: code, acceptTerms: true, ...(promoCode ? { promoCode } : {}) } });
    if (res.free) { onDone({ kind: 'ok', text: `${res.plan.name} plan activated with your promo code. Your dedicated manager will be assigned shortly.` }, true); setBusy(null); return; }
    const order = res;
    await loadRazorpay();
    const rzp = new window.Razorpay!({
      key: order.keyId, order_id: order.orderId, amount: order.amount, currency: order.currency,
      name: 'SOLLUNA', description: `${order.plan.name} plan · 1 month`, theme: { color: '#12131C' },
      handler: async (resp: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) => {
        try {
          await api('/billing/verify', { method: 'POST', body: resp });
          onDone({ kind: 'ok', text: `Payment verified. Your ${order.plan.name} plan is active.` }, true);
        } catch (e) { onDone({ kind: 'err', text: (e as Error).message }); }
        setBusy(null);
      },
      modal: { ondismiss: () => setBusy(null) },
    });
    rzp.on('payment.failed', () => { onDone({ kind: 'err', text: 'Payment failed. Your plan has not changed. Please try again.' }); setBusy(null); });
    rzp.open();
  } catch (e) { onDone({ kind: 'err', text: (e as Error).message }); setBusy(null); }
}

function PlanPicker({ firstName, billing, plans, preselect, lapsed, verifying, onDone }: {
  firstName: string; billing: Billing; plans: Plan[]; preselect: string | null; lapsed: boolean; verifying: boolean;
  onDone: (m: { kind: 'ok' | 'err'; text: string }, activated?: boolean) => void;
}) {
  const [selected, setSelected] = useState<string | null>(plans.some((p) => p.code === preselect) ? preselect : null);
  const [busy, setBusy] = useState<string | null>(null);
  const [agreed, setAgreed] = useState(false);
  const plan = plans.find((p) => p.code === selected) ?? null;
  useEffect(() => { if (selected) document.getElementById('activate')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, [selected]);

  const [promoInput, setPromoInput] = useState('');
  const [promo, setPromo] = useState<{ code: string; percentOff: number; discountPaise: number; taxablePaise: number; free: boolean } | null>(null);
  const [promoErr, setPromoErr] = useState<string | null>(null);
  useEffect(() => { setPromo(null); setPromoErr(null); }, [selected]);
  async function applyPromo() {
    if (!plan || !promoInput.trim()) return;
    setPromoErr(null);
    try {
      const q = await api<{ promo: { code: string; percentOff: number }; discountPaise: number; taxablePaise: number; free: boolean }>('/billing/quote', { method: 'POST', body: { planCode: plan.code, promoCode: promoInput.trim() } });
      setPromo({ code: q.promo.code, percentOff: q.promo.percentOff, discountPaise: q.discountPaise, taxablePaise: q.taxablePaise, free: q.free });
    } catch (e) { setPromo(null); setPromoErr((e as Error).message); }
  }
  const taxable = plan ? (promo ? promo.taxablePaise : plan.pricePaise) : 0;

  return (
    <div className="space-y-8">
      <div className="mx-auto max-w-2xl text-center">
        <p className="label">{lapsed ? 'Your plan has ended' : `Welcome, ${firstName}`}</p>
        <h1 className="font-display text-3xl sm:text-4xl">{lapsed ? 'Renew to continue your services' : 'Choose your plan'}</h1>
        <p className="mt-2 text-sm text-ink-3">Your dedicated SOLLUNA manager is assigned the moment your plan starts. Prices are monthly and exclude GST (18%).</p>
      </div>
      {verifying && <p role="status" className="rounded-xl bg-amber-50 px-4 py-3 text-center text-sm text-amber-900">We are verifying your payment. This page will update once it is confirmed.</p>}

      <div className="grid gap-4 lg:grid-cols-3">
        {plans.map((p) => {
          const on = (k: string) => p.features.find((f) => f.key === k && f.enabled);
          const listing = (k: string) => { const f = on(k); return f ? (f.limit === null ? 'Unlimited' : String(f.limit)) : '—'; };
          const call = on('CALL_SUPPORT')?.meta?.mode;
          const popular = p.code === 'GROWTH';
          const isSel = selected === p.code;
          return (
            <section key={p.code} aria-label={`${p.name} plan`} className={`card relative flex flex-col p-6 ${isSel ? 'ring-2 ring-ink' : popular ? 'ring-2 ring-sun' : ''}`}>
              {popular && <span className="chip absolute -top-3 left-6 bg-sun text-ink">Most popular</span>}
              <p className="label">{p.name}</p>
              <p className="font-display text-4xl">{inr(p.pricePaise)}<span className="font-sans text-sm text-ink-3"> /month + GST</span></p>
              <p className="mt-2 min-h-10 text-sm text-ink-2">{PLAN_PITCH[p.code]}</p>
              <dl className="mt-4 grid grid-cols-2 gap-2 rounded-xl bg-ivory p-3 text-center text-xs">
                <div><dt className="text-ink-3">New listings / month</dt><dd className="font-semibold">Amazon {listing('NEW_LISTING_AMAZON')} · Flipkart {listing('NEW_LISTING_FLIPKART')}</dd></div>
                <div><dt className="text-ink-3">Services</dt><dd className="font-semibold">{p.features.filter((f) => f.enabled).length} of {p.features.length}</dd></div>
              </dl>
              <ul className="mt-4 flex-1 space-y-3 text-sm">
                {SECTIONS.map((sec) => {
                  const inc = p.features.filter((f) => f.enabled && f.section === sec && !f.key.startsWith('NEW_LISTING_'));
                  if (!inc.length) return null;
                  return (
                    <li key={sec}>
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-3">{SECTION_LABEL[sec]}</p>
                      <ul className="mt-1 space-y-1">
                        {inc.map((f) => <li key={f.key} className="flex gap-2"><span className="text-emerald-700" aria-hidden>✓</span><span>{f.key === 'CALL_SUPPORT' && call ? `Call support (${human(call).toLowerCase()})` : f.key === 'LABEL_CROPPER' && f.meta?.mode ? `Label cropping tool (${CROP_MODE_TEXT[f.meta.mode] ?? 'manual crop'})` : f.label}</span></li>)}
                      </ul>
                    </li>
                  );
                })}
              </ul>
              <button className={`${isSel ? 'btn-primary' : popular ? 'btn-gold' : 'btn-ghost'} mt-6 w-full`} onClick={() => setSelected(p.code)} aria-pressed={isSel}>
                {isSel ? `${p.name} selected ✓` : `Select ${p.name}`}
              </button>
            </section>
          );
        })}
      </div>

      {plan && (
        <section id="activate" className="mx-auto max-w-3xl space-y-4" aria-label="Activate your plan">
          <h2 className="font-display text-2xl">Activate {plan.name}</h2>
          <BillingProfileForm billing={billing} onSaved={(m) => onDone(m)} />
          <div className="card p-6">
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm"><span>{plan.name} plan · 1 month</span><span>{inrExact(plan.pricePaise)}</span></div>
            {promo && <div className="mt-1 flex justify-between text-sm text-emerald-800" data-testid="promo-discount"><span>Promo {promo.code} ({promo.percentOff}% off)</span><span>− {inrExact(promo.discountPaise)}</span></div>}
            {promo?.free ? (
              <p className="mt-3 flex justify-between border-t border-ink/10 pt-3 font-semibold" data-testid={`total-${plan.code}`}><span>Payable</span><span>₹0</span></p>
            ) : billing.profileComplete && billing.gst.supplierState ? (
              <>
                <div className="mt-1 flex justify-between text-sm text-ink-3"><span>{gstTotal(taxable, billing).label}</span><span>{inrExact(gstTotal(taxable, billing).total - taxable)}</span></div>
                <p className="mt-3 flex justify-between border-t border-ink/10 pt-3 font-semibold" data-testid={`total-${plan.code}`}><span>Payable</span><span>{inrExact(gstTotal(taxable, billing).total)}</span></p>
              </>
            ) : <p className="mt-2 text-xs text-ink-3">Save your billing details above to see GST and the total.</p>}
            <div className="mt-4 flex gap-2">
              <input id="promo-code" className="input uppercase" placeholder="Promo code" value={promoInput} onChange={(e) => setPromoInput(e.target.value)} aria-label="Promo code" />
              <button type="button" className="btn-ghost whitespace-nowrap" onClick={applyPromo} disabled={!promoInput.trim()}>Apply</button>
            </div>
            {promoErr && <p role="alert" className="mt-1 text-xs text-red-700">{promoErr}</p>}
            {!billing.paymentsConfigured && !promo?.free && (
              <p className="mt-4 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">Online payments are not configured yet. To start now, write to <a className="underline" href={`mailto:${CONTACT.email}`}>{CONTACT.email}</a> and we will activate your plan.</p>
            )}
            <label className="mt-4 flex items-start gap-2 text-sm text-ink-2">
              <input id="accept-terms" type="checkbox" className="mt-1" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
              <span>I agree to the <a className="underline" href="/terms" target="_blank" rel="noreferrer">Terms &amp; Conditions</a>, including section 6: I will add SOLLUNA as a user on my seller accounts and allow SOLLUNA&rsquo;s automated tools to work there for my plan.</span>
            </label>
            {promo?.free ? (
              <button className="btn-primary mt-4 w-full" disabled={!agreed || busy !== null} onClick={() => startCheckout(plan.code, onDone, setBusy, promo.code)}>
                {busy === plan.code ? 'Activating…' : `Activate ${plan.name} with promo code`}
              </button>
            ) : (
              <button className="btn-primary mt-4 w-full" disabled={!agreed || !billing.paymentsConfigured || !billing.profileComplete || busy !== null} onClick={() => startCheckout(plan.code, onDone, setBusy, promo?.code)}>
                {busy === plan.code ? 'Opening checkout…' : `Pay & activate ${plan.name}`}
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

function BillingTab({ billing, plans, current, preselect, onDone }: { billing: Billing; plans: Plan[]; current?: string; preselect: string | null; onDone: (m: { kind: 'ok' | 'err'; text: string }) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const sorted = useMemo(() => plans, [plans]);

  const choose = (code: string) => startCheckout(code, onDone, setBusy);

  return (
    <div className="space-y-8">
      <h1 className="font-display text-3xl">Billing</h1>
      {!billing.paymentsConfigured && <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">Online payments are not configured yet. Please contact SOLLUNA to activate your plan.</p>}
      <BillingProfileForm billing={billing} onSaved={(m) => onDone(m)} />
      <div className="grid gap-4 md:grid-cols-3">
        {sorted.map((p) => (
          <div key={p.code} className={`card p-6 ${preselect === p.code ? 'ring-2 ring-sun' : ''}`}>
            <p className="label">{p.name}</p>
            <p className="font-display text-3xl">{inr(p.pricePaise)}<span className="font-sans text-sm text-ink-3"> /month + GST</span></p>
            <p className="mt-1 text-xs text-ink-3">{p.features.filter((f) => f.enabled).length} of {p.features.length} services</p>
            {billing.profileComplete && billing.gst.supplierState && (
              <p className="mt-3 rounded-lg bg-ivory px-3 py-2 text-xs text-ink-2" data-testid={`total-${p.code}`}>
                Payable <strong>{inrExact(gstTotal(p.pricePaise, billing).total)}</strong> incl. {gstTotal(p.pricePaise, billing).label}
              </p>
            )}
            <button className="btn-primary mt-5 w-full" disabled={!billing.paymentsConfigured || !billing.profileComplete || busy !== null} onClick={() => choose(p.code)}>
              {busy === p.code ? 'Opening checkout…' : current === p.code ? 'Renew' : current ? `Switch to ${p.name}` : `Choose ${p.name}`}
            </button>
          </div>
        ))}
      </div>
      <CancelPlan billing={billing} onDone={onDone} />
      <section className="card overflow-x-auto p-6">
        <h2 className="font-semibold">Payments</h2>
        <table className="mt-3 w-full min-w-[480px] text-sm">
          <tbody>
            {billing.payments.map((p) => (
              <tr key={p.id} className="border-t border-ink/5"><td className="py-2">{new Date(p.createdAt).toLocaleString('en-IN')}</td><td>{inrExact(p.amountPaise)}</td><td><Status s={p.status} /></td><td className="text-xs text-ink-3">{p.failureReason}</td></tr>
            ))}
            {!billing.payments.length && <tr><td className="py-2 text-ink-3">No payments yet.</td></tr>}
          </tbody>
        </table>
      </section>
      <section className="card overflow-x-auto p-6">
        <h2 className="font-semibold">Invoices</h2>
        <table className="mt-3 w-full min-w-[480px] text-sm">
          <tbody>
            {billing.invoices.map((i) => (
              <tr key={i.id} className="border-t border-ink/5">
                <td className="py-2 font-medium">{i.number}</td><td>{new Date(i.issuedAt).toLocaleDateString('en-IN')}</td>
                <td>{inrExact(i.amountPaise)}</td><td className="text-ink-3">GST {inrExact(i.gstPaise)}</td>
                <td className="text-right"><Link className="font-semibold underline" href={`/invoices/${i.id}`}>View tax invoice</Link></td>
              </tr>
            ))}
            {!billing.invoices.length && <tr><td className="py-2 text-ink-3">No invoices yet.</td></tr>}
          </tbody>
        </table>
      </section>
    </div>
  );
}

const inrExact = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Mirrors the server's GST calculation (apps/api/src/billing/gst.ts) for the pre-checkout total. */
function gstTotal(taxable: number, b: Billing) {
  const intra = b.gst.supplierState === b.profile.stateCode;
  const half = Math.round((taxable * b.gst.rateBps) / 2 / 10_000);
  const tax = intra ? half * 2 : Math.round((taxable * b.gst.rateBps) / 10_000);
  const pct = b.gst.rateBps / 100;
  return { total: taxable + tax, label: intra ? `CGST ${pct / 2}% + SGST ${pct / 2}%` : `IGST ${pct}%` };
}

function BillingProfileForm({ billing, onSaved }: { billing: Billing; onSaved: (m: { kind: 'ok' | 'err'; text: string }) => void }) {
  const p = billing.profile;
  const [editing, setEditing] = useState(!billing.profileComplete);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!editing) {
    return (
      <section className="card flex flex-wrap items-start justify-between gap-4 p-6">
        <div className="text-sm">
          <p className="label">Billed to (on your GST invoice)</p>
          <p className="font-semibold">{p.legalName}</p>
          <p className="text-ink-3">{p.address}, {p.city} {p.pincode} · {billing.states[p.stateCode ?? '']}</p>
          <p className="text-ink-3">{p.gstin ? `GSTIN ${p.gstin}` : 'Unregistered (no GSTIN)'}</p>
        </div>
        <button className="btn-ghost py-1.5 text-xs" onClick={() => setEditing(true)}>Edit billing details</button>
      </section>
    );
  }
  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body = Object.fromEntries([...f.entries()].map(([k, v]) => [k, String(v).trim()]).filter(([, v]) => v !== ''));
    setBusy(true); setError(null);
    try {
      await api('/billing/profile', { method: 'PATCH', body });
      setEditing(false);
      onSaved({ kind: 'ok', text: 'Billing details saved.' });
    } catch (err) {
      const e = err as ApiError;
      setError(e.issues?.length ? e.issues.map((i) => i.message).join(' · ') : e.message);
    }
    setBusy(false);
  }
  return (
    <form onSubmit={save} className="card space-y-4 p-6" aria-label="Billing details">
      <div><h2 className="font-semibold">Billing details for your GST invoice</h2><p className="text-xs text-ink-3">Add your GSTIN to claim input tax credit. Without a GSTIN, select your state; it decides CGST + SGST or IGST.</p></div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="sm:col-span-2"><label className="label" htmlFor="legalName">Business name (printed on your GST invoice)</label><input id="legalName" name="legalName" className="input" required defaultValue={p.legalName ?? ''} placeholder="As on your GST certificate, or your name" /></div>
        <div><label className="label" htmlFor="gstin">GSTIN (optional)</label><input id="gstin" name="gstin" className="input uppercase" defaultValue={p.gstin ?? ''} placeholder="24ABCDE1234F1Z6" /></div>
        <div><label className="label" htmlFor="stateCode">State</label>
          <select id="stateCode" name="stateCode" className="input" defaultValue={p.stateCode ?? ''}>
            <option value="">Select state</option>
            {Object.entries(billing.states).sort(([a], [b]) => a.localeCompare(b)).map(([c, n]) => <option key={c} value={c}>{c} · {n}</option>)}
          </select></div>
        <div className="sm:col-span-2"><label className="label" htmlFor="address">Billing address</label><input id="address" name="address" className="input" required defaultValue={p.address ?? ''} /></div>
        <div><label className="label" htmlFor="city">City</label><input id="city" name="city" className="input" required defaultValue={p.city ?? ''} /></div>
        <div><label className="label" htmlFor="pincode">PIN code</label><input id="pincode" name="pincode" className="input" required inputMode="numeric" defaultValue={p.pincode ?? ''} /></div>
      </div>
      {error && <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
      <div className="flex gap-2"><button className="btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save billing details'}</button>{billing.profileComplete && <button type="button" className="btn-ghost" onClick={() => setEditing(false)}>Cancel</button>}</div>
    </form>
  );
}

function CancelPlan({ billing, onDone }: { billing: Billing; onDone: (m: { kind: 'ok' | 'err'; text: string }) => void }) {
  const sub = billing.subscriptions.find((x) => x.status === 'ACTIVE' || x.status === 'GRACE_PERIOD');
  const [confirming, setConfirming] = useState(false);
  if (!sub) return null;
  const end = sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd).toLocaleDateString('en-IN', { dateStyle: 'medium' }) : '';
  async function set(cancel: boolean, reason?: string) {
    try { await api('/billing/cancel', { method: 'POST', body: { cancel, reason } }); onDone({ kind: 'ok', text: cancel ? `Cancellation scheduled. ${sub!.plan.name} stays active until ${end}.` : 'Cancellation withdrawn. Your plan continues.' }); }
    catch (e) { onDone({ kind: 'err', text: (e as Error).message }); }
    setConfirming(false);
  }
  return (
    <section className="card flex flex-wrap items-center justify-between gap-3 p-6">
      <div className="text-sm">
        <p className="font-semibold">{sub.plan.name} plan · {sub.cancelAtPeriodEnd ? <span className="text-amber-800">ends {end}</span> : <>paid until {end}</>}</p>
        <p className="text-xs text-ink-3">{sub.cancelAtPeriodEnd ? 'Your plan will not renew. You keep access to reports, documents and chat history.' : 'Plans are paid monthly. Renew from the plan cards above before the date to avoid interruption.'}</p>
      </div>
      {sub.cancelAtPeriodEnd ? <button className="btn-ghost py-1.5 text-xs" onClick={() => set(false)}>Keep my plan</button> : confirming ? (
        <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); set(true, String(new FormData(e.currentTarget).get('reason') ?? '') || undefined); }}>
          <input name="reason" className="input py-1.5 text-xs" placeholder="Reason (optional)" aria-label="Cancellation reason" />
          <button className="btn-ghost py-1.5 text-xs text-red-800">Confirm cancel at period end</button>
          <button type="button" className="py-1.5 text-xs underline" onClick={() => setConfirming(false)}>Back</button>
        </form>
      ) : <button className="btn-ghost py-1.5 text-xs" onClick={() => setConfirming(true)}>Cancel at period end</button>}
    </section>
  );
}
