'use client';
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { Logo } from './Logo';
import { Status } from './Dashboard';
import { ChatPanel, DocumentsPanel, uploadFile } from './Chat';
import { OwnerChat } from './OwnerChat';
import { OpsReporting } from './Reporting';
import { OpsTickets } from './Tickets';
import { OpsClients } from './OpsClients';
import { AdminConsole, PaymentsPanel } from './Admin';
import { AccountSettings, TwoFactor, type MeFull } from './Settings';
import { Flash, NotificationBell, type FlashMsg } from './ui';

interface QueueTask { id: string; title: string; status: string; priority: string; skill: string; featureKey: string; marketplace: string | null; organization: { legalName: string; brandName: string | null }; request: { title: string } | null; createdAt: string }
interface Context {
  task: QueueTask & { stepKey: string | null; blocker: string | null; evidence: Record<string, unknown> | null; requiredInputs: Record<string, unknown> | null };
  client: { id: string; legalName: string; brandName: string | null; plan: { code: string; name: string } | null };
  skill: { name: string; description: string; instructions: string };
  connectors: string[];
  completionRequirements: { approvedOutputHosts: string[]; outcomes: string[] | null; approvalParametersRequired: boolean };
  allowedTransitions: string[];
}

const CONNECTOR_LABEL: Record<string, string> = { GOOGLE_DRIVE: 'Google Drive', GOOGLE_SHEETS: 'Google Sheets', ZAPIER_GMAIL: 'Gmail (Zapier)', CLAUDE_DOCS: 'Claude Docs' };
const NEEDS_BLOCKER = ['BLOCKED', 'AWAITING_INFORMATION', 'PARTIALLY_COMPLETED'];
const NEEDS_EVIDENCE = ['COMPLETED', 'PARTIALLY_COMPLETED'];
type View = 'tasks' | 'inbox' | 'reports' | 'tickets' | 'clients' | 'admin' | 'payments' | 'settings';
const VIEWS: View[] = ['tasks', 'inbox', 'reports', 'tickets', 'clients', 'admin', 'payments', 'settings'];
// The open page, client and chat live in the URL, so a refresh stays where you were (owner, 11 Dec 2026).
const urlGet = (k: string) => (typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get(k));
function urlSet(vals: Record<string, string | null>) {
  if (typeof window === 'undefined') return;
  const u = new URL(window.location.href);
  for (const [k, v] of Object.entries(vals)) { if (v) u.searchParams.set(k, v); else u.searchParams.delete(k); }
  window.history.replaceState(null, '', u);
}

export function Ops() {
  const router = useRouter();
  const [me, setMe] = useState<{ name: string; staffRole: string } | null>(null);
  const [full, setFull] = useState<MeFull | null>(null);
  const [staffList, setStaffList] = useState<{ id: string; name: string; staffRole: string }[]>([]);
  const [flash, setFlash] = useState<FlashMsg>(null);
  const [queue, setQueue] = useState<QueueTask[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [ctx, setCtx] = useState<Context | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>('tasks');

  const loadQueue = useCallback(async () => {
    try {
      const m = await api<MeFull>('/auth/me');
      if (m.user.type !== 'STAFF') { router.replace('/dashboard'); return; }
      setMe({ name: m.user.name, staffRole: m.user.staffRole! });
      setFull(m);
      if (m.user.twoFactorRequired) return; // enrolment first — the API refuses everything else
      setQueue(await api<QueueTask[]>('/ops/tasks'));
      if (['SUPER_ADMIN', 'OPERATIONS_MANAGER'].includes(m.user.staffRole!)) api<{ id: string; name: string; staffRole: string }[]>('/admin/staff').then(setStaffList).catch(() => undefined);
    } catch (e) {
      if ((e as ApiError).status === 401) router.replace('/login'); else setError((e as Error).message);
    }
  }, [router]);

  useEffect(() => { loadQueue(); }, [loadQueue]);
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    const v = urlGet('view') as View | null; if (v && VIEWS.includes(v)) setView(v);
    const t = urlGet('task'); if (t) setSelected(t);
    setRestored(true);
  }, []);
  useEffect(() => { if (restored) urlSet({ view: view === 'tasks' ? null : view, task: view === 'tasks' ? selected : null }); }, [restored, view, selected]);
  useEffect(() => {
    if (!selected) { setCtx(null); return; }
    api<Context>(`/ops/tasks/${selected}/context`).then(setCtx).catch((e) => setError(e.message));
  }, [selected]);

  if (!me || !full) return <main className="flex min-h-screen items-center justify-center text-ink-3">{error ?? 'Loading…'}</main>;

  if (full.user.twoFactorRequired) {
    return (
      <main className="mx-auto max-w-xl space-y-4 px-4 py-16">
        <Logo />
        <h1 className="font-display text-3xl">Secure your admin account</h1>
        <p className="text-sm text-ink-3">Super admin accounts must use two-factor authentication before the console opens.</p>
        <Flash msg={flash} onClose={() => setFlash(null)} />
        <TwoFactor me={full} forced onDone={(m) => { setFlash(m); if (m?.kind === 'ok' && /is on/.test(m.text)) setTimeout(() => window.location.reload(), 800); }} />
        <button className="text-sm underline" onClick={async () => { await api('/auth/logout', { method: 'POST' }); router.replace('/login'); }}>Sign out</button>
      </main>
    );
  }
  const role = me.staffRole;
  const views: [View, string][] = [
    ['tasks', 'Task queue'], ['inbox', 'Client inbox'], ['tickets', 'Tickets'], ['clients', 'Client workspace'],
    ...(['SUPER_ADMIN', 'OPERATIONS_MANAGER', 'ACCOUNTS_EXECUTIVE'].includes(role) ? [['reports', 'Reporting'] as [View, string]] : []),
    ...(role === 'ACCOUNTS_EXECUTIVE' ? [['payments', 'Payments'] as [View, string]] : []),
    ...(['SUPER_ADMIN', 'OPERATIONS_MANAGER'].includes(role) ? [['admin', 'Admin'] as [View, string]] : []),
    ['settings', 'My account'],
  ];

  return (
    <div className="min-h-screen">
      <header className="border-b border-ink/10 bg-ink">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-4 sm:px-6">
          <div className="flex items-center gap-4"><Logo light href="/ops" onClick={() => setView('inbox')} /><span className="chip bg-sun/20 text-sun-2">Operations</span></div>
          <div className="flex items-center gap-3 text-sm text-ivory/70">
            <span className="hidden sm:inline">{me.name} · {me.staffRole.replace(/_/g, ' ').toLowerCase()}</span>
            <NotificationBell dark />
            <button className="btn border border-ivory/20 py-1.5 text-ivory" onClick={async () => { await api('/auth/logout', { method: 'POST' }); router.replace('/login'); }}>Sign out</button>
          </div>
        </div>
      </header>
      <nav className="mx-auto flex max-w-7xl flex-wrap gap-1 px-4 pt-4 sm:px-6" aria-label="Operations">
        {views.map(([v, label]) => (
          <button key={v} onClick={() => setView(v)} className={view === v ? 'btn-primary py-1.5 text-xs' : 'btn-ghost py-1.5 text-xs'}>{label}</button>
        ))}
      </nav>
      {view === 'tickets' ? <OpsTickets staff={staffList} /> : view === 'clients' ? <OpsClients /> : view === 'admin' ? <AdminConsole role={role} /> : view === 'payments' ? <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6"><h1 className="mb-4 font-display text-2xl">Payments</h1><PaymentsPanel /></main> : view === 'settings' ? <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6"><Flash msg={flash} onClose={() => setFlash(null)} /><AccountSettings me={full} onDone={(m) => { setFlash(m); api<MeFull>('/auth/me').then(setFull).catch(() => undefined); }} /></main> : view === 'reports' ? <OpsReporting /> : view === 'inbox' ? <Inbox canAssign={['SUPER_ADMIN', 'OPERATIONS_MANAGER'].includes(me.staffRole)} owner={role === 'SUPER_ADMIN'} /> : (
      <main className="mx-auto grid max-w-7xl gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <section>
          <div className="mb-3 flex items-center justify-between"><h1 className="font-display text-2xl">Task queue</h1><button className="btn-ghost py-1.5 text-xs" onClick={loadQueue}>Refresh</button></div>
          {error && <p role="alert" className="mb-3 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
          <ul className="space-y-2">
            {queue.map((t) => (
              <li key={t.id}>
                <button onClick={() => { setSelected(t.id); setError(null); }} className={`card w-full p-4 text-left transition hover:border-sun ${selected === t.id ? 'border-sun ring-1 ring-sun' : ''}`}>
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm font-semibold">{t.title}</p>
                    <span className={`chip ${t.priority === 'P1' ? 'bg-red-50 text-red-800' : t.priority === 'P2' ? 'bg-amber-50 text-amber-800' : 'bg-ink/5 text-ink-3'}`}>{t.priority}</span>
                  </div>
                  <p className="mt-1 text-xs text-ink-3">{t.organization.brandName ?? t.organization.legalName}{t.marketplace ? ` · ${t.marketplace}` : ''} · {t.skill}</p>
                  <div className="mt-2"><Status s={t.status} /></div>
                </button>
              </li>
            ))}
            {!queue.length && <li className="card p-6 text-sm text-ink-3">No open tasks for your role.</li>}
          </ul>
        </section>
        <section>{ctx ? <TaskPanel ctx={ctx} onChanged={async () => { await loadQueue(); setCtx(await api<Context>(`/ops/tasks/${ctx.task.id}/context`)); }} /> : <div className="card p-10 text-center text-sm text-ink-3">Select a task to see its client, skill procedure and completion requirements.</div>}</section>
      </main>
      )}
    </div>
  );
}

interface InboxRow { organizationId: string; name: string; unread: number; waitingMinutes: number; overdue: boolean; managers: { id: string; name: string }[]; plan: { name: string; status: string } | null; last: { body: string; senderType: string; createdAt: string } | null }

/** Running plan next to the client's name, so the team knows what is included (Reseller / Growth / Premium). */
function PlanChip({ plan, big }: { plan: { name: string; status: string } | null; big?: boolean }) {
  const size = big ? 'px-3 py-1 text-sm' : 'px-2 py-0.5 text-[11px]';
  if (!plan) return <span className={`rounded-full bg-ink/5 font-medium text-ink-3 ${size}`}>No plan</span>;
  const live = plan.status === 'ACTIVE';
  const tone = live ? 'bg-emerald-50 text-emerald-800' : plan.status === 'GRACE_PERIOD' || plan.status === 'PAST_DUE' ? 'bg-amber-50 text-amber-800' : 'bg-ink/5 text-ink-3';
  const label = live ? 'Running' : plan.status === 'AWAITING_PAYMENT' || plan.status === 'PENDING_PAYMENT' ? 'awaiting payment' : plan.status.toLowerCase().replace(/_/g, ' ');
  return <span className={`rounded-full font-medium ${tone} ${size}`}>{plan.name} · {label}</span>;
}

function Inbox({ canAssign, owner }: { canAssign: boolean; owner: boolean }) {
  const [rows, setRows] = useState<InboxRow[]>([]);
  const [pane, setPane] = useState<'client' | 'owner'>('client');
  const [org, setOrg] = useState<string | null>(null);
  const [side, setSide] = useState<'request' | 'documents' | null>(null);
  const [restored, setRestored] = useState(false);
  useEffect(() => { const o = urlGet('client'); if (o) setOrg(o); if (urlGet('chat') === 'owner') setPane('owner'); setRestored(true); }, []);
  useEffect(() => { if (restored) urlSet({ client: org, chat: pane === 'owner' ? 'owner' : null }); }, [restored, org, pane]);
  const load = useCallback(() => api<InboxRow[]>('/ops/chats').then(setRows).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  const current = rows.find((r) => r.organizationId === org);
  const wait = (m: number) => (m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} d`);
  return (
    <main className="mx-auto grid max-w-7xl gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
      <section>
        <h1 className="mb-3 font-display text-2xl">Client inbox</h1>
        <ul className="space-y-2">
          {rows.map((r) => (
            <li key={r.organizationId}>
              <button onClick={() => { setOrg(r.organizationId); setSide(null); }} className={`card w-full p-4 text-left hover:border-sun ${org === r.organizationId ? 'border-sun ring-1 ring-sun' : ''}`} data-testid="inbox-row">
                <div className="flex items-center justify-between gap-2">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">{r.name} <PlanChip plan={r.plan} /></p>
                  {r.unread > 0 && <span className={`chip ${r.overdue ? 'bg-red-50 text-red-800' : 'bg-sun text-ink'}`}>{r.unread} new · {wait(r.waitingMinutes)}</span>}
                </div>
                <p className="mt-1 line-clamp-1 text-xs text-ink-3">{r.last ? `${r.last.senderType === 'CUSTOMER' ? '' : 'You: '}${r.last.body || 'Attachment'}` : 'No messages yet'}</p>
                <p className="mt-1 text-[11px] text-ink-3">Manager: {r.managers.map((m) => m.name).join(', ') || 'Unassigned'}</p>
              </button>
            </li>
          ))}
          {!rows.length && <li className="card p-6 text-sm text-ink-3">No client conversations assigned to you.</li>}
        </ul>
      </section>
      <section className="space-y-4">
        {org && current ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex flex-wrap items-center gap-3 font-display text-xl">{current.name} <PlanChip plan={current.plan} big /></h2>
              <div className="flex flex-wrap gap-2">
                <button className="btn-ghost py-1.5 text-xs" onClick={() => setSide(side === 'request' ? null : 'request')}>Log request</button>
                <button className="btn-ghost py-1.5 text-xs" onClick={() => setSide(side === 'documents' ? null : 'documents')}>Documents</button>
                {canAssign && <AssignManager orgId={org} onDone={load} />}
              </div>
            </div>
            {side === 'request' && <LogRequest orgId={org} onDone={() => setSide(null)} />}
            {side === 'documents' && <DocumentsPanel orgId={org} staff />}
            {owner && (
              <div className="flex gap-2" role="tablist" aria-label="Chat">
                <button role="tab" aria-selected={pane === 'client'} className={`rounded-full border px-5 py-2.5 text-sm font-semibold ${pane === 'client' ? 'border-ink bg-ink text-white' : 'border-ink/15 bg-white hover:border-ink/40'}`} onClick={() => setPane('client')}>Client ↔ Manager</button>
                <button role="tab" aria-selected={pane === 'owner'} className={`rounded-full border px-5 py-2.5 text-sm font-semibold ${pane === 'owner' ? 'border-ink bg-ink text-white' : 'border-ink/15 bg-white hover:border-ink/40'}`} onClick={() => setPane('owner')}>Me ↔ Manager (private)</button>
              </div>
            )}
            {owner && pane === 'owner' ? <OwnerChat key={`owner-${org}`} orgId={org} /> : <ChatPanel key={org} mode="staff" orgId={org} onActivity={load} />}
          </>
        ) : <div className="card p-10 text-center text-sm text-ink-3">Select a client conversation.</div>}
      </section>
    </main>
  );
}

function AssignManager({ orgId, onDone }: { orgId: string; onDone: () => void }) {
  const [staff, setStaff] = useState<{ id: string; name: string; staffRole: string }[]>([]);
  useEffect(() => { api<typeof staff>('/admin/staff').then(setStaff).catch(() => {}); }, []);
  return (
    <select aria-label="Assign manager" className="input w-auto py-1.5 text-xs" defaultValue="" onChange={async (e) => {
      if (!e.target.value) return;
      await api(`/admin/clients/${orgId}/managers`, { method: 'POST', body: { managerId: e.target.value } });
      e.target.value = '';
      onDone();
    }}>
      <option value="">Assign manager…</option>
      {staff.map((s) => <option key={s.id} value={s.id}>{s.name} · {s.staffRole.replace(/_/g, ' ').toLowerCase()}</option>)}
    </select>
  );
}

function LogRequest({ orgId, onDone }: { orgId: string; onDone: () => void }) {
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [options, setOptions] = useState<{ key: string; label: string }[]>([]);
  // The 28 services, straight from the API's plan catalog (single source of truth).
  useEffect(() => { api<{ features: { key: string; label: string }[] }[]>('/plans').then((p) => setOptions(p[0]?.features ?? [])).catch(() => {}); }, []);
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setError(null);
    try {
      const r = await api<{ update: { text: string; sections: { status: string } } }>(`/ops/chats/${orgId}/requests`, {
        method: 'POST', body: { featureKey: f.get('featureKey'), title: f.get('title'), marketplace: f.get('marketplace') || undefined, priority: f.get('priority'), details: { source: 'chat', notes: f.get('notes') } },
      });
      setResult(`Logged. Status: ${r.update.sections.status}. The client has been told in chat.`);
      setTimeout(onDone, 1500);
    } catch (err) { setError((err as Error).message); }
  }
  return (
    <form onSubmit={submit} className="card grid gap-3 p-5 sm:grid-cols-2" aria-label="Log request from chat">
      <div className="sm:col-span-2"><label className="label" htmlFor="lr-title">Request</label><input id="lr-title" name="title" className="input" required minLength={3} /></div>
      <div><label className="label" htmlFor="lr-feature">Service</label><select id="lr-feature" name="featureKey" className="input">{options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}</select></div>
      <div className="grid grid-cols-2 gap-2">
        <div><label className="label" htmlFor="lr-mp">Marketplace</label><select id="lr-mp" name="marketplace" className="input"><option value="">—</option><option value="AMAZON">Amazon</option><option value="FLIPKART">Flipkart</option></select></div>
        <div><label className="label" htmlFor="lr-priority">Priority</label><select id="lr-priority" name="priority" className="input" defaultValue="P3"><option>P1</option><option>P2</option><option>P3</option><option>P4</option></select></div>
      </div>
      <div className="sm:col-span-2"><label className="label" htmlFor="lr-notes">Details</label><textarea id="lr-notes" name="notes" className="input min-h-16" /></div>
      {(error || result) && <p role={error ? 'alert' : 'status'} className={`text-sm sm:col-span-2 ${error ? 'text-red-800' : 'text-emerald-800'}`}>{error ?? result}</p>}
      <button className="btn-primary sm:col-span-2 sm:justify-self-start">Log request</button>
    </form>
  );
}

function TaskPanel({ ctx, onChanged }: { ctx: Context; onChanged: () => Promise<void> }) {
  const [target, setTarget] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showSkill, setShowSkill] = useState(false);
  const req = ctx.completionRequirements;

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!target) return;
    const f = new FormData(e.currentTarget);
    const val = (k: string) => (String(f.get(k) ?? '').trim() || undefined);
    let approvalParameters: Record<string, unknown> | undefined;
    if (val('approvalParameters')) {
      try { approvalParameters = JSON.parse(val('approvalParameters')!); } catch { setError('Approval parameters must be valid JSON, e.g. {"dailyBudgetInr": 500}'); return; }
    }
    const evidence = NEEDS_EVIDENCE.includes(target)
      ? Object.fromEntries(Object.entries({ summary: val('summary'), outputUrl: val('outputUrl'), marketplaceRef: val('marketplaceRef'), outcome: val('outcome'), catalogId: val('catalogId'), confidence: val('confidence'), approvalParameters }).filter(([, v]) => v !== undefined))
      : undefined;
    setBusy(true); setError(null);
    try {
      await api(`/ops/tasks/${ctx.task.id}`, { method: 'PATCH', body: { status: target, blocker: val('blocker'), evidence } });
      setTarget(null);
      await onChanged();
    } catch (err) { setError((err as Error).message); }
    setBusy(false);
  }

  return (
    <div className="space-y-4">
      <div className="card p-6">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div><p className="label">Task</p><h2 className="font-display text-2xl">{ctx.task.title}</h2></div>
          <Status s={ctx.task.status} />
        </div>
        <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
          <div><dt className="label">Client</dt><dd>{ctx.client.brandName ?? ctx.client.legalName}</dd></div>
          <div><dt className="label">Plan</dt><dd>{ctx.client.plan?.name ?? 'No active plan'}</dd></div>
          <div><dt className="label">Request</dt><dd>{ctx.task.request?.title ?? '—'}</dd></div>
          <div><dt className="label">Use connectors</dt><dd className="flex flex-wrap gap-1">{ctx.connectors.map((c) => <span key={c} className="chip bg-moon/10 text-moon">{CONNECTOR_LABEL[c] ?? c}</span>)}</dd></div>
        </dl>
        {ctx.task.requiredInputs && Object.keys(ctx.task.requiredInputs).length > 0 && (
          <div className="mt-4 rounded-xl bg-ivory p-3 text-xs"><p className="label">Client details</p><pre className="whitespace-pre-wrap font-sans">{JSON.stringify(ctx.task.requiredInputs, null, 2)}</pre></div>
        )}
        {ctx.task.blocker && <p className="mt-4 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900">{ctx.task.blocker}</p>}
      </div>

      {ctx.task.stepKey === 'listing_images' && ctx.task.status !== 'COMPLETED' && ctx.task.status !== 'CANCELLED' && <ListingImages ctx={ctx} onChanged={onChanged} />}

      <div className="card p-6">
        <div className="flex items-center justify-between gap-2">
          <div><p className="label">Skill</p><p className="font-mono text-sm">{ctx.skill.name}</p></div>
          <button className="btn-ghost py-1.5 text-xs" onClick={() => setShowSkill(!showSkill)}>{showSkill ? 'Hide procedure' : 'Show procedure'}</button>
        </div>
        <p className="mt-2 text-sm text-ink-3">{ctx.skill.description}</p>
        {showSkill && <pre className="mt-4 max-h-[28rem] overflow-auto whitespace-pre-wrap rounded-xl bg-ivory p-4 text-xs leading-relaxed">{ctx.skill.instructions}</pre>}
      </div>

      <div className="card p-6">
        <p className="label">Move task</p>
        <div className="flex flex-wrap gap-2">
          {ctx.allowedTransitions.map((s) => <button key={s} onClick={() => { setTarget(s); setError(null); }} className={target === s ? 'btn-primary py-1.5 text-xs' : 'btn-ghost py-1.5 text-xs'}>{s.replace(/_/g, ' ').toLowerCase()}</button>)}
          {!ctx.allowedTransitions.length && <p className="text-sm text-ink-3">{ctx.task.status === 'AWAITING_CLIENT_APPROVAL' ? 'Waiting for the client to approve. Staff cannot approve on their behalf.' : 'No manual transitions from this status.'}</p>}
        </div>
        {target && (
          <form onSubmit={submit} className="mt-5 space-y-3">
            {NEEDS_EVIDENCE.includes(target) && (
              <>
                <div><label className="label" htmlFor="summary">What was verified *</label><textarea id="summary" name="summary" className="input min-h-20" required minLength={10} /></div>
                {target === 'COMPLETED' && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div><label className="label" htmlFor="outputUrl">Delivery link ({req.approvedOutputHosts.join(', ')})</label><input id="outputUrl" name="outputUrl" className="input" placeholder="https://drive.google.com/…" /></div>
                    <div><label className="label" htmlFor="marketplaceRef">or marketplace confirmation</label><input id="marketplaceRef" name="marketplaceRef" className="input" placeholder="Case / feed / campaign ID" /></div>
                  </div>
                )}
                {req.outcomes && target === 'COMPLETED' && (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div><label className="label" htmlFor="outcome">Outcome *</label><select id="outcome" name="outcome" className="input" required>{req.outcomes.map((o) => <option key={o}>{o}</option>)}</select></div>
                    <div><label className="label" htmlFor="catalogId">ASIN / FSN</label><input id="catalogId" name="catalogId" className="input" /></div>
                    <div><label className="label" htmlFor="confidence">Match confidence</label><select id="confidence" name="confidence" className="input"><option value="">—</option><option>EXACT_VERIFIED</option><option>HIGH_CONFIDENCE</option><option>REVIEW_REQUIRED</option></select></div>
                  </div>
                )}
                {req.approvalParametersRequired && target === 'COMPLETED' && (
                  <div><label className="label" htmlFor="approvalParameters">Parameters the client must approve (JSON) *</label><textarea id="approvalParameters" name="approvalParameters" className="input min-h-16 font-mono text-xs" placeholder='{"dailyBudgetInr": 500, "durationDays": 30}' /></div>
                )}
              </>
            )}
            {NEEDS_BLOCKER.includes(target) && <div><label className="label" htmlFor="blocker">{target === 'AWAITING_INFORMATION' ? 'What the client must provide *' : 'Blocker *'}</label><input id="blocker" name="blocker" className="input" required minLength={3} /></div>}
            {error && <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
            <button className="btn-primary" disabled={busy}>{busy ? 'Saving…' : `Confirm: ${target.replace(/_/g, ' ').toLowerCase()}`}</button>
          </form>
        )}
      </div>
    </div>
  );
}

/** Flipkart new listing: SOLLUNA uploads the listing images here; the bot then creates the listing and sends it to QC. */
function ListingImages({ ctx, onChanged }: { ctx: Context; onChanged: () => Promise<void> }) {
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const add = (list: FileList | null) => setFiles((f) => [...f, ...Array.from(list ?? []).filter((x) => x.type.startsWith('image/'))].slice(0, 10));
  const move = (i: number, d: number) => setFiles((f) => { const n = [...f]; const j = i + d; if (j < 0 || j >= n.length) return f; [n[i], n[j]] = [n[j], n[i]]; return n; });
  const clientPhotos = String((ctx.task.requiredInputs as Record<string, unknown> | null)?.clientPhotos ?? '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 10);
  async function useClient() {
    setBusy(true); setMsg(null);
    try {
      await api(`/ops/tasks/${ctx.task.id}/listing-images`, { method: 'POST', body: { documentIds: clientPhotos } });
      setMsg('Client photos used. The bot is creating the listing on Flipkart now.');
      await onChanged();
    } catch (e) { setMsg((e as Error).message); }
    setBusy(false);
  }
  async function send() {
    if (!files.length) return;
    setBusy(true); setMsg(null);
    try {
      const ids: string[] = [];
      for (const [i, f] of files.entries()) {
        setMsg(`Uploading ${i + 1} of ${files.length}…`);
        ids.push((await uploadFile(f, { organizationId: ctx.client.id, kind: 'CHAT_ATTACHMENT', visibility: 'INTERNAL', title: `Listing image ${i + 1}` })).id);
      }
      await api(`/ops/tasks/${ctx.task.id}/listing-images`, { method: 'POST', body: { documentIds: ids } });
      setMsg('Images saved. The bot is creating the listing on Flipkart now.');
      setFiles([]);
      await onChanged();
    } catch (e) { setMsg((e as Error).message); }
    setBusy(false);
  }
  return (
    <div className="card p-6">
      <p className="label">Listing images</p>
      <p className="mt-1 text-sm text-ink-3">Upload in the order they should appear on Flipkart. The first is the main image (white background, 1000 px or more). Up to 10.</p>
      {clientPhotos.length > 0 && (
        <div className="mt-3 rounded-xl border border-ink/10 p-3">
          <p className="text-sm font-medium">Photos the client sent ({clientPhotos.length})</p>
          <ol className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-5">
            {clientPhotos.map((id, i) => (
              <li key={id} className="text-xs">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <a href={`/api/documents/${id}/download`} target="_blank" rel="noreferrer"><img src={`/api/documents/${id}/download`} alt={`Client photo ${i + 1}`} className="aspect-square w-full rounded-lg bg-white object-contain" /></a>
                <p className="mt-1">{i === 0 ? 'Main' : i + 1}</p>
              </li>
            ))}
          </ol>
          <button className="btn-primary mt-3" disabled={busy} onClick={() => useClient()}>{busy ? 'Starting…' : 'Use these photos & start the bot'}</button>
        </div>
      )}
      <label className="btn-ghost mt-3 inline-flex cursor-pointer py-1.5 text-xs">
        Add images
        <input type="file" accept="image/*" multiple className="hidden" onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
      </label>
      {files.length > 0 && (
        <ol className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`} className="rounded-xl border border-ink/10 p-2 text-xs">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={URL.createObjectURL(f)} alt={f.name} className="aspect-square w-full rounded-lg object-contain bg-white" />
              <p className="mt-1 truncate">{i === 0 ? 'Main · ' : `${i + 1} · `}{f.name}</p>
              <div className="mt-1 flex gap-1">
                <button type="button" className="btn-ghost px-2 py-0.5" disabled={i === 0} onClick={() => move(i, -1)}>←</button>
                <button type="button" className="btn-ghost px-2 py-0.5" disabled={i === files.length - 1} onClick={() => move(i, 1)}>→</button>
                <button type="button" className="btn-ghost px-2 py-0.5" onClick={() => setFiles((x) => x.filter((_, k) => k !== i))}>Remove</button>
              </div>
            </li>
          ))}
        </ol>
      )}
      <button className="btn-primary mt-4" disabled={busy || !files.length} onClick={send}>{busy ? 'Uploading…' : `Upload ${files.length || ''} image${files.length === 1 ? '' : 's'} & start the bot`}</button>
      {msg && <p className="mt-2 text-sm text-ink-3">{msg}</p>}
    </div>
  );
}
