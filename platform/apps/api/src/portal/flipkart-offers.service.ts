import { BadRequestException, Controller, Get, HttpCode, Injectable, Logger, OnModuleInit, Param, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { pace } from '../common/pace';
import { PrismaService } from '../common/prisma.service';
import { AccessService } from '../common/access.service';
import { AuditService } from '../common/audit.service';
import { EntitlementsService } from '../features/entitlements.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { PortalBotService } from './portal-bot.service';
import { FlipkartPageViewService } from './flipkart-page-view.service';
import { OrdersPlService } from '../reports/orders-pl.service';
import { checkDue, quietHour } from './daily-check';
import { OfferCheck, OfferRow, RoomRow, offerCheck, offerKey, offerLine, offerRows, offersFromFlipkart } from './offer-margin';

/**
 * Offers check (Growth+, PROMOTIONAL_MANAGEMENT; 27 Dec 2026). Every day at 8 PM IST the bot opens the client's Flipkart Seller
 * Hub → Growth → Offers READ ONLY (nothing is clicked) and reads every offer this seller can join from the list Flipkart sends its
 * own page (1 Jan 2027; before, only the visible text, where Flipkart shows one festival tab). Each offer is compared with the profit
 * per item of the latest PUBLISHED Flipkart P&L. A missed day is made up (daily-check.ts). New offers go to the owner's private chat. Joining or leaving an offer changes the
 * price: it needs the client's approval and is never done here. OFFERS_CHECK=off stops the daily run.
 */
export const OFFERS_KIND = 'FLIPKART_OFFERS';
const OFFER_LIST = /\/fkpromo\/get-fk-promotions\b/;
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
    if (!included) return { included, running: false, latest: null, failed: null };
    const running = this.running.has(orgId);
    const rooms = await this.pl.profitRoom(orgId);
    const rows = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: OFFERS_KIND }, orderBy: { createdAt: 'desc' }, take: 5, select: { status: true, input: true, error: true, createdAt: true } });
    const done = rows.find((r) => r.status === 'DONE');
    return {
      included, running,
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
    if (!l) return 'No offers check yet. It reads the Flipkart Offers page every day at 8 PM IST; a missed day is made up within the next hours.';
    const s = l.snap, rooms = await this.pl.profitRoom(orgId);
    const list = this.rows(s, rooms.items).slice(0, 20).map((o) => `- ${o.isNew ? 'NEW: ' : ''}${offerLine(o, o.check)}`).join('\n') || 'Flipkart has no offer for this client to join now.';
    const basis = rooms.month ? `Profit from the published ${rooms.month} P&L, before ads.` : 'No published Flipkart P&L yet, so the profit effect is not known.';
    return `Flipkart offers this client can join (${s.offers.length}), read ${istNow(l.at).toISOString().slice(0, 16).replace('T', ' ')} IST (read only). ${basis}\n${list}${s.notes ? `\nNote: ${s.notes}` : ''}\nThe page does not say which of the client's products each offer covers, so check that first. Joining an offer changes the price: it needs the client's approval, and SOLLUNA has not joined any.`;
  }

  private rows(s: OffersSnapshot, rooms: RoomRow[]): (OfferRow & { isNew: boolean; check: OfferCheck | null })[] {
    const fresh = new Set(s.newKeys);
    // The ones most items can take with a profit come first.
    return s.offers.map((o) => ({ ...o, isNew: fresh.has(offerKey(o)), check: offerCheck(o, rooms) }))
      .sort((a, b) => (b.check?.keeps.length ?? -1) - (a.check?.keeps.length ?? -1) || (a.check?.cost ?? 0) - (b.check?.cost ?? 0));
  }

  private async tick(now = new Date()) {
    if (this.busy || !this.bot.configured || !quietHour(now)) return;
    const orgs = await this.db.organization.findMany({ where: { subscriptions: { some: { status: { in: ['ACTIVE', 'GRACE_PERIOD'] } } }, marketplaceAccounts: { some: { marketplace: 'FLIPKART' } } }, select: { id: true } });
    this.busy = true;
    try {
      for (const o of orgs) {
        if (!(await this.included(o.id))) continue;
        if (!checkDue(now, await this.db.portalRun.findMany({ where: { organizationId: o.id, kind: OFFERS_KIND }, orderBy: { createdAt: 'desc' }, take: 6, select: { status: true, createdAt: true } }))) continue;
        await this.run(o.id, 'daily').catch((e) => this.log.warn(`offers check ${o.id}: ${(e as Error).message}`));
      }
    } finally { this.busy = false; }
  }

  async run(orgId: string, by: string): Promise<OffersSnapshot | string> {
    if (this.running.has(orgId)) return 'An offers check is already running for this client.';
    this.running.add(orgId);
    const day = istDay();
    try {
      const read = await this.read(orgId);
      const before = new Set(((await this.latest(orgId))?.snap.offers ?? []).map(offerKey));
      const snap: OffersSnapshot = { day, ...read, newKeys: read.offers.map(offerKey).filter((k) => !before.has(k)) };
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: OFFERS_KIND, status: 'DONE', input: { ...snap, by } as unknown as Prisma.InputJsonValue } });
      await this.audit.log({ action: 'offers_check.read', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { by, offers: snap.offers.length, new: snap.newKeys.length } }).catch(() => undefined);
      if (snap.newKeys.length) {
        const fresh = this.rows(snap, (await this.pl.profitRoom(orgId)).items).filter((o) => o.isNew);
        await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Offers (Flipkart): ${fresh.length} new offer(s) you can join.\n${fresh.slice(0, 8).map((o) => `- ${offerLine(o, o.check)}`).join('\n')}\nNothing was joined. Joining needs the client's approval.` } }).catch(() => undefined);
      }
      return snap;
    } catch (e) {
      const error = (e as Error).message.split('\n')[0].slice(0, 400);
      this.log.warn(`offers check ${orgId}: ${error}`);
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: OFFERS_KIND, status: 'FAILED', error, input: { day, by } } }).catch(() => undefined);
      return `Offers check failed: ${error}`;
    } finally { this.running.delete(orgId); }
  }

  /**
   * The offers as Flipkart's own page gets them. The page jumps to one tab by itself (a festival with 3 offers), so the text on it is
   * not the whole list: the answers to the page's own list requests are read, and the following pages are asked the same way (GET).
   */
  private async read(orgId: string): Promise<Pick<OffersSnapshot, 'offers' | 'notes'>> {
    return this.pages.use(orgId, 'offers', async (page, url) => {
      const lists: { url: string; rows: unknown[] }[] = [];
      let headers: Record<string, string> = {};
      page.on('response', (res) => {
        if (!OFFER_LIST.test(res.url()) || !res.ok()) return;
        headers = Object.fromEntries(Object.entries(res.request().headers()).filter(([k]) => /^(accept|x-|fk-)/i.test(k)));
        void res.json().then((b) => { const rows = offerRows(b); if (rows) lists.push({ url: res.url(), rows }); }).catch(() => undefined);
      });
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      for (let i = 0; i < 30 && !lists.length; i++) await page.waitForTimeout(1000);
      await page.waitForTimeout(4000); // the festival tab asks again
      if (!lists.length) throw new Error(/login|referral_url/i.test(page.url()) ? 'Flipkart asked to sign in again' : 'Flipkart did not show its offers list');
      const best = lists.reduce((a, b) => (b.rows.length > a.rows.length ? b : a));
      const raw = lists.flatMap((l) => l.rows), size = Number(new URL(best.url).searchParams.get('offset')) || 20;
      let notes = '';
      for (let n = 2, got = best.rows.length; got >= size; n++) {
        if (n > 10) { notes = `Only the first ${raw.length} offers were read.`; break; }
        const next = new URL(best.url); next.searchParams.set('pageNo', String(n));
        const answer = await page.evaluate(async (a) => { const r = await fetch(a.url, { credentials: 'include', headers: a.headers }); return r.ok ? r.json() : null; }, { url: next.toString(), headers }).catch(() => null);
        const rows = offerRows(answer);
        if (!rows) { notes = `Flipkart did not answer for page ${n} of the offers list.`; break; }
        raw.push(...rows); got = rows.length;
      }
      const offers = offersFromFlipkart(raw);
      if (raw.length && !offers.length) throw new Error('Flipkart changed its offers list; it could not be read');
      this.log.log(`offers check: ${offers.length} offers from ${lists.length} list(s); fields: ${Object.keys((raw[0] ?? {}) as object).join(',')}`.slice(0, 900));
      return { offers, notes };
    });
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
