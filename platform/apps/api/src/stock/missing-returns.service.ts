import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Injectable, NotFoundException, OnModuleInit, Param, Post } from '@nestjs/common';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { AccessService } from '../common/access.service';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { EntitlementsService } from '../features/entitlements.service';
import type { StoredLine } from '../reports/flipkart-orders-pl';
import { ASK_DAYS, LAST_DAYS, MissingReturn, ReportStatus, missingReturns, readSince } from './missing-returns';
import { KIND_RUN, SEEN_KIND, StockService } from './stock.service';

const BACK_DAYS = 200;
const ist = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/**
 * "Not received" in Returns & SPF (Growth+, 29 Dec 2026): returned orders whose goods the returns check never saw. Reads saved
 * data only and sends nothing to Flipkart. The client can press "I have it" (kept as a 0-unit note, the stock does not change).
 * The client sees statuses from published P&L months only. Orders that become 60 days old go once to the owner's private chat.
 */
@Injectable()
export class MissingReturnsService implements OnModuleInit {
  constructor(private readonly db: PrismaService, private readonly access: AccessService, private readonly audit: AuditService, private readonly ent: EntitlementsService, private readonly stock: StockService, private readonly agent: ManagerAgentService) {}

  onModuleInit() {
    this.agent.ownerActions.set('missing_returns', (orgId, input) => this.text(orgId, (input as { client?: boolean } | undefined)?.client === true));
    // After a good returns check: only orders that became late since the check before it, so each is told once.
    this.stock.returnsCheckedListeners.push(async (orgId, before) => { if (before) await this.tell(orgId, before); });
  }

  private async included(orgId: string) { return this.ent.check(await this.ent.context(orgId), 'LOW_STOCK_ALERTS').allowed; }

  private async list(orgId: string, publishedOnly: boolean) {
    const from = new Date(Date.now() - BACK_DAYS * 86_400_000);
    // The monthly reports are big: one at a time, and only their returned orders are kept.
    const months = await this.db.ordersPl.findMany({ where: { organizationId: orgId, marketplace: 'FLIPKART', status: 'DONE', periodMonth: { gte: new Date(from.getTime() - 31 * 86_400_000) }, ...(publishedOnly ? { publishedAt: { not: null } } : {}) }, orderBy: { createdAt: 'desc' }, select: { id: true, periodMonth: true, createdAt: true } });
    const status = new Map<string, ReportStatus>(), seen = new Set<string>();
    for (const m of months) {
      const period = m.periodMonth.toISOString().slice(0, 7), newest = !seen.has(period);
      seen.add(period);
      const lines = ((await this.db.ordersPl.findUnique({ where: { id: m.id }, select: { lines: true } }))?.lines ?? []) as unknown as StoredLine[];
      for (const l of lines) {
        if (l.st !== 'RETURNED' && l.st !== 'RETURN_REQUESTED') continue;
        // The newest report of a month gives the status; an older one only since when it was returned.
        const known = status.get(l.id);
        if (newest) status.set(l.id, { status: l.st, asOf: m.createdAt });
        else if (known) known.asOf = m.createdAt;
      }
    }
    const refs = [...status.keys()], orders: { ref: string; item: string; sku: string; units: number; note: string | null; at: Date }[] = [];
    for (let k = 0; k < refs.length; k += 5000) orders.push(...(await this.db.stockMove.findMany({ where: { organizationId: orgId, kind: 'ORDER_OUT', ref: { in: refs.slice(k, k + 5000) }, at: { gte: from } }, select: { ref: true, item: true, sku: true, units: true, note: true, at: true } })));
    const [checks, back, claims] = await Promise.all([
      this.db.portalRun.findMany({ where: { organizationId: orgId, kind: KIND_RUN, status: 'DONE', AND: [{ input: { path: ['what'], equals: 'returns' } }, { input: { path: ['dry'], equals: false } }] }, select: { createdAt: true } }),
      this.db.stockMove.findMany({ where: { organizationId: orgId, kind: { in: ['RETURN_IN', 'CANCEL_IN', SEEN_KIND] }, at: { gte: from } }, select: { ref: true } }),
      this.db.spfClaim.findMany({ where: { organizationId: orgId, status: { not: 'FAILED' } }, select: { orderItemId: true } }),
    ]);
    const times = checks.map((c) => c.createdAt), lastCheck = times.length ? new Date(Math.max(...times.map((t) => t.getTime()))) : null;
    const rows = missingReturns({
      orders: orders.map((o) => ({ ...o, orderId: /order (\S+)/.exec(o.note ?? '')?.[1] ?? '' })), status,
      back: new Set([...back.map((b) => b.ref.split(':').pop()!), ...claims.map((c) => c.orderItemId)]), since: readSince(times), lastCheck,
    });
    return { rows, lastCheck };
  }

  async view(user: AuthUser, orgId: string) {
    await this.access.assertOrg(user, orgId);
    if (!(await this.included(orgId))) return { included: false, lastCheck: null, rows: [] };
    const r = await this.list(orgId, user.type === 'CUSTOMER');
    return { included: true, lastCheck: r.lastCheck, rows: r.rows };
  }

  /** "I have it" / undo: the goods are with the seller, only the bot did not see them. */
  async setSeen(user: AuthUser, orgId: string, ref: string, body: unknown) {
    await this.access.assertOrg(user, orgId);
    if (!(await this.included(orgId))) throw new ForbiddenException('Returns tracking is part of the Growth and Premium plans');
    const received = (body as { received?: unknown } | null)?.received;
    if (typeof received !== 'boolean') throw new BadRequestException('received must be true or false');
    const order = await this.db.stockMove.findFirst({ where: { organizationId: orgId, kind: 'ORDER_OUT', ref }, select: { item: true, sku: true, note: true } });
    if (!order) throw new NotFoundException('This order was not found');
    if (received) await this.db.stockMove.createMany({ data: [{ organizationId: orgId, item: order.item, sku: order.sku, units: 0, kind: SEEN_KIND, ref, counted: false, note: order.note }], skipDuplicates: true });
    else await this.db.stockMove.deleteMany({ where: { organizationId: orgId, kind: SEEN_KIND, ref } });
    await this.audit.log({ actor: user, action: received ? 'stock.return_received' : 'stock.return_received_undo', entity: 'StockMove', entityId: ref, organizationId: orgId });
    return { ok: true };
  }

  private async tell(orgId: string, before: Date) {
    if (!(await this.included(orgId))) return;
    const late = (await this.list(orgId, false)).rows.filter((r) => r.ask && r.askFrom > before);
    if (late.length) await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Returned on Flipkart, but the goods were not seen coming back (${late.length} order(s), ${ASK_DAYS}+ days):\n${late.slice(0, 10).map((r) => this.line(r)).join('\n')}${late.length > 10 ? `\n- and ${late.length - 10} more` : ''}\nFull list: Returns & SPF → Not received. Ask the client first whether they have them. Nothing was sent to Flipkart.` } });
  }

  private line(r: MissingReturn) { return `- order ${r.orderId || r.ref}, item ${r.ref}, ${r.sku || r.item}, sent ${ist(r.sentOn)}, ${r.days} days ago, ask Flipkart before ${ist(r.lastDay)}`; }

  async text(orgId: string, client: boolean): Promise<string> {
    if (!(await this.included(orgId))) return 'Returns tracking is not in this client\'s plan (Growth and Premium).';
    const { rows, lastCheck } = await this.list(orgId, client);
    if (!lastCheck) return 'No returns check has run yet, so nothing can be said about missing returns.';
    const ask = rows.filter((r) => r.ask), wait = rows.length - ask.length;
    return `Flipkart returns whose goods were not seen coming back (returns read until ${ist(lastCheck)}; orders the seller shipped, status from the monthly reports).\n${ASK_DAYS}+ days since the order was sent: ${ask.length}.${ask.length ? `\n${ask.slice(0, 15).map((r) => this.line(r)).join('\n')}${ask.length > 15 ? `\n- and ${ask.length - 15} more in Returns & SPF → Not received` : ''}` : ''}\nNewer ones, may still come: ${wait}.\nFirst ask the client whether they have these parcels; if yes, they press "I have it" in Returns & SPF → Not received. If not, offer a Flipkart Seller Support ticket with the order IDs. An undated Flipkart SPF FAQ says such a ticket must be raised within ${LAST_DAYS} days of the return: tell it as "Flipkart may refuse it later", not as a confirmed rule.`;
  }
}

@Controller('stock/missing-returns')
@CustomerOnly()
export class MissingReturnsController {
  constructor(private readonly s: MissingReturnsService) {}
  @Get() view(@CurrentUser() u: AuthUser) { return this.s.view(u, u.organizationId!); }
  @Post(':ref') @HttpCode(200) seen(@CurrentUser() u: AuthUser, @Param('ref') ref: string, @Body() b: unknown) { return this.s.setSeen(u, u.organizationId!, ref, b); }
}

@Controller('ops/clients/:orgId/stock/missing-returns')
@StaffOnly()
export class OpsMissingReturnsController {
  constructor(private readonly s: MissingReturnsService) {}
  @Get() view(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.view(u, o); }
  @Post(':ref') @HttpCode(200) seen(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Param('ref') ref: string, @Body() b: unknown) { return this.s.setSeen(u, o, ref, b); }
}
