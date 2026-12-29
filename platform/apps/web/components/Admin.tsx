'use client';
import { useState } from 'react';
import Link from 'next/link';
import { api, inr, SECTION_LABEL } from '@/lib/api';
import { Empty, Flash, Modal, Status, SubTabs, d, dt, errText, formBody, human, inrExact, useApi, type FlashMsg } from './ui';

interface Overview { clients: number; activeSubscriptions: number; byPlan: Record<string, number>; grace: number; pastDue: number; mrrPaise: number; revenue30: { taxablePaise: number; collectedPaise: number; payments: number }; failedPayments30: number; openTickets: number; overdueP1: number; openTasks: number; blockedTasks: number; newInquiries: number; staff: number }
interface Client { id: string; name: string; legalName: string; gstin: string | null; contactEmail: string; contactPhone: string; isSuspended: boolean; suspendedReason: string | null; onboardedAt: string | null; createdAt: string; invitedPlanCode: string | null; plan: { name: string; code: string; status: string; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean } | null; managers: { id: string; name: string; staffRole: string }[]; openTickets: number; openTasks: number }
interface Staff { id: string; name: string; email: string; staffRole: string; isActive: boolean; twoFactorEnabled: boolean; lastLoginAt: string | null; clients: number; openTasks: number; openTickets: number }
interface PlanRow { code: string; name: string; pricePaise: number; isActive: boolean; activeSubscriptions: number; features: { key: string; label: string; section: string; enabled: boolean; limitValue: number | null; metered: boolean }[] }
interface Payment { id: string; amountPaise: number; taxablePaise: number; taxPaise: number; status: string; failureReason: string | null; createdAt: string; verifiedAt: string | null; razorpayOrderId: string | null; razorpayPaymentId: string | null; organization: { legalName: string; brandName: string | null }; invoice: { id: string; number: string } | null }
interface Audit { id: string; action: string; entity: string; entityId: string | null; actorType: string; organizationId: string | null; createdAt: string; ip: string | null; before: unknown; after: unknown; actor: { name: string; email: string; staffRole: string | null } | null }
interface Inquiry { id: string; name: string; email: string; phone: string | null; business: string | null; topic: string; message: string; status: string; createdAt: string }

const ROLES = ['SUPER_ADMIN', 'OPERATIONS_MANAGER', 'LISTING_EXECUTIVE', 'ADS_MANAGER', 'SUPPORT_EXECUTIVE', 'ACCOUNTS_EXECUTIVE'];

export function AdminConsole({ role }: { role: string }) {
  const superAdmin = role === 'SUPER_ADMIN';
  const tabs = [['overview', 'Overview'], ['clients', 'Clients'], ['team', 'Team'], ['plans', 'Plans'], ['payments', 'Payments'], ['manager-cost', 'Manager cost'], ['ops-mail', 'Ops mailbox'], ['inquiries', 'Enquiries'], ['announce', 'Announcements'], ...(superAdmin ? [['launch', 'Launch check'] as const, ['database', 'Database'] as const, ['portal-bot', 'Portal bot'] as const, ['bot-time', 'Bot time'] as const, ['promo', 'Promo codes'] as const, ['audit', 'Audit log'] as const] : [])] as const;
  const [tab, setTab] = useState<string>('overview');
  const [flash, setFlash] = useState<FlashMsg>(null);
  return (
    <main className="mx-auto max-w-7xl space-y-5 px-4 py-6 sm:px-6">
      <h1 className="font-display text-2xl">Admin</h1>
      <SubTabs tabs={tabs as unknown as readonly (readonly [string, string])[]} value={tab} onChange={setTab} />
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {tab === 'overview' && <OverviewPanel />}
      {tab === 'clients' && <ClientsPanel onFlash={setFlash} />}
      {tab === 'team' && <TeamPanel superAdmin={superAdmin} onFlash={setFlash} />}
      {tab === 'plans' && <PlansPanel superAdmin={superAdmin} onFlash={setFlash} />}
      {tab === 'payments' && <PaymentsPanel />}
      {tab === 'manager-cost' && <ManagerCostPanel />}
      {tab === 'ops-mail' && <OpsMailPanel />}
      {tab === 'inquiries' && <InquiriesPanel onFlash={setFlash} />}
      {tab === 'announce' && <AnnouncePanel onFlash={setFlash} />}
      {tab === 'launch' && superAdmin && <LaunchPanel />}
      {tab === 'database' && superAdmin && <DatabasePanel />}
      {tab === 'bot-time' && superAdmin && <BotTimePanel />}
      {tab === 'portal-bot' && superAdmin && <PortalBotPanel onFlash={setFlash} />}
      {tab === 'promo' && superAdmin && <PromoPanel onFlash={setFlash} />}
      {tab === 'audit' && superAdmin && <AuditPanel />}
    </main>
  );
}

function Kpi({ label, value, sub, alert }: { label: string; value: string | number; sub?: string; alert?: boolean }) {
  return <div className={`card p-5 ${alert ? 'ring-2 ring-red-300' : ''}`}><p className="label">{label}</p><p className="font-display text-3xl">{value}</p>{sub && <p className="mt-1 text-xs text-ink-3">{sub}</p>}</div>;
}

function OverviewPanel() {
  const o = useApi<Overview>('/admin/overview');
  if (!o.data) return <Empty>{o.error ?? 'Loading…'}</Empty>;
  const x = o.data;
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi label="MRR (excl. GST)" value={inr(x.mrrPaise)} sub={`${x.activeSubscriptions} active · ${Object.entries(x.byPlan).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none'}`} />
        <Kpi label="Collected, last 30 days" value={inr(x.revenue30.collectedPaise)} sub={`${x.revenue30.payments} payments · ${inr(x.revenue30.taxablePaise)} taxable`} />
        <Kpi label="Clients" value={x.clients} sub={`${x.grace} in grace · ${x.pastDue} past due`} alert={x.pastDue > 0} />
        <Kpi label="Failed payments (30 d)" value={x.failedPayments30} alert={x.failedPayments30 > 0} />
        <Kpi label="Open tickets" value={x.openTickets} sub={x.overdueP1 ? `${x.overdueP1} P1 past 30 min` : 'No P1 overdue'} alert={x.overdueP1 > 0} />
        <Kpi label="Open tasks" value={x.openTasks} sub={`${x.blockedTasks} blocked`} alert={x.blockedTasks > 0} />
        <Kpi label="New enquiries" value={x.newInquiries} alert={x.newInquiries > 0} />
        <Kpi label="Active staff" value={x.staff} />
      </div>
      <button className="btn-ghost py-1.5 text-xs" onClick={o.reload}>Refresh</button>
      <AmazonCheck />
    </div>
  );
}

function ClientsPanel({ onFlash }: { onFlash: (m: FlashMsg) => void }) {
  const list = useApi<Client[]>('/admin/client-list');
  const staff = useApi<{ id: string; name: string; staffRole: string }[]>('/admin/staff');
  const [q, setQ] = useState('');
  const [detail, setDetail] = useState<string | null>(null);
  const rows = (list.data ?? []).filter((c) => !q || `${c.name} ${c.legalName} ${c.contactEmail} ${c.gstin ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  const [creating, setCreating] = useState(false);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <input className="input max-w-sm" placeholder="Search name, email, GSTIN" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search clients" />
        <button className="btn-primary py-1.5 text-sm" onClick={() => setCreating(true)}>Create client</button>
      </div>
      {creating && (
        <Modal title="Create client (email only)" onClose={() => setCreating(false)}>
          <form className="space-y-3" onSubmit={async (e) => {
            e.preventDefault();
            try {
              const r = await api<{ message: string }>('/admin/clients/invite', { method: 'POST', body: formBody(e.currentTarget) });
              onFlash({ kind: 'ok', text: r.message }); setCreating(false); list.reload();
            } catch (err) { onFlash({ kind: 'err', text: errText(err) }); }
          }}>
            <p className="text-sm text-ink-3">Only the client's email is needed. No code is sent now. When the client signs in with this email for the first time, they get a 6-digit code by email and the password they type becomes theirs; then they continue onboarding.</p>
            <div><label className="label" htmlFor="ic-email">Client email</label><input className="input" id="ic-email" name="email" type="email" required placeholder="client@gmail.com" /></div>
            <div><label className="label" htmlFor="ic-plan">Plan</label><select className="input" id="ic-plan" name="planCode" required defaultValue=""><option value="" disabled>Choose plan</option><option value="RESELLER">Reseller · ₹1,999</option><option value="GROWTH">Growth · ₹4,999</option><option value="PREMIUM">Premium · ₹9,999</option></select><p className="mt-1 text-xs text-ink-3">The plan starts when the client pays on first sign-in, or uses a promo code (100% off = free).</p></div>
            <div><label className="label" htmlFor="ic-name">Business name (optional)</label><input className="input" id="ic-name" name="businessName" placeholder="Super Soft Care Products Pvt Ltd" /></div>
            <div><label className="label" htmlFor="ic-fk">Flipkart store name (optional)</label><input className="input" id="ic-fk" name="flipkartStore" placeholder="As shown top right in Seller Hub" /></div>
            <div><label className="label" htmlFor="ic-amz">Amazon store name (optional)</label><input className="input" id="ic-amz" name="amazonStore" /></div>
            <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setCreating(false)}>Cancel</button><button className="btn-primary">Create</button></div>
          </form>
        </Modal>
      )}
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[860px] text-sm">
          <thead><tr className="border-b border-ink/10 text-left text-xs uppercase tracking-wider text-ink-3"><th className="p-3">Client</th><th>Plan</th><th>Renews / ends</th><th>Manager</th><th>Open</th><th>Status</th><th /></tr></thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id} className="border-t border-ink/5">
                <td className="p-3"><p className="font-medium">{c.name}</p><p className="text-xs text-ink-3">{c.contactEmail}{c.gstin ? ` · ${c.gstin}` : ''}</p></td>
                <td>{c.plan ? <><span className="font-medium">{c.plan.name}</span> <Status s={c.plan.status} /></> : c.invitedPlanCode ? <><span className="font-medium">{human(c.invitedPlanCode)}</span> <span className="text-xs text-amber-800">awaiting payment</span></> : <span className="text-ink-3">—</span>}</td>
                <td className="text-xs">{c.plan?.currentPeriodEnd ? `${d(c.plan.currentPeriodEnd)}${c.plan.cancelAtPeriodEnd ? ' (cancelling)' : ''}` : '—'}</td>
                <td className="text-xs">{c.managers.map((m) => m.name).join(', ') || <span className="text-amber-800">Unassigned</span>}</td>
                <td className="text-xs">{c.openTasks} tasks · {c.openTickets} tickets</td>
                <td>{c.isSuspended ? <Status s="BLOCKED" label="Suspended" /> : c.onboardedAt ? <Status s="ACTIVE" label="Onboarded" /> : <Status s="PENDING" label="Onboarding" />}</td>
                <td className="p-3 text-right"><button className="btn-ghost py-1 text-xs" onClick={() => setDetail(c.id)}>Manage</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {detail && <ClientDetail id={detail} staff={staff.data ?? []} onClose={() => { setDetail(null); list.reload(); }} onFlash={onFlash} />}
    </div>
  );
}

interface ClientFull {
  id: string; legalName: string; brandName: string | null; gstin: string | null; invitedPlanCode: string | null; isSuspended: boolean; suspendedReason: string | null; address: string | null; city: string | null; pincode: string | null;
  users: { id: string; name: string; email: string; phone: string | null; isActive: boolean; emailVerified: string | null; lastLoginAt: string | null }[];
  subscriptions: { id: string; status: string; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean; plan: { name: string } }[];
  payments: { id: string; amountPaise: number; status: string; createdAt: string; failureReason: string | null }[];
  invoices: { id: string; number: string; amountPaise: number; issuedAt: string }[];
  managerAssignments: { manager: { id: string; name: string } }[];
  onboarding: { complete: boolean; steps: { key: string; label: string; done: boolean }[] };
  marketplaces: { marketplace: string; status: string; storeName: string | null }[];
}

function ClientDetail({ id, staff, onClose, onFlash }: { id: string; staff: { id: string; name: string; staffRole: string }[]; onClose: () => void; onFlash: (m: FlashMsg) => void }) {
  const c = useApi<ClientFull>(`/admin/clients/${id}/detail`);
  const [error, setError] = useState<string | null>(null);
  async function act(fn: () => Promise<unknown>, ok: string) {
    setError(null);
    try { await fn(); onFlash({ kind: 'ok', text: ok }); c.reload(); } catch (e) { setError(errText(e)); }
  }
  if (!c.data) return <Modal title="Client" onClose={onClose}><p className="text-sm text-ink-3">{c.error ?? 'Loading…'}</p></Modal>;
  const x = c.data;
  return (
    <Modal title={x.brandName ?? x.legalName} onClose={onClose}>
      <div className="space-y-5 text-sm">
        <div className="grid gap-4 sm:grid-cols-2">
          <div><p className="label">Business</p><p>{x.legalName}</p><p className="text-ink-3">{x.gstin ? `GSTIN ${x.gstin}` : 'No GSTIN'}</p><p className="text-ink-3">{[x.address, x.city, x.pincode].filter(Boolean).join(', ') || 'No billing address'}</p></div>
          <div><p className="label">Users</p>{x.users.map((u) => <p key={u.id}>{u.name} · {u.email} {u.emailVerified ? '✓' : <span className="text-amber-800">(unverified)</span>}<span className="block text-xs text-ink-3">last sign-in {dt(u.lastLoginAt)}</span></p>)}</div>
        </div>
        <div><p className="label">Onboarding</p><ul className="grid gap-1 sm:grid-cols-2">{x.onboarding.steps.map((s) => <li key={s.key} className={s.done ? 'text-ink-3' : ''}>{s.done ? '✓' : '○'} {s.label}</li>)}</ul></div>
        <div><p className="label">Marketplaces</p><div className="flex flex-wrap gap-3">{x.marketplaces.map((m) => <span key={m.marketplace}>{m.marketplace === 'AMAZON' ? 'Amazon' : 'Flipkart'}: <Status s={m.status} /> {m.storeName}</span>)}</div></div>
        <div>
          <p className="label">Manager</p>
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); const b = formBody(e.currentTarget); act(() => api(`/admin/clients/${id}/managers`, { method: 'POST', body: b }), 'Manager assigned.'); }}>
            <select name="managerId" className="input" defaultValue={x.managerAssignments[0]?.manager.id ?? ''} aria-label="Manager" required><option value="">Select</option>{staff.map((s) => <option key={s.id} value={s.id}>{s.name} · {human(s.staffRole)}</option>)}</select>
            <button className="btn-ghost whitespace-nowrap py-1.5 text-xs">Assign</button>
          </form>
        </div>
        <div><p className="label">Subscriptions</p>{x.subscriptions.map((s) => <p key={s.id}>{s.plan.name} <Status s={s.status} /> {s.currentPeriodEnd && `until ${d(s.currentPeriodEnd)}`}{s.cancelAtPeriodEnd && ' · cancelling'}</p>)}{!x.subscriptions.length && <p className="text-ink-3">None</p>}<p className="mt-1 text-xs text-ink-3">Plans activate only through a verified Razorpay payment, or a promo code.</p>
          {!x.subscriptions.some((s) => ['ACTIVE', 'GRACE_PERIOD', 'PAST_DUE'].includes(s.status)) && (
            <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); const b = formBody(e.currentTarget); act(() => api(`/admin/clients/${id}/plan`, { method: 'PATCH', body: b }), 'Plan saved. The client sees it ready to pay when they sign in.'); }}>
              <select name="planCode" className="input" defaultValue={x.invitedPlanCode ?? ''} aria-label="Plan for this client" required><option value="">Choose plan</option><option value="RESELLER">Reseller · ₹1,999</option><option value="GROWTH">Growth · ₹4,999</option><option value="PREMIUM">Premium · ₹9,999</option></select>
              <button className="btn-ghost whitespace-nowrap py-1.5 text-xs">Save plan</button>
            </form>)}
          {!x.subscriptions.some((s) => ['ACTIVE', 'GRACE_PERIOD', 'PAST_DUE'].includes(s.status)) && (
            <form className="mt-2 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); const b = formBody(e.currentTarget); if (!confirm(`Start ${b.planCode} free for this client with promo ${b.promoCode}? No payment, no invoice.`)) return; act(() => api(`/billing/admin/clients/${id}/free-trial`, { method: 'POST', body: b }), 'Plan started free with the promo code.'); }}>
              <select name="planCode" className="input" defaultValue={x.invitedPlanCode ?? ''} aria-label="Plan to start free" required><option value="">Plan</option><option value="RESELLER">Reseller</option><option value="GROWTH">Growth</option><option value="PREMIUM">Premium</option></select>
              <input name="promoCode" className="input uppercase" placeholder="100% promo code" aria-label="100% promo code" required />
              <button className="btn-ghost whitespace-nowrap py-1.5 text-xs">Start free trial</button>
            </form>)}
        </div>
        <div><p className="label">Invoices</p>{x.invoices.map((i) => <p key={i.id}><Link className="underline" href={`/invoices/${i.id}?staff=1`} target="_blank">{i.number}</Link> · {inrExact(i.amountPaise)} · {d(i.issuedAt)}</p>)}{!x.invoices.length && <p className="text-ink-3">None</p>}</div>
        <div className="rounded-xl border border-red-200 p-4">
          <p className="label text-red-800">Access</p>
          {x.isSuspended ? (
            <div className="flex flex-wrap items-center justify-between gap-2"><p>Suspended: {x.suspendedReason}</p><button className="btn-primary py-1.5 text-xs" onClick={() => act(() => api(`/admin/clients/${id}/suspension`, { method: 'PATCH', body: { suspended: false } }), 'Client access restored.')}>Restore access</button></div>
          ) : (
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); const b = formBody(e.currentTarget); act(() => api(`/admin/clients/${id}/suspension`, { method: 'PATCH', body: { suspended: true, reason: b.reason } }), 'Client suspended — their users lose access on their next request.'); }}>
              <input name="reason" className="input" placeholder="Reason (recorded in audit log)" aria-label="Suspension reason" required />
              <button className="btn-ghost whitespace-nowrap py-1.5 text-xs text-red-800">Suspend</button>
            </form>
          )}
        </div>
        {error && <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-red-800">{error}</p>}
      </div>
    </Modal>
  );
}

function TeamPanel({ superAdmin, onFlash }: { superAdmin: boolean; onFlash: (m: FlashMsg) => void }) {
  const team = useApi<Staff[]>('/admin/team');
  const [adding, setAdding] = useState(false);
  async function act(fn: () => Promise<unknown>, ok: string) {
    try { await fn(); onFlash({ kind: 'ok', text: ok }); team.reload(); } catch (e) { onFlash({ kind: 'err', text: errText(e) }); }
  }
  return (
    <div className="space-y-3">
      {superAdmin && <button className="btn-primary py-1.5 text-xs" onClick={() => setAdding(true)}>Add team member</button>}
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[860px] text-sm">
          <thead><tr className="border-b border-ink/10 text-left text-xs uppercase tracking-wider text-ink-3"><th className="p-3">Name</th><th>Role</th><th>Workload</th><th>2FA</th><th>Last sign-in</th><th>Status</th>{superAdmin && <th />}</tr></thead>
          <tbody>
            {team.data?.map((s) => (
              <tr key={s.id} className={`border-t border-ink/5 ${s.isActive ? '' : 'opacity-60'}`}>
                <td className="p-3"><p className="font-medium">{s.name}</p><p className="text-xs text-ink-3">{s.email}</p></td>
                <td>{superAdmin ? (
                  <select className="input py-1 text-xs" defaultValue={s.staffRole} aria-label={`Role for ${s.name}`} onChange={(e) => act(() => api(`/admin/users/${s.id}/role`, { method: 'PATCH', body: { staffRole: e.target.value } }), `${s.name} is now ${human(e.target.value)}.`)}>{ROLES.map((r) => <option key={r} value={r}>{human(r)}</option>)}</select>
                ) : human(s.staffRole)}</td>
                <td className="text-xs">{s.clients} clients · {s.openTasks} tasks · {s.openTickets} tickets</td>
                <td>{s.twoFactorEnabled ? <Status s="ACTIVE" label="On" /> : <span className="text-xs text-ink-3">Off</span>}</td>
                <td className="text-xs">{dt(s.lastLoginAt)}</td>
                <td>{s.isActive ? <Status s="ACTIVE" /> : <Status s="CANCELLED" label="Disabled" />}</td>
                {superAdmin && <td className="space-x-2 whitespace-nowrap p-3 text-right">
                  {s.twoFactorEnabled && <button className="text-xs underline" onClick={() => act(() => api(`/admin/users/${s.id}/reset-2fa`, { method: 'POST' }), `2FA reset for ${s.name}; they re-enrol at next sign-in.`)}>Reset 2FA</button>}
                  {s.isActive
                    ? <button className="btn-ghost py-1 text-xs text-red-800" onClick={() => act(() => api(`/admin/users/${s.id}/deactivate`, { method: 'PATCH' }), `${s.name} disabled — access revoked immediately.`)}>Disable</button>
                    : <button className="btn-ghost py-1 text-xs" onClick={() => act(() => api(`/admin/users/${s.id}/reactivate`, { method: 'PATCH' }), `${s.name} re-enabled.`)}>Enable</button>}
                </td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {adding && (
        <Modal title="Add team member" onClose={() => setAdding(false)}>
          <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); const b = formBody(e.currentTarget); act(async () => { await api('/admin/users/staff', { method: 'POST', body: b }); setAdding(false); }, 'Team member added. Share the temporary password securely and ask them to change it.'); }}>
            <div><label className="label" htmlFor="st-name">Name</label><input id="st-name" name="name" className="input" required /></div>
            <div><label className="label" htmlFor="st-email">Work email</label><input id="st-email" name="email" type="email" className="input" required /></div>
            <div><label className="label" htmlFor="st-role">Role</label><select id="st-role" name="staffRole" className="input">{ROLES.map((r) => <option key={r} value={r}>{human(r)}</option>)}</select></div>
            <div><label className="label" htmlFor="st-pw">Temporary password (12+)</label><input id="st-pw" name="password" type="text" className="input" minLength={12} required autoComplete="off" /></div>
            <p className="text-xs text-ink-3 sm:col-span-2">Least privilege: pick the narrowest role. Super admins must enable two-factor authentication at first sign-in.</p>
            <div className="sm:col-span-2"><button className="btn-primary">Create account</button></div>
          </form>
        </Modal>
      )}
    </div>
  );
}

function PlansPanel({ superAdmin, onFlash }: { superAdmin: boolean; onFlash: (m: FlashMsg) => void }) {
  const plans = useApi<PlanRow[]>('/admin/plans');
  async function act(fn: () => Promise<unknown>, ok: string) {
    try { await fn(); onFlash({ kind: 'ok', text: ok }); plans.reload(); } catch (e) { onFlash({ kind: 'err', text: errText(e) }); plans.reload(); }
  }
  if (!plans.data) return <Empty>{plans.error ?? 'Loading…'}</Empty>;
  const keys = plans.data[0]?.features ?? [];
  return (
    <div className="space-y-3">
      <p className="text-sm text-ink-3">Limits are enforced by the API on every request. Defaults come from the plan matrix; changes here are audited and apply immediately to new requests. {superAdmin ? '' : 'Only a super admin can edit.'}</p>
      <div className="grid gap-4 md:grid-cols-3">
        {plans.data.map((p) => (
          <form key={p.code} className="card space-y-2 p-5" onSubmit={(e) => { e.preventDefault(); const rupees = Number(new FormData(e.currentTarget).get('price')); act(() => api(`/admin/plans/${p.code}`, { method: 'PATCH', body: { pricePaise: Math.round(rupees * 100) } }), `${p.name} price updated for new checkouts and renewals.`); }}>
            <p className="label">{p.name} · {p.activeSubscriptions} active</p>
            <div className="flex items-center gap-2"><span>₹</span><input name="price" type="number" min={1} step="1" className="input" defaultValue={p.pricePaise / 100} disabled={!superAdmin} aria-label={`${p.name} monthly price`} /><span className="whitespace-nowrap text-xs text-ink-3">/mo + GST</span></div>
            {superAdmin && <button className="btn-ghost py-1 text-xs">Save price</button>}
          </form>
        ))}
      </div>
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead><tr className="border-b border-ink/10 text-left"><th className="p-3">Feature</th>{plans.data.map((p) => <th key={p.code} className="p-3 text-center">{p.name}</th>)}</tr></thead>
          <tbody>
            {keys.map((f, i) => (
              <tr key={f.key} className="border-t border-ink/5">
                <td className="p-3">{(i === 0 || keys[i - 1].section !== f.section) && <span className="block text-[10px] uppercase tracking-wider text-ink-3">{SECTION_LABEL[f.section]}</span>}{f.label}</td>
                {plans.data!.map((p) => {
                  const pf = p.features.find((x) => x.key === f.key)!;
                  return (
                    <td key={p.code} className="p-3 text-center">
                      <label className="inline-flex items-center gap-2">
                        <input type="checkbox" checked={pf.enabled} disabled={!superAdmin} aria-label={`${f.label} in ${p.name}`} onChange={(e) => act(() => api(`/admin/plans/${p.code}/features/${f.key}`, { method: 'PATCH', body: { enabled: e.target.checked, ...(pf.metered ? { limitValue: pf.limitValue } : {}) } }), `${f.label} ${e.target.checked ? 'enabled' : 'disabled'} on ${p.name}.`)} />
                        {pf.metered && pf.enabled && (
                          <input type="number" min={0} className="input w-20 py-1 text-xs" placeholder="∞" defaultValue={pf.limitValue ?? ''} disabled={!superAdmin} aria-label={`${f.label} limit on ${p.name}`}
                            onBlur={(e) => { const v = e.target.value === '' ? null : Number(e.target.value); if (v !== pf.limitValue) act(() => api(`/admin/plans/${p.code}/features/${f.key}`, { method: 'PATCH', body: { enabled: true, limitValue: v } }), `${p.name}: ${f.label} limit set to ${v ?? 'unlimited'}.`); }} />
                        )}
                      </label>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function PaymentsPanel() {
  const [status, setStatus] = useState('');
  const list = useApi<Payment[]>(`/admin/payments${status ? `?status=${status}` : ''}`);
  return (
    <div className="space-y-3">
      <select className="input w-48" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter payments"><option value="">All payments</option>{['VERIFIED', 'FAILED', 'INITIATED', 'REFUNDED'].map((s) => <option key={s} value={s}>{human(s)}</option>)}</select>
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[860px] text-sm">
          <thead><tr className="border-b border-ink/10 text-left text-xs uppercase tracking-wider text-ink-3"><th className="p-3">Date</th><th>Client</th><th>Amount</th><th>GST</th><th>Status</th><th>Razorpay</th><th>Invoice</th></tr></thead>
          <tbody>
            {list.data?.map((p) => (
              <tr key={p.id} className="border-t border-ink/5">
                <td className="p-3 text-xs">{dt(p.createdAt)}</td><td>{p.organization.brandName ?? p.organization.legalName}</td><td>{inrExact(p.amountPaise)}</td><td className="text-xs">{inrExact(p.taxPaise)}</td>
                <td><Status s={p.status} />{p.failureReason && <span className="block text-xs text-red-800">{p.failureReason}</span>}</td>
                <td className="font-mono text-[11px] text-ink-3">{p.razorpayPaymentId ?? p.razorpayOrderId ?? '—'}</td>
                <td>{p.invoice ? <Link className="underline" href={`/invoices/${p.invoice.id}?staff=1`} target="_blank">{p.invoice.number}</Link> : '—'}</td>
              </tr>
            ))}
            {list.data && !list.data.length && <tr><td className="p-4 text-ink-3" colSpan={7}>No payments.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function InquiriesPanel({ onFlash }: { onFlash: (m: FlashMsg) => void }) {
  const list = useApi<Inquiry[]>('/admin/inquiries');
  async function set(id: string, status: string) {
    try { await api(`/admin/inquiries/${id}`, { method: 'PATCH', body: { status } }); list.reload(); } catch (e) { onFlash({ kind: 'err', text: errText(e) }); }
  }
  return (
    <div className="space-y-2">
      {list.data?.map((q) => (
        <div key={q.id} className="card p-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div><p className="font-semibold">{q.name}{q.business ? ` · ${q.business}` : ''}</p><p className="text-xs text-ink-3"><a className="underline" href={`mailto:${q.email}`}>{q.email}</a>{q.phone ? ` · ${q.phone}` : ''} · {human(q.topic)} · {dt(q.createdAt)}</p></div>
            <select className="input w-40 py-1 text-xs" value={q.status} onChange={(e) => set(q.id, e.target.value)} aria-label="Enquiry status">{['NEW', 'CONTACTED', 'CONVERTED', 'CLOSED'].map((s) => <option key={s} value={s}>{human(s)}</option>)}</select>
          </div>
          <p className="mt-2 whitespace-pre-line text-sm">{q.message}</p>
        </div>
      ))}
      {list.data && !list.data.length && <Empty>No enquiries yet. They arrive from the Contact page.</Empty>}
    </div>
  );
}

function AnnouncePanel({ onFlash }: { onFlash: (m: FlashMsg) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <form className="card max-w-2xl space-y-3 p-6" onSubmit={async (e) => {
      e.preventDefault(); setBusy(true);
      const form = e.currentTarget;
      try { const r = await api<{ recipients: number }>('/admin/announcements', { method: 'POST', body: formBody(form) }); onFlash({ kind: 'ok', text: `Announcement sent to ${r.recipients} client${r.recipients === 1 ? '' : 's'} (dashboard + email connector).` }); form.reset(); }
      catch (err) { onFlash({ kind: 'err', text: errText(err) }); }
      setBusy(false);
    }}>
      <p className="text-sm text-ink-3">Operational notices to clients with an active plan — schedule changes, marketplace policy updates, holidays.</p>
      <div><label className="label" htmlFor="an-aud">Audience</label><select id="an-aud" name="audience" className="input"><option value="ALL_ACTIVE">All active clients</option><option value="RESELLER">Reseller</option><option value="GROWTH">Growth</option><option value="PREMIUM">Premium</option></select></div>
      <div><label className="label" htmlFor="an-title">Title</label><input id="an-title" name="title" className="input" required minLength={3} /></div>
      <div><label className="label" htmlFor="an-body">Message</label><textarea id="an-body" name="body" className="input min-h-28" required minLength={5} /></div>
      <button className="btn-primary" disabled={busy}>{busy ? 'Sending…' : 'Send announcement'}</button>
    </form>
  );
}

function AuditPanel() {
  const [action, setAction] = useState('');
  const list = useApi<Audit[]>(`/admin/audit${action ? `?action=${encodeURIComponent(action)}` : ''}`);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="space-y-3">
      <select className="input w-64" value={action} onChange={(e) => setAction(e.target.value)} aria-label="Filter by action">
        <option value="">All actions (latest 100)</option>
        {['auth.', 'staff.', 'user.', 'subscription.', 'payment.', 'plan.', 'organization.', 'document.', 'ticket.', 'listing.', 'labels.', 'thank_you.', 'marketplace.', 'request.', 'task.'].map((a) => <option key={a} value={a}>{a.replace('.', '')}</option>)}
      </select>
      <div className="card divide-y divide-ink/5">
        {list.data?.map((a) => (
          <div key={a.id} className="p-3 text-sm">
            <button className="flex w-full flex-wrap items-center justify-between gap-2 text-left" onClick={() => setOpen(open === a.id ? null : a.id)}>
              <span><code className="text-xs font-semibold">{a.action}</code> <span className="text-ink-3">{a.entity}{a.entityId ? ` ${a.entityId.slice(0, 10)}…` : ''}</span></span>
              <span className="text-xs text-ink-3">{a.actor ? `${a.actor.name}${a.actor.staffRole ? ` (${human(a.actor.staffRole)})` : ''}` : a.actorType} · {dt(a.createdAt)}{a.ip ? ` · ${a.ip}` : ''}</span>
            </button>
            {open === a.id && <pre className="mt-2 overflow-x-auto rounded-lg bg-ivory p-3 text-[11px]">{JSON.stringify({ before: a.before, after: a.after, organizationId: a.organizationId }, null, 2)}</pre>}
          </div>
        ))}
      </div>
    </div>
  );
}

interface TaskTime { task: string; label: string; minutes: number; sessions: number; average: number; longest: number }
interface BotTime { month: string; since: string | null; minutes: number; sessions: number; cutShort: number; tasks: TaskTime[]; clients: { organizationId: string | null; name: string; minutes: number; sessions: number; tasks: TaskTime[] }[] }
const mins = (n: number) => (n >= 60 ? `${Math.floor(n / 60)} h ${Math.round(n % 60)} min` : `${n} min`);

/** How long the bots keep a cloud browser open, per task and per client (measured, not estimated). */
type DbUsage = { hours: number; transfer: number; size: number };
type DbStatus = { on: false } | {
  on: true; main: string; shiftAt: number; percent: number; usage: DbUsage | null; limits: DbUsage; missing: string[]; rescued: number;
  copies: { provider: string; ok: boolean; syncedAt: string | null; error: string | null }[];
  backups: { on: boolean; last: { name: string; at: string; bytes: number } | null; error: string | null }; lastTry: { at: string; to: string; result: string } | null;
};
const DB_NAMES: Record<string, string> = { NEON: 'Neon', SUPABASE: 'Supabase', AIVEN: 'Aiven' };
interface LaunchItem { key: string; group: 'open' | 'paid' | 'proof'; label: string; ok: boolean; note: string }
/** What is still missing before SOLLUNA opens (docs/plans/GO_LIVE_PLAN.md). */
function LaunchPanel() {
  const { data, error } = useApi<{ items: LaunchItem[]; checkedAt: string }>('/admin/launch-check');
  if (error) return <Empty>{error}</Empty>;
  if (!data) return null;
  const groups: [LaunchItem['group'], string][] = [['open', 'Before the current clients use it'], ['paid', 'Before new clients can pay'], ['proof', 'Working on real accounts']];
  return (
    <div className="space-y-5">
      {groups.map(([g, title]) => {
        const rows = data.items.filter((i) => i.group === g); const left = rows.filter((i) => !i.ok).length;
        return (
          <section key={g}>
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2"><h2 className="font-semibold">{title}</h2><span className="text-sm text-ink-3">{left ? `${left} left` : 'Ready'}</span></div>
            <ul className="card divide-y divide-ink/5">{rows.map((i) => (
              <li key={i.key} className="flex items-start justify-between gap-4 p-4 text-sm">
                <div className="min-w-0"><p className="font-medium">{i.label}</p><p className="break-words text-ink-3">{i.note}</p></div>
                <span className={`shrink-0 font-semibold ${i.ok ? 'text-emerald-700' : 'text-red-700'}`}>{i.ok ? 'Done' : 'To do'}</span>
              </li>))}</ul>
          </section>);
      })}
      <p className="text-sm text-ink-3">Checked {dt(data.checkedAt)}</p>
    </div>
  );
}

/** Main database, its copies and backups (docs/plans/DATABASE_SAFETY_PLAN.md). */
function DatabasePanel() {
  const { data: d, error } = useApi<DbStatus>('/admin/database');
  if (error) return <Empty>{error}</Empty>;
  if (!d) return null;
  if (!d.on) return <Empty>The database chain is not set up on this server.</Empty>;
  const mb = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`);
  const used: [string, string, number][] = d.usage ? [
    ['Hours awake this month', d.limits.hours ? `${d.usage.hours.toFixed(1)} of ${Math.round(d.limits.hours)}` : `${d.usage.hours.toFixed(1)}, no limit`, d.limits.hours ? d.usage.hours / d.limits.hours : 0],
    ['Transfer this month (estimate)', d.limits.transfer ? `${mb(d.usage.transfer)} of ${mb(d.limits.transfer)}` : `${mb(d.usage.transfer)}, no limit`, d.limits.transfer ? d.usage.transfer / d.limits.transfer : 0],
    ['Size', d.limits.size ? `${mb(d.usage.size)} of ${mb(d.limits.size)}` : mb(d.usage.size), d.limits.size ? d.usage.size / d.limits.size : 0],
  ] : [];
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <Kpi label="Main database" value={DB_NAMES[d.main] ?? d.main} sub={`Moves by itself at ${d.shiftAt}%`} />
        <Kpi label="Limit used" value={d.usage ? `${d.percent}%` : 'Not measured yet'} sub="The highest of the three below" />
        <Kpi label="Last backup" value={d.backups.last ? d.backups.last.name : d.backups.on ? 'None yet' : 'Not set up'} sub={d.backups.error ?? (d.backups.last ? `${mb(d.backups.last.bytes)}, opened and checked` : 'Every night at 3 AM')} />
      </div>
      {used.length > 0 && <div className="card divide-y divide-ink/5">{used.map(([label, text, part]) => (
        <div key={label} className="p-4 text-sm">
          <div className="flex flex-wrap justify-between gap-2"><span>{label}</span><span className="font-semibold">{text}</span></div>
          {part > 0 && <div className="mt-2 h-1.5 rounded-full bg-ink/10"><div className="h-full rounded-full bg-ink" style={{ width: `${Math.min(100, Math.round(part * 100))}%` }} /></div>}
        </div>))}</div>}
      <div className="card divide-y divide-ink/5">
        {d.copies.map((c) => <div key={c.provider} className="flex flex-wrap justify-between gap-2 p-4 text-sm"><span className="font-medium">Copy on {DB_NAMES[c.provider]}</span><span className={c.ok ? '' : 'text-red-700'}>{c.ok && c.syncedAt ? `Up to date, last change copied ${dt(c.syncedAt)}` : c.error}</span></div>)}
        {d.missing.map((p) => <div key={p} className="flex flex-wrap justify-between gap-2 p-4 text-sm"><span className="font-medium">{DB_NAMES[p]}</span><span className="text-ink-3">Not connected</span></div>)}
      </div>
      {d.lastTry && <p className="text-sm text-ink-3">Last move: {dt(d.lastTry.at)} to {DB_NAMES[d.lastTry.to]}, {d.lastTry.result}</p>}
      {d.rescued > 0 && <p className="card p-4 text-sm">{d.rescued} rows from an earlier main database had not reached the copy. They are saved and need a look.</p>}
    </div>
  );
}

function BotTimePanel() {
  const [month, setMonth] = useState(new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7));
  const u = useApi<BotTime>(`/admin/portal-bot/time?month=${month}`);
  const table = (rows: TaskTime[], label: string) => (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[520px] text-sm" aria-label={label}>
        <thead><tr className="border-b border-ink/10 text-left text-xs uppercase tracking-wider text-ink-3"><th className="p-3">Task</th><th className="text-right">Times</th><th className="text-right">Average</th><th className="text-right">Longest</th><th className="p-3 text-right">Total</th></tr></thead>
        <tbody>{rows.map((t) => <tr key={t.task} className="border-t border-ink/5"><td className="p-3 font-medium">{t.label}</td><td className="text-right">{t.sessions}</td><td className="text-right">{mins(t.average)}</td><td className="text-right">{mins(t.longest)}</td><td className="p-3 text-right font-semibold">{mins(t.minutes)}</td></tr>)}</tbody>
      </table>
    </div>
  );
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div><label className="label" htmlFor="bot-month">Month</label><input id="bot-month" type="month" className="input w-auto" value={month} onChange={(e) => setMonth(e.target.value)} /></div>
        {u.data?.since && <p className="text-sm text-ink-3">Measured since {dt(u.data.since)}</p>}
      </div>
      {u.error && <Empty>{u.error}</Empty>}
      {u.data && !u.data.sessions && <Empty>No bot browser time measured in this month.</Empty>}
      {u.data && u.data.sessions > 0 && (<>
        <div className="grid gap-4 sm:grid-cols-3">
          <Kpi label="Browser time this month" value={mins(u.data.minutes)} sub={`${u.data.sessions} browser${u.data.sessions === 1 ? '' : 's'} opened`} />
          <Kpi label="Longest task" value={u.data.tasks[0].label} sub={mins(u.data.tasks[0].minutes)} />
          <Kpi label="Cut by a restart" value={u.data.cutShort} sub="Not in the minutes" />
        </div>
        <div className="card">{table(u.data.tasks, 'Bot time per task')}</div>
        {u.data.clients.map((c) => (
          <details key={c.organizationId ?? 'none'} className="card">
            <summary className="flex cursor-pointer flex-wrap justify-between gap-2 p-4 text-sm"><span className="font-semibold">{c.name}</span><span>{mins(c.minutes)}</span></summary>
            {table(c.tasks, `Bot time for ${c.name}`)}
          </details>
        ))}
      </>)}
    </div>
  );
}

interface AgentUsage { month: string; model: string; enabled: boolean; usdInr: number; totalUsd: number; totalInr: number; note: string; clients: { organizationId: string; name: string; replies: number; messages: number; toolCalls: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number; costInr: number }[] }

/** Manager chat spend per client (estimated from tokens) — no limits yet; this is for watching the cost. */
function ManagerCostPanel() {
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const u = useApi<AgentUsage>(`/admin/agent-usage?month=${month}`);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div><label className="label" htmlFor="cost-month">Month</label><input id="cost-month" type="month" className="input w-auto" value={month} onChange={(e) => setMonth(e.target.value)} /></div>
        {u.data && <p className="text-sm text-ink-3">Model {u.data.model} · automatic replies {u.data.enabled ? 'on' : 'off (no API key)'} · ₹ at {u.data.usdInr}/$</p>}
      </div>
      {u.data && (
        <div className="grid gap-4 sm:grid-cols-3">
          <Kpi label="Total this month" value={`₹${u.data.totalInr.toLocaleString('en-IN')}`} sub={`$${u.data.totalUsd}`} />
          <Kpi label="Clients chatting" value={u.data.clients.length} />
          <Kpi label="Average per client" value={u.data.clients.length ? `₹${(u.data.totalInr / u.data.clients.length).toFixed(2)}` : '—'} />
        </div>
      )}
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm" aria-label="Manager cost per client">
          <thead><tr className="border-b border-ink/10 text-left text-xs uppercase tracking-wider text-ink-3"><th className="p-3">Client</th><th>Replies</th><th>Chat messages</th><th>Actions</th><th>Tokens in / out</th><th className="pr-3 text-right">Cost</th></tr></thead>
          <tbody>
            {u.data?.clients.map((c) => (
              <tr key={c.organizationId} className="border-t border-ink/5">
                <td className="p-3 font-medium">{c.name}</td><td>{c.replies}</td><td>{c.messages}</td><td>{c.toolCalls}</td>
                <td className="text-xs">{c.inputTokens.toLocaleString('en-IN')} / {c.outputTokens.toLocaleString('en-IN')}</td>
                <td className="pr-3 text-right">₹{c.costInr.toLocaleString('en-IN')} <span className="text-xs text-ink-3">(${c.costUsd})</span></td>
              </tr>
            ))}
            {u.data && !u.data.clients.length && <tr><td className="p-3 text-ink-3" colSpan={6}>No automatic replies this month.</td></tr>}
          </tbody>
        </table>
      </div>
      {u.data && <p className="text-xs text-ink-3">{u.data.note}</p>}
      {u.error && <Empty>{u.error}</Empty>}
      <QualityCheck />
    </div>
  );
}

interface EvalRow { id: string; status: string; model: string | null; score: number | null; passed: number | null; total: number | null; costMicroUsd: number; error: string | null; createdAt: string }
interface EvalResult { id: string; category: string; pass: boolean; fails: string[]; reply: string }

/** Runs the manager's eval set on the server (its own API key) and shows what failed. */
function QualityCheck() {
  const runs = useApi<EvalRow[]>('/admin/agent-evals');
  const [open, setOpen] = useState<{ id: string; results: EvalResult[] } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const running = runs.data?.some((r) => r.status === 'RUNNING');
  async function start() {
    setMsg(null);
    try { await api('/admin/agent-evals', { method: 'POST' }); setMsg('Started. This takes 2–5 minutes; refresh to see the score.'); runs.reload(); }
    catch (e) { setMsg(errText(e)); }
  }
  async function show(id: string) {
    const r = await api<{ report: { results: EvalResult[] } | null }>(`/admin/agent-evals/${id}`);
    setOpen({ id, results: r.report?.results ?? [] });
  }
  return (
    <section className="card space-y-3 p-5" aria-label="Manager quality check">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div><h2 className="font-semibold">Quality check</h2><p className="text-xs text-ink-3">Runs the manager through the test chats (onboarding, off-topic, secrets, plan limits, escalation, style) with the server&rsquo;s API key. A full run costs a few US cents.</p></div>
        <div className="flex gap-2"><button className="btn-ghost py-1.5 text-xs" onClick={runs.reload}>Refresh</button><button className="btn-primary py-1.5 text-xs" disabled={running} onClick={start}>{running ? 'Running…' : 'Run quality check'}</button></div>
      </div>
      {msg && <p role="status" className="text-xs text-ink-2">{msg}</p>}
      <table className="w-full text-sm"><tbody>
        {runs.data?.map((r) => (
          <tr key={r.id} className="border-t border-ink/5">
            <td className="py-2">{new Date(r.createdAt).toLocaleString('en-IN')}</td>
            <td>{r.status === 'DONE' ? <strong>{r.passed}/{r.total} ({Math.round((r.score ?? 0) * 100)}%)</strong> : r.status === 'FAILED' ? <span className="text-red-700" title={r.error ?? ''}>Failed</span> : 'Running…'}</td>
            <td className="text-xs text-ink-3">{r.model ?? ''} · ${(r.costMicroUsd / 1e6).toFixed(4)}</td>
            <td className="text-right">{r.status === 'DONE' && <button className="text-xs underline" onClick={() => show(r.id)}>Details</button>}</td>
          </tr>
        ))}
        {runs.data && !runs.data.length && <tr><td className="py-2 text-ink-3">No quality checks yet.</td></tr>}
      </tbody></table>
      {open && (
        <div className="space-y-2 rounded-xl bg-ivory p-3" data-testid="eval-details">
          {open.results.filter((x) => !x.pass).map((x) => (
            <div key={x.id} className="text-xs"><p className="font-semibold">✗ {x.id} <span className="font-normal text-ink-3">({x.category})</span>: {x.fails.join('; ')}</p><p className="text-ink-3">Reply: {x.reply || '—'}</p></div>
          ))}
          {!open.results.some((x) => !x.pass) && <p className="text-xs">All checks passed.</p>}
        </div>
      )}
    </section>
  );
}

/** Amazon SP-API: checks the server's keys against the test seller account. */
function AmazonCheck() {
  const [r, setR] = useState<{ ok: boolean; message?: string; amazonIn?: boolean; marketplaces?: { id: string; name: string; participating: boolean }[] } | null>(null);
  const [busy, setBusy] = useState(false);
  async function run() { setBusy(true); try { setR(await api('/admin/amazon/test', { method: 'POST' })); } catch (e) { setR({ ok: false, message: errText(e) }); } setBusy(false); }
  return (
    <section className="card space-y-2 p-5" aria-label="Amazon SP-API">
      <div className="flex items-center justify-between gap-2"><div><h2 className="font-semibold">Amazon SP-API</h2><p className="text-xs text-ink-3">Official Amazon connection (keys are kept in the server environment).</p></div>
        <button className="btn-primary py-1.5 text-xs" disabled={busy} onClick={run}>{busy ? 'Checking…' : 'Test Amazon connection'}</button></div>
      {r && (r.ok
        ? <p className="text-sm text-emerald-800" data-testid="amazon-ok">Connected ✓ {r.amazonIn ? 'Amazon.in is active.' : 'Amazon.in not active on this account.'} Marketplaces: {r.marketplaces?.map((m) => m.name).join(', ')}</p>
        : <p className="text-sm text-red-700" role="alert">{r.message}</p>)}
    </section>
  );
}

interface PortalRunRow { id: string; client: string; requestId: string | null; kind?: string; status: string; input: { fsn?: string; asin?: string; title?: string; sku: string; values: Record<string, string> }; missing: { field: string; reason: string }[] | null; error: string | null; listingRef: string | null; createdAt: string; updatedAt: string }
interface PortalRunFull extends PortalRunRow { filled: { field: string; value: string }[] | null; shots: { step: string; png: string }[] | null }
const RUN_LABEL: Record<string, string> = { RUNNING: 'Filling the form…', PREVIEW: 'Preview (new listing, steps built so far)', READY: 'Waiting for your approval', NEEDS_INFO: 'Waiting for the client (Information needed)', SUBMITTING: 'Submitting…', SUBMITTED: 'Submitted · waiting for Flipkart to make it live', LIVE: 'Live on Flipkart ✓', FAILED: 'Stopped', REJECTED: 'Rejected' };
/** Flipkart mapping bot (safety mode): the bot fills Seller Hub and stops before Submit; the owner checks the screenshots and approves. */
function PortalBotPanel({ onFlash }: { onFlash: (f: FlashMsg) => void }) {
  const rows = useApi<PortalRunRow[]>('/admin/portal-bot/runs');
  const [open, setOpen] = useState<PortalRunFull | null>(null);
  const [busy, setBusy] = useState(false);
  async function view(id: string) { try { setOpen(await api<PortalRunFull>(`/admin/portal-bot/runs/${id}`)); } catch (e) { onFlash({ kind: 'err', text: errText(e) }); } }
  async function act(path: string, ok: string, body?: unknown) {
    setBusy(true);
    try { await api(path, { method: 'POST', body }); onFlash({ kind: 'ok', text: ok }); setOpen(null); rows.reload(); }
    catch (e) { onFlash({ kind: 'err', text: errText(e) }); } finally { setBusy(false); }
  }
  return (
    <section className="space-y-3" aria-label="Portal bot">
      <div className="flex items-center justify-between gap-2"><div><h2 className="font-semibold">Portal bot · marketplace mapping</h2><p className="text-xs text-ink-3">The bot fills the Seller Hub form from the client&apos;s mapping form, submits it and waits for Flipkart&apos;s &quot;Listing added successfully&quot;. It stops before Submit if a value is not accepted by Flipkart.</p></div><button className="btn-ghost py-1.5 text-xs" onClick={rows.reload}>Refresh</button></div>
      {rows.data && !rows.data.length && <Empty>No bot runs yet. A Flipkart mapping form submitted by a client starts the bot automatically.</Empty>}
      <div className="space-y-2">
        {rows.data?.map((r) => (
          <div key={r.id} className="card flex flex-wrap items-center justify-between gap-2 p-4 text-sm">
            <div className="min-w-0">
              <p className="font-medium">{r.client} · SKU {r.input.sku || '—'} · {r.input.asin ? `Amazon ASIN ${r.input.asin}` : r.input.fsn ? `Flipkart FSN ${r.input.fsn}` : `Flipkart new listing: ${r.input.title ?? ''}`}</p>
              <p className="text-xs text-ink-3">{dt(r.createdAt)} · <span className={r.status === 'READY' ? 'font-semibold text-amber-700' : r.status === 'FAILED' ? 'text-red-700' : ''}>{RUN_LABEL[r.status] ?? r.status}</span>{r.error && !r.error.startsWith('live-check') ? ` · ${r.error}` : ''}{r.listingRef ? ` · ${r.listingRef}` : ''}</p>
            </div>
            <div className="flex gap-2">
              <button className="btn-ghost py-1.5 text-xs" onClick={() => view(r.id)}>Screenshots</button>
              {r.status === 'SUBMITTED' && (r.kind === 'FLIPKART_MAPPING' || r.kind === 'AMAZON_MAPPING') && <button className="btn-ghost py-1.5 text-xs" disabled={busy} onClick={() => act(`/admin/portal-bot/runs/${r.id}/check-live`, 'Checked Flipkart My Listings')}>Check live now</button>}
              {r.status === 'FAILED' && r.error?.startsWith('Submitted, but') && <button className="btn-primary py-1.5 text-xs" disabled={busy} onClick={() => act(`/admin/portal-bot/runs/${r.id}/confirm`, 'Marked as submitted — the manager will tell the client')}>Screenshot shows success → confirm</button>}
              {['FAILED', 'REJECTED'].includes(r.status) && r.requestId && !r.error?.startsWith('Submitted, but') && <button className="btn-ghost py-1.5 text-xs" disabled={busy} onClick={() => act(r.kind === 'FLIPKART_NEW_LISTING' ? `/admin/portal-bot/new-listing/${r.requestId}` : `/admin/portal-bot/mapping/${r.requestId}`, 'The bot started again')}>Run again</button>}
            </div>
          </div>
        ))}
      </div>
      {open && (
        <Modal title={`${open.client} · SKU ${open.input.sku}`} onClose={() => setOpen(null)}>
          <div className="max-h-[70vh] space-y-3 overflow-y-auto">
            <p className="text-sm">{RUN_LABEL[open.status] ?? open.status}{open.error && !open.error.startsWith('live-check') ? ` · ${open.error}` : ''}</p>
            {open.missing?.length ? <div className="rounded-xl bg-red-50 p-3 text-sm text-red-800"><p className="font-medium">{open.status === 'NEEDS_INFO' ? 'Asked from the client (Listings page → Information needed)' : 'Not entered'}</p><ul className="list-disc pl-5">{open.missing.map((m) => <li key={m.field}>{m.field}: {m.reason}</li>)}</ul></div> : null}
            {open.filled?.length ? <table className="w-full text-xs"><tbody>{open.filled.map((f) => <tr key={f.field} className="border-t border-ink/5"><td className="py-1 pr-2 text-ink-3">{f.field}</td><td className="py-1">{f.value}</td></tr>)}</tbody></table> : null}
            {open.shots?.map((s, i) => <figure key={i}><figcaption className="text-xs text-ink-3">{s.step}</figcaption>{/* eslint-disable-next-line @next/next/no-img-element */}<img src={`data:image/png;base64,${s.png}`} alt={s.step} className="w-full rounded-lg border border-ink/10" /></figure>)}
          </div>
          {open.status === 'READY' && (
            <div className="mt-3 flex justify-end gap-2">
              <button className="btn-ghost" disabled={busy} onClick={() => act(`/admin/portal-bot/runs/${open.id}/reject`, 'Rejected — nothing was submitted', { note: 'Rejected by the owner after review' })}>Reject</button>
              <button className="btn-primary" disabled={busy} onClick={() => act(`/admin/portal-bot/runs/${open.id}/approve`, open.kind === 'FLIPKART_NEW_LISTING' ? 'Approved — the bot is sending it to Flipkart QC' : open.kind === 'FLIPKART_TICKET' ? 'Approved — the bot is raising the ticket on Flipkart' : open.kind === 'AMAZON_TICKET' ? 'Approved — the bot is sending the case to Amazon' : 'Approved — the bot is submitting on Flipkart')}>{open.kind === 'FLIPKART_NEW_LISTING' ? 'Approve & Send to QC' : open.kind === 'FLIPKART_TICKET' ? 'Approve & raise ticket (Proceed)' : open.kind === 'AMAZON_TICKET' ? 'Approve & send case to Amazon' : 'Approve & submit on Flipkart'}</button>
            </div>
          )}
        </Modal>
      )}
    </section>
  );
}

interface OpsMailRow { id: string; receivedAt: string; from: string; subject: string; kind: string; marketplace: string | null; otpWaiting: boolean }
/** ops@solluna.co.in: OTPs show once (then deleted), invites open for operations managers. */
function OpsMailPanel() {
  const rows = useApi<OpsMailRow[]>('/ops/ops-mail');
  const [otp, setOtp] = useState<Record<string, string>>({});
  const [open, setOpen] = useState<{ subject: string; text: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  async function take(id: string) { setErr(null); try { const r = await api<{ otp: string }>(`/ops/ops-mail/${id}/otp`, { method: 'POST' }); setOtp((o) => ({ ...o, [id]: r.otp })); rows.reload(); } catch (e) { setErr(errText(e)); } }
  async function read(id: string) { setErr(null); try { setOpen(await api(`/ops/ops-mail/${id}`)); } catch (e) { setErr(errText(e)); } }
  return (
    <section className="space-y-3" aria-label="Ops mailbox">
      <div className="flex items-center justify-between"><div><h2 className="font-semibold">Ops mailbox · ops@solluna.co.in</h2><p className="text-xs text-ink-3">OTPs are shown once and deleted; they expire after 10 minutes. Every view is logged.</p></div><button className="btn-ghost py-1.5 text-xs" onClick={rows.reload}>Refresh</button></div>
      {err && <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">{err}</p>}
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[640px] text-sm">
          <thead><tr className="border-b border-ink/10 text-left text-xs uppercase tracking-wider text-ink-3"><th className="p-3">Received</th><th>From</th><th>Subject</th><th>Type</th><th /></tr></thead>
          <tbody>
            {rows.data?.map((m) => (
              <tr key={m.id} className="border-t border-ink/5">
                <td className="p-3 whitespace-nowrap">{dt(m.receivedAt)}</td>
                <td className="max-w-[180px] truncate">{m.from}</td>
                <td className="max-w-[260px] truncate">{m.subject}</td>
                <td><span className="chip">{m.marketplace ? `${human(m.marketplace)} · ` : ''}{human(m.kind)}</span></td>
                <td className="space-x-2 whitespace-nowrap p-3 text-right">
                  {otp[m.id] ? <span className="font-mono text-lg" data-testid="ops-otp">{otp[m.id]}</span> : m.otpWaiting && <button className="btn-primary py-1 text-xs" onClick={() => take(m.id)}>Show OTP</button>}
                  <button className="text-xs underline" onClick={() => read(m.id)}>Open</button>
                </td>
              </tr>
            ))}
            {rows.data && !rows.data.length && <tr><td className="p-4 text-ink-3" colSpan={5}>No mail yet.</td></tr>}
          </tbody>
        </table>
      </div>
      {open && <Modal title={open.subject} onClose={() => setOpen(null)}><pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap text-sm">{open.text}</pre></Modal>}
    </section>
  );
}

interface Promo { id: string; code: string; percentOff: number; planCodes: string[]; maxUses: number | null; usedCount: number; expiresAt: string | null; isActive: boolean; note: string | null; createdAt: string }
/** Promo codes: 100% off starts the plan without payment; less than 100% reduces the Razorpay amount. One use per client. */
function PromoPanel({ onFlash }: { onFlash: (m: FlashMsg) => void }) {
  const rows = useApi<Promo[]>('/billing/admin/promo-codes');
  const [plans, setPlans] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  async function create(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault(); setErr(null);
    const b = formBody(e.currentTarget) as Record<string, string>;
    try {
      await api('/billing/admin/promo-codes', { method: 'POST', body: { code: b.code, percentOff: Number(b.percentOff), planCodes: plans, ...(b.maxUses ? { maxUses: Number(b.maxUses) } : {}), ...(b.expiresAt ? { expiresAt: b.expiresAt } : {}), ...(b.note ? { note: b.note } : {}) } });
      (e.target as HTMLFormElement).reset(); setPlans([]); onFlash({ kind: 'ok', text: `Promo code ${b.code.toUpperCase()} created.` }); rows.reload();
    } catch (x) { setErr(errText(x)); }
  }
  async function toggle(p: Promo) {
    try { await api(`/billing/admin/promo-codes/${p.id}`, { method: 'PATCH', body: { isActive: !p.isActive } }); rows.reload(); } catch (x) { setErr(errText(x)); }
  }
  return (
    <section className="space-y-4" aria-label="Promo codes">
      <form onSubmit={create} className="card grid gap-3 p-5 sm:grid-cols-3">
        <h2 className="font-semibold sm:col-span-3">New promo code</h2>
        <div><label className="label" htmlFor="promo-new-code">Code</label><input id="promo-new-code" name="code" className="input uppercase" required placeholder="LAUNCH100" /></div>
        <div><label className="label" htmlFor="promo-new-pct">Discount %</label><input id="promo-new-pct" name="percentOff" type="number" min={1} max={100} className="input" required placeholder="100 = free" /></div>
        <div><label className="label" htmlFor="promo-new-max">Max uses (blank = no limit)</label><input id="promo-new-max" name="maxUses" type="number" min={1} className="input" /></div>
        <div><label className="label" htmlFor="promo-new-exp">Valid until (optional)</label><input id="promo-new-exp" name="expiresAt" type="date" className="input" /></div>
        <div className="sm:col-span-2"><span className="label">Plans (none ticked = all plans)</span>
          <div className="mt-2 flex gap-4 text-sm">{['RESELLER', 'GROWTH', 'PREMIUM'].map((c) => (
            <label key={c} className="flex items-center gap-1"><input type="checkbox" checked={plans.includes(c)} onChange={(e) => setPlans((p) => e.target.checked ? [...p, c] : p.filter((x) => x !== c))} />{human(c)}</label>))}</div></div>
        <div className="sm:col-span-3"><label className="label" htmlFor="promo-new-note">Note (internal)</label><input id="promo-new-note" name="note" className="input" placeholder="e.g. first 10 launch clients" /></div>
        {err && <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800 sm:col-span-3">{err}</p>}
        <div className="sm:col-span-3"><button className="btn-primary">Create code</button> <span className="ml-2 text-xs text-ink-3">100% = plan starts without payment (no invoice). One use per client.</span></div>
      </form>
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead><tr className="border-b border-ink/10 text-left text-xs uppercase tracking-wider text-ink-3"><th className="p-3">Code</th><th>Off</th><th>Plans</th><th>Used</th><th>Valid until</th><th>Status</th><th /></tr></thead>
          <tbody>
            {rows.data?.map((p) => (
              <tr key={p.id} className="border-t border-ink/5">
                <td className="p-3 font-mono">{p.code}{p.note && <p className="font-sans text-xs text-ink-3">{p.note}</p>}</td>
                <td>{p.percentOff}%</td>
                <td>{p.planCodes.length ? p.planCodes.map(human).join(', ') : 'All'}</td>
                <td>{p.usedCount}{p.maxUses != null ? ` / ${p.maxUses}` : ''}</td>
                <td>{p.expiresAt ? d(p.expiresAt) : '—'}</td>
                <td><Status s={p.isActive ? 'ACTIVE' : 'CANCELLED'} label={p.isActive ? 'Active' : 'Off'} /></td>
                <td className="p-3 text-right"><button className="btn-ghost py-1 text-xs" onClick={() => toggle(p)}>{p.isActive ? 'Turn off' : 'Turn on'}</button></td>
              </tr>
            ))}
            {rows.data && !rows.data.length && <tr><td className="p-4 text-ink-3" colSpan={7}>No promo codes yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}
