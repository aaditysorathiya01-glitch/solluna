import { BadRequestException, Controller, Get, HttpCode, Injectable, Logger, OnModuleInit, Param, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import Anthropic from '@anthropic-ai/sdk';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { pace } from '../common/pace';
import { PrismaService } from '../common/prisma.service';
import { AccessService } from '../common/access.service';
import { AuditService } from '../common/audit.service';
import { EntitlementsService } from '../features/entitlements.service';
import { AGENT_MODEL, ManagerAgentService, PRICE } from '../chat/manager-agent.service';
import { PortalBotService } from './portal-bot.service';
import { FlipkartPageViewService } from './flipkart-page-view.service';
import { OrdersPlService } from '../reports/orders-pl.service';
import { checkDiag } from './check-diag';
import { OfferCheck, OfferRow, RoomRow, checkedOffers, offerCheck, offerKey, offerLine } from './offer-margin';

/**
 * Offers check (Growth+, PROMOTIONAL_MANAGEMENT; 27 Dec 2026). Every day at 8 PM IST the bot opens the client's Flipkart Seller
 * Hub → Growth → Offers (the "recommended" list) READ ONLY (FlipkartPageViewService: nothing is clicked). Haiku reads the
 * visible text into one row per offer, every value is checked against the page, and each offer is compared with the profit per
 * item of the latest PUBLISHED Flipkart P&L. New offers go to the owner's private chat. Joining or leaving an offer changes the
 * price: it needs the client's approval and is never done here. OFFERS_CHECK=off stops the daily run.
 */
export const OFFERS_KIND = 'FLIPKART_OFFERS';
const HOUR_IST = 20;
const istNow = (d = new Date()) => new Date(d.getTime() + 330 * 60_000);
const istDay = (d = new Date()) => istNow(d).toISOString().slice(0, 10);

export interface OffersSnapshot { day: string; offers: OfferRow[]; newKeys: string[]; notes: string }

@Injectable()
export class FlipkartOffersService implements OnModuleInit {
  private readonly log = new Logger('OffersCheck');
  private busy = false;
  private readonly running = new Set<string>();
  constructor(
    private readonly db: PrismaService, private readonly access: AccessService, private readonly audit: AuditService, private readonly ent: EntitlementsService,
    private readonly bot: PortalBotService, private readonly pages: FlipkartPageViewService, private readonly agent: ManagerAgentService,
    private readonly pl: OrdersPlService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('offers_check', async (orgId, input) => {
      if (String((input as { refresh?: unknown } | undefined)?.refresh) === 'true' && (await this.included(orgId))) {
        if (this.running.has(orgId)) return 'An offers check is already running for this client; ask again in a few minutes.';
        void this.run(orgId, 'owner chat').catch((e) => this.log.warn(`offers check ${orgId}: ${(e as Error).message}`));
        return `Started a fresh read of Flipkart's Offers page (2-3 minutes). Until it finishes, the last result:\n${await this.text(orgId)}`;
      }
      return this.text(orgId);
    });
    const diag = process.env.CHECK_DIAG;
    if (diag) setTimeout(() => void checkDiag(this.db, this.bot, diag).catch((e) => this.log.warn(`diag: ${(e as Error).message}`)), 45_000);
    if (process.env.OFFERS_CHECK === 'off') return;
    pace.every(5 * 60_000, () => this.tick().catch((e) => this.log.warn(`offers check tick: ${(e as Error).message}`)));
  }

  private async orgFor(user: AuthUser, orgId?: string) {
    const id = user.type === 'CUSTOMER' ? user.organizationId! : orgId;
    if (!id) throw new BadRequestException('organizationId is required');
    await this.access.assertOrg(user, id);
    return id;
  }
  private async included(orgId: string) { return this.ent.check(await this.ent.context(orgId), 'PROMOTIONAL_MANAGEMENT').allowed; }
  private async latest(orgId: string) {
    const row = await this.db.portalRun.findFirst({ where: { organizationId: orgId, kind: OFFERS_KIND, status: 'DONE' }, orderBy: { createdAt: 'desc' } });
    return row ? { at: row.createdAt, snap: row.input as unknown as OffersSnapshot } : null;
  }

  async view(user: AuthUser, orgIdParam?: string) {
    const orgId = await this.orgFor(user, orgIdParam);
    const included = await this.included(orgId);
    if (!included) return { included, latest: null, failed: null };
    const rooms = await this.pl.profitRoom(orgId);
    const rows = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: OFFERS_KIND }, orderBy: { createdAt: 'desc' }, take: 5, select: { status: true, input: true, error: true, createdAt: true } });
    const done = rows.find((r) => r.status === 'DONE');
    return {
      included,
      latest: done ? { checkedAt: done.createdAt, notes: (done.input as unknown as OffersSnapshot).notes, month: rooms.month, offers: this.rows(done.input as unknown as OffersSnapshot, rooms.items) } : null,
      failed: rows[0]?.status === 'FAILED' ? { at: rows[0].createdAt, error: rows[0].error } : null,
    };
  }

  /** Staff: read now, in the background (heavy job, never inside the HTTP request). */
  async runNow(user: AuthUser, orgId: string) {
    await this.orgFor(user, orgId);
    if (!(await this.included(orgId))) throw new BadRequestException('Promotional Management is not in this client\'s plan');
    if (!this.bot.configured) throw new BadRequestException('The portal bot is not set up on this server.');
    if (this.running.has(orgId)) return { started: false, message: 'An offers check is already running for this client.' };
    void this.run(orgId, `staff ${user.id}`).catch((e) => this.log.warn(`offers check ${orgId}: ${(e as Error).message}`));
    return { started: true, message: 'Started. The result shows here in about 2-3 minutes.' };
  }

  async text(orgId: string): Promise<string> {
    if (!(await this.included(orgId))) return 'Promotional Management is not in this client\'s plan (Growth and Premium).';
    const l = await this.latest(orgId);
    if (!l) return 'No offers check yet. It reads the Flipkart Offers page every day at 8 PM IST.';
    const s = l.snap, rooms = await this.pl.profitRoom(orgId);
    const list = this.rows(s, rooms.items).slice(0, 20).map((o) => `- ${o.isNew ? 'NEW: ' : ''}${offerLine(o, o.check)}`).join('\n') || 'No recommended offer was shown.';
    const basis = rooms.month ? `Profit from the published ${rooms.month} P&L, before ads.` : 'No published Flipkart P&L yet, so the profit effect is not known.';
    return `Flipkart recommended offers, read ${istNow(l.at).toISOString().slice(0, 16).replace('T', ' ')} IST (read only). ${basis}\n${list}${s.notes ? `\nNote: ${s.notes}` : ''}\nThe page does not say which of the client's products each offer covers, so check that first. Joining an offer changes the price: it needs the client's approval, and SOLLUNA has not joined any.`;
  }

  private rows(s: OffersSnapshot, rooms: RoomRow[]): (OfferRow & { isNew: boolean; check: OfferCheck | null })[] {
    const fresh = new Set(s.newKeys);
    return s.offers.map((o) => ({ ...o, isNew: fresh.has(offerKey(o)), check: offerCheck(o, rooms) }));
  }

  private async tick(now = new Date()) {
    if (this.busy || !this.bot.configured || istNow(now).getUTCHours() !== HOUR_IST) return;
    const day = istDay(now);
    const orgs = await this.db.organization.findMany({ where: { subscriptions: { some: { status: { in: ['ACTIVE', 'GRACE_PERIOD'] } } }, marketplaceAccounts: { some: { marketplace: 'FLIPKART' } } }, select: { id: true } });
    this.busy = true;
    try {
      for (const o of orgs) {
        if (!(await this.included(o.id))) continue;
        const tries = await this.db.portalRun.findMany({ where: { organizationId: o.id, kind: OFFERS_KIND, input: { path: ['day'], equals: day } }, select: { status: true } });
        if (tries.some((t) => t.status === 'DONE') || tries.length >= 2) continue;
        await this.run(o.id, 'daily').catch((e) => this.log.warn(`offers check ${o.id}: ${(e as Error).message}`));
      }
    } finally { this.busy = false; }
  }

  async run(orgId: string, by: string): Promise<OffersSnapshot | string> {
    if (this.running.has(orgId)) return 'An offers check is already running for this client.';
    this.running.add(orgId);
    const day = istDay();
    try {
      const page = await this.pages.view(orgId, { page: 'offers' });
      if (!page.startsWith('Opened ')) {
        await this.db.portalRun.create({ data: { organizationId: orgId, kind: OFFERS_KIND, status: 'FAILED', error: page.slice(0, 400), input: { day, by } } });
        return page;
      }
      const read = await this.extract(orgId, page);
      const before = new Set(((await this.latest(orgId))?.snap.offers ?? []).map(offerKey));
      const snap: OffersSnapshot = { day, ...read, newKeys: read.offers.map(offerKey).filter((k) => !before.has(k)) };
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: OFFERS_KIND, status: 'DONE', input: { ...snap, by } as unknown as Prisma.InputJsonValue } });
      await this.audit.log({ action: 'offers_check.read', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { by, offers: snap.offers.length, new: snap.newKeys.length } }).catch(() => undefined);
      if (snap.newKeys.length) {
        const fresh = this.rows(snap, (await this.pl.profitRoom(orgId)).items).filter((o) => o.isNew);
        await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Offers (Flipkart): ${fresh.length} new recommended offer(s).\n${fresh.slice(0, 8).map((o) => `- ${offerLine(o, o.check)}`).join('\n')}\nNothing was joined. Joining needs the client's approval.` } }).catch(() => undefined);
      }
      return snap;
    } catch (e) {
      const error = (e as Error).message.split('\n')[0].slice(0, 400);
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: OFFERS_KIND, status: 'FAILED', error, input: { day, by } } }).catch(() => undefined);
      return `Offers check failed: ${error}`;
    } finally { this.running.delete(orgId); }
  }

  private async extract(orgId: string, page: string): Promise<Pick<OffersSnapshot, 'offers' | 'notes'>> {
    const system = [
      'You read the visible text of the Flipkart Seller Hub Growth → Offers page (recommended promotions) of one seller.',
      'Return ONLY JSON: {"offers": [{"name": string, "discount": string, "percent": number | null, "sellerShare": number | null, "starts": string, "ends": string, "joinBy": string, "products": string, "status": string}], "notes": string}.',
      'One entry per offer the page lists; a menu, a tab or a tip is not an offer. Copy every string exactly as the page shows it, "" when it is not shown. At most 40.',
      'discount = the wording of the discount (e.g. "Extra 5% off", "Min 50% off on MRP"). percent = the number in it. sellerShare = the percent of the discount the seller pays, only if the page states it for this offer, else null. products = how many or which products it covers, as shown.',
      'notes = one short line on what could not be seen (e.g. the page asked to log in, or only the first offers were visible); "" if nothing. Never compute or invent a value.',
    ].join('\n');
    const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 6000, system, messages: [{ role: 'user', content: page }] });
    const out = res.content.filter((x): x is Anthropic.TextBlock => x.type === 'text').map((x) => x.text).join('').trim();
    const cost = res.usage.input_tokens * PRICE.input + res.usage.output_tokens * PRICE.output;
    await this.db.agentRun.create({ data: { organizationId: orgId, status: 'DONE', model: AGENT_MODEL, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens, costMicroUsd: Math.round(cost), note: 'offers check', finishedAt: new Date(), trace: { kind: 'offers_check', answer: out.slice(0, 1500) } } }).catch(() => undefined);
    let j: { offers?: unknown; notes?: unknown } = {};
    try { j = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)); } catch { throw new Error(`could not read the page's answer (${out.length} chars)`); }
    if (!Array.isArray(j.offers)) throw new Error('the answer had no offers list');
    return { offers: checkedOffers(j.offers, page), notes: typeof j.notes === 'string' ? j.notes.trim().slice(0, 300) : '' };
  }
}

@Controller('offers-check')
@CustomerOnly()
export class OffersCheckController {
  constructor(private readonly s: FlipkartOffersService) {}
  @Get() view(@CurrentUser() u: AuthUser) { return this.s.view(u); }
}

@Controller('ops/clients/:orgId/offers-check')
@StaffOnly()
export class OpsOffersCheckController {
  constructor(private readonly s: FlipkartOffersService) {}
  @Get() view(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.view(u, o); }
  @Post('run') @HttpCode(200) run(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.runNow(u, o); }
}
