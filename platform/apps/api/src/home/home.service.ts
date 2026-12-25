import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { AccessService } from '../common/access.service';
import { EntitlementsService } from '../features/entitlements.service';
import { StockService } from '../stock/stock.service';
import { SpfService } from '../spf/spf.service';
import { LabelAutoService } from '../labels/label-auto.service';
import { ListingHealthService } from '../portal/listing-health.service';
import { FlipkartTicketService } from '../portal/flipkart-ticket.service';
import { OrdersPlService } from '../reports/orders-pl.service';
import { visible } from '../connectors/notifications.controller';
import type { AuthUser } from '../auth/auth.types';

const istDay = (d = new Date()) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const DAY = 86_400_000;
const mpName = (m: string) => (m === 'AMAZON' ? 'Amazon' : 'Flipkart');
const list = (xs: string[], n = 3) => `${xs.slice(0, n).join(', ')}${xs.length > n ? ` and ${xs.length - n} more` : ''}`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export interface Todo { key: string; urgent: boolean; title: string; detail: string; tab: string; action: string }

/**
 * Client dashboard (owner, 23 Dec 2026; plan: docs/plans/CLIENT_DASHBOARD.md). Reads only what SOLLUNA already keeps: opening
 * the page never starts a bot. Bot errors, unpublished reports and owner alerts are never part of it. Staff see the same page.
 */
@Injectable()
export class HomeService {
  private readonly log = new Logger('Home');
  constructor(
    private readonly db: PrismaService, private readonly access: AccessService, private readonly ent: EntitlementsService,
    private readonly stock: StockService, private readonly spf: SpfService, private readonly labels: LabelAutoService,
    private readonly health: ListingHealthService, private readonly tickets: FlipkartTicketService, private readonly pl: OrdersPlService,
  ) {}

  async view(user: AuthUser, orgIdParam?: string) {
    const orgId = user.type === 'CUSTOMER' ? user.organizationId! : orgIdParam;
    if (!orgId) throw new BadRequestException('organizationId is required');
    await this.access.assertOrg(user, orgId);
    // One block that cannot be read must not take the whole page down.
    const safe = <T>(name: string, p: Promise<T>): Promise<T | null> => p.catch((e: Error) => { this.log.warn(`home ${name} ${orgId}: ${e.message}`); return null; });
    const [ctx, stock, spf, labels, health, tickets, months, approvals, info, accounts, activity, updates, almostOut, inHand] = await Promise.all([
      this.ent.context(orgId), safe('stock', this.stock.view(user, orgId)), safe('spf', this.spf.list(user, orgId)), safe('labels', this.labels.get(user, orgId)),
      safe('health', this.health.view(user, orgId)), safe('tickets', this.tickets.listForClient(orgId, user.organizationId ? user.id : undefined)), safe('money', this.pl.monthly(orgId, 6)),
      this.db.approval.findMany({ where: { organizationId: orgId, status: 'REQUESTED', OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }, select: { id: true, task: { select: { title: true } } } }),
      this.listingQuestions(orgId),
      this.db.marketplaceAccount.findMany({ where: { organizationId: orgId }, select: { marketplace: true, status: true, hasAccount: true } }),
      safe('activity', this.activity(orgId)), safe('updates', this.updates(user, orgId)), safe('sell', this.stock.almostOut(orgId)), safe('refill', this.stock.zeroButInHand(orgId)),
    ]);
    const sub = ctx.subscription ? await this.db.subscription.findFirst({ where: { id: ctx.subscription.id }, select: { status: true, currentPeriodEnd: true, cancelAtPeriodEnd: true, plan: { select: { name: true } } } }) : null;

    const tracked = stock?.items.filter((i) => i.openingSetAt !== null) ?? [];
    const low = tracked.filter((i) => i.low).sort((a, b) => a.balance - b.balance).map((i) => ({ item: i.item, balance: i.balance, lowAt: i.lowAt }));
    const sell = stock?.included ? almostOut ?? [] : [];
    const refill = stock?.included ? inHand ?? [] : [];
    const priced = tracked.filter((i) => i.rate !== null);
    const claims = spf?.claims ?? [];
    const count = (...s: string[]) => claims.filter((c) => s.includes(c.status)).length;
    const unsent = claims.filter((c) => c.status === 'FAILED' && !c.claimId && !c.submittedAt && Date.now() - new Date(c.createdAt).getTime() < 14 * DAY);
    const today = istDay();
    const run = labels?.runs.find((r) => r.day === today && !r.dry) ?? null;
    const last = months?.at(-1) ?? null;

    const todos: Todo[] = [];
    const add = (t: Todo) => { todos.push(t); };
    if (approvals.length) add({ key: 'approvals', urgent: true, title: `${plural(approvals.length, 'approval')} waiting for you`, detail: list(approvals.map((a) => a.task?.title ?? 'Approval'), 2), tab: 'notifications', action: 'Review' });
    if (sub?.currentPeriodEnd && sub.currentPeriodEnd.getTime() - Date.now() < 7 * DAY) {
      const on = sub.currentPeriodEnd.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
      const over = sub.currentPeriodEnd.getTime() < Date.now();
      add({ key: 'plan', urgent: true, title: `Your ${sub.plan.name} plan ${over ? 'ended' : 'ends'} on ${on}`, detail: 'Renew it so daily work does not stop.', tab: 'billing', action: 'Renew' });
    }
    if (info.length) add({ key: 'listing-info', urgent: true, title: `${plural(info.length, 'new listing')} ${info.length === 1 ? 'needs' : 'need'} details from you`, detail: list(info, 2), tab: 'listings', action: 'Answer' });
    if (unsent.length) add({ key: 'spf-unsent', urgent: true, title: `${plural(unsent.length, 'SPF claim')} could not be sent`, detail: `Order ${list(unsent.map((c) => c.orderId), 2)}. Open the return and send it again.`, tab: 'returns', action: 'Open' });
    const waiting = accounts.filter((a) => a.hasAccount && a.status !== 'CONNECTED');
    if (!accounts.length) add({ key: 'accounts', urgent: true, title: 'Add your seller account', detail: 'Give SOLLUNA access so work on Amazon and Flipkart can start.', tab: 'accounts', action: 'Add' });
    else if (waiting.length) add({ key: 'accounts', urgent: false, title: `${waiting.map((a) => mpName(a.marketplace)).join(' and ')} access is not confirmed yet`, detail: 'Check that you added SOLLUNA as a user.', tab: 'accounts', action: 'Check' });
    // Items in the "still on sale" card are not listed a second time.
    const rest = low.filter((i) => !sell.some((x) => x.item === i.item));
    if (rest.length) add({ key: 'low-stock', urgent: rest.some((i) => i.balance <= 0), title: `${plural(rest.length, `${sell.length ? 'other ' : ''}item`)} running low`, detail: list(rest.map((i) => `${i.item} (${i.balance} left)`)), tab: 'stock', action: 'See stock' });
    if (stock?.included && !tracked.length) add({ key: 'opening', urgent: false, title: 'Enter your opening stock once', detail: 'After that, orders and returns update your stock every day.', tab: 'stock', action: 'Enter stock' });
    if (last?.missingCost.length) add({ key: 'cost', urgent: false, title: `Purchase price missing for ${plural(last.missingCost.length, 'item')}`, detail: `${list(last.missingCost)}. Without it, ${last.label} profit is only an estimate.`, tab: 'reports', action: 'Add price' });

    // The month before this one: when its final report comes.
    const [y, m] = today.split('-').map(Number);
    const prev = new Date(Date.UTC(y, m - 2, 1));
    const prevKey = prev.toISOString().slice(0, 7);
    const upcoming = last?.period === prevKey && last.status !== 'TEMPORARY' ? null : { label: prev.toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }), due: Number(today.slice(8)) >= 20 };

    return {
      sell, refill,
      todos: todos.sort((a, b) => Number(b.urgent) - Number(a.urgent)),
      labels: labels?.included ? {
        enabled: labels.setting.enabled, time: labels.setting.time, markRtd: labels.setting.markRtd,
        today: run ? { state: run.status === 'FAILED' ? 'DELAYED' as const : run.status === 'DONE' || run.files > 0 ? 'DONE' as const : 'RUNNING' as const, accepted: run.accepted, labeled: run.labeled, rtd: run.rtd } : null,
      } : null,
      money: months ? { months, upcoming } : null,
      activity: stock?.included ? activity : null,
      stock: stock?.included ? { ready: tracked.length > 0, items: tracked.length, low: low.slice(0, 5), lowCount: low.length, value: Math.round(priced.reduce((a, i) => a + Math.max(0, i.balance) * i.rate!, 0)), unpriced: tracked.length - priced.length } : null,
      spf: stock?.included ? { approved: count('APPROVED'), recovered: claims.reduce((a, c) => a + (c.approved ?? 0), 0), processing: count('QUEUED', 'RUNNING', 'CONFIRMING', 'PROCESSING', 'SELLER_PENDING'), rejected: count('REJECTED', 'CLOSED') } : null,
      tickets: tickets ? { open: tickets.filter((t) => !t.closed).length, total: tickets.length, news: tickets.filter((t) => t.news).length } : null,
      listings: health?.included ? { checkedAt: health.latest?.checkedAt ?? null, issues: health.latest?.issues.length ?? 0 } : null,
      updates: updates ?? [],
    };
  }

  /** New listings where Flipkart's questions wait for the client (forms the owner filled are asked in the owner's chat). */
  private async listingQuestions(orgId: string): Promise<string[]> {
    const runs = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: 'FLIPKART_NEW_LISTING', status: 'NEEDS_INFO', requestId: { not: null } }, select: { requestId: true } });
    if (!runs.length) return [];
    const forms = await this.db.catalogForm.findMany({ where: { organizationId: orgId, requestId: { in: runs.map((r) => r.requestId!) } }, select: { title: true, createdById: true } });
    const clients = new Set((await this.db.user.findMany({ where: { id: { in: forms.map((f) => f.createdById) }, type: 'CUSTOMER' }, select: { id: true } })).map((u) => u.id));
    return forms.filter((f) => clients.has(f.createdById)).map((f) => f.title);
  }

  /** Orders taken out and returns received per day, the last 14 days (IST). Days before tracking began are left out. */
  private async activity(orgId: string) {
    const days = Array.from({ length: 14 }, (_, i) => istDay(new Date(Date.now() - (13 - i) * DAY)));
    const from = new Date(`${days[0]}T00:00:00+05:30`);
    const [first, moves] = await Promise.all([
      this.db.stockMove.findFirst({ where: { organizationId: orgId, kind: 'ORDER_OUT' }, orderBy: { at: 'asc' }, select: { at: true } }),
      this.db.stockMove.findMany({ where: { organizationId: orgId, kind: { in: ['ORDER_OUT', 'RETURN_IN'] }, OR: [{ at: { gte: from } }, { arrivedAt: { gte: from } }] }, select: { kind: true, at: true, arrivedAt: true } }),
    ]);
    if (!first) return [];
    const start = istDay(first.at);
    const by = new Map(days.filter((d) => d >= start).map((d) => [d, { day: d, orders: 0, returns: 0 }]));
    for (const x of moves) {
      const r = by.get(istDay(x.kind === 'RETURN_IN' ? x.arrivedAt ?? x.at : x.at));
      if (r) { if (x.kind === 'ORDER_OUT') r.orders++; else r.returns++; }
    }
    return [...by.values()];
  }

  private async updates(user: AuthUser, orgId: string) {
    const id = user.type === 'CUSTOMER' ? user.id : (await this.db.user.findFirst({ where: { organizationId: orgId, type: 'CUSTOMER' }, orderBy: { createdAt: 'asc' }, select: { id: true } }))?.id;
    if (!id) return [];
    const rows = await this.db.notification.findMany({ where: { AND: [visible(id), { type: { not: 'chat.message' } }] }, orderBy: { createdAt: 'desc' }, take: 5, select: { id: true, title: true, createdAt: true, readAt: true } });
    return rows.map((r) => ({ id: r.id, title: r.title, at: r.createdAt, unread: r.readAt === null }));
  }
}
