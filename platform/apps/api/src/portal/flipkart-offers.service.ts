import { BadRequestException, Body, Controller, Get, HttpCode, Injectable, Logger, OnModuleInit, Param, Post } from '@nestjs/common';
import { Prisma, type PromotionStatus } from '@prisma/client';
import { z } from 'zod';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { pace } from '../common/pace';
import { PrismaService } from '../common/prisma.service';
import { AccessService } from '../common/access.service';
import { AuditService } from '../common/audit.service';
import { EntitlementsService } from '../features/entitlements.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { PipelineService } from '../chat/pipeline.service';
import { PortalBotService } from './portal-bot.service';
import { FlipkartPageViewService } from './flipkart-page-view.service';
import { OrdersPlService } from '../reports/orders-pl.service';
import { checkDue, quietHour } from './daily-check';
import { OfferCheck, OfferRow, RoomRow, offerCheck, offerKey, offerLine, offerRows, offerTerms, offersFromFlipkart } from './offer-margin';

/**
 * Offers check (Growth+, PROMOTIONAL_MANAGEMENT; 27 Dec 2026). Every day at 8 PM IST the bot opens the client's Flipkart Seller
 * Hub → Growth → Offers READ ONLY (nothing is clicked) and reads every offer this seller can join from the list Flipkart sends its
 * own page (1 Jan 2027; before, only the visible text, where Flipkart shows one festival tab). Each offer is compared with the profit
 * per item of the latest PUBLISHED Flipkart P&L. A missed day is made up (daily-check.ts). New offers go to the owner's private chat. Joining or leaving an offer changes the
 * price. Joining (owner, 1 Jan 2027: "bot offer join kare, client ki approval pe"): the client picks the items and confirms this offer's exact
 * terms on the Offers check; that is the approval (PRICE_CHANGE). The bot then opens the offer and shows the owner what Flipkart asks; it
 * presses no join button, because that form was never seen yet and some join every product at once. "Joined" is said only when
 * Flipkart's own list says so. Other terms than the approved ones need a new yes. OFFERS_CHECK=off stops the daily run.
 */
export const OFFERS_KIND = 'FLIPKART_OFFERS';
const OFFER_LIST = /\/fkpromo\/get-fk-promotions\b/;
const istNow = (d = new Date()) => new Date(d.getTime() + 330 * 60_000);
const istDay = (d = new Date()) => istNow(d).toISOString().slice(0, 10);

export const JOIN_KIND = 'FLIPKART_OFFER_JOIN';
const OPEN: PromotionStatus[] = ['CLIENT_APPROVED', 'SUBMITTED', 'CLIENT_APPROVAL_REQUIRED'];
interface JoinDetails { offerId: string; name: string; terms: string; line: string; items: string[] }
export interface OffersSnapshot { day: string; offers: OfferRow[]; newKeys: string[]; notes: string }

@Injectable()
export class FlipkartOffersService implements OnModuleInit {
  private readonly log = new Logger('OffersCheck');
  private busy = false;
  private readonly running = new Set<string>();
  constructor(
    private readonly db: PrismaService, private readonly access: AccessService, private readonly audit: AuditService, private readonly ent: EntitlementsService,
    private readonly bot: PortalBotService, private readonly pages: FlipkartPageViewService, private readonly agent: ManagerAgentService,
    private readonly pl: OrdersPlService, private readonly pipelines: PipelineService,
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
    const joins = new Map((await this.joins(orgId)).reverse().map((j) => [(j.details as unknown as JoinDetails).offerId, j]));
    return {
      included, running,
      latest: done ? { checkedAt: done.createdAt, notes: (done.input as unknown as OffersSnapshot).notes, month: rooms.month, items: rooms.items.map((i) => i.item), offers: this.rows(done.input as unknown as OffersSnapshot, rooms.items).map((o) => { const j = joins.get(o.id ?? ''); return { ...o, join: j ? { status: j.status, items: (j.details as unknown as JoinDetails).items } : null }; }) } : null,
      failed: rows[0]?.status === 'FAILED' ? { at: rows[0].createdAt, error: rows[0].error } : null,
    };
  }

  private joins(orgId: string) {
    return this.db.promotionRequest.findMany({ where: { organizationId: orgId, marketplace: 'FLIPKART', type: 'OFFER', status: { in: [...OPEN, 'APPROVED'] } }, orderBy: { createdAt: 'desc' }, take: 200 });
  }

  /** The client's yes to one offer: these items, these exact terms. */
  async join(user: AuthUser, body: unknown) {
    const d = z.object({ id: z.string().min(1).max(60), terms: z.string().max(400), items: z.array(z.string().min(1).max(200)).min(1).max(300) }).safeParse(body);
    if (!d.success) throw new BadRequestException('Select at least one product.');
    const orgId = await this.orgFor(user);
    if (!(await this.included(orgId))) throw new BadRequestException('Promotional Management is part of the Growth and Premium plans.');
    const l = await this.latest(orgId), offer = l?.snap.offers.find((o) => o.id === d.data.id);
    if (!l || !offer || Date.now() - l.at.getTime() > 3 * 86_400_000) throw new BadRequestException('This offer is not in the latest list any more. Please reload the page.');
    if (offer.status !== 'Not joined') throw new BadRequestException('Flipkart already shows this offer as joined.');
    if (offerTerms(offer) !== d.data.terms) throw new BadRequestException('Flipkart changed the terms of this offer. Please reload the page and look at them again.');
    const rooms = await this.pl.profitRoom(orgId), items = [...new Set(d.data.items)];
    if (items.some((i) => !rooms.items.some((x) => x.item === i))) throw new BadRequestException('A product was not found. Please reload the page.');
    if ((await this.joins(orgId)).some((j) => j.status !== 'CLIENT_APPROVAL_REQUIRED' && (j.details as unknown as JoinDetails).offerId === offer.id)) throw new BadRequestException('You already approved this offer.');
    const details: JoinDetails = { offerId: offer.id!, name: offer.name, terms: d.data.terms, line: offerLine(offer, offerCheck(offer, rooms.items.filter((x) => items.includes(x.item)))), items };
    const id = await this.db.$transaction(async (tx) => {
      // A yes to the old terms is replaced by this one.
      await tx.promotionRequest.updateMany({ where: { organizationId: orgId, type: 'OFFER', status: 'CLIENT_APPROVAL_REQUIRED', details: { path: ['offerId'], equals: offer.id! } }, data: { status: 'CLOSED' } });
      const a = await tx.approval.create({ data: { organizationId: orgId, actionType: 'PRICE_CHANGE', status: 'APPROVED', requestedById: 'offers-check', decidedById: user.id, decidedAt: new Date(), parameters: { marketplace: 'FLIPKART', action: 'JOIN_OFFER', ...details } } });
      return (await tx.promotionRequest.create({ data: { organizationId: orgId, marketplace: 'FLIPKART', type: 'OFFER', status: 'CLIENT_APPROVED', approvalId: a.id, details: details as unknown as Prisma.InputJsonValue } })).id;
    });
    await this.audit.log({ action: 'offer_join.approved', entity: 'PromotionRequest', entityId: id, organizationId: orgId, after: details as unknown as Prisma.InputJsonValue });
    void this.openOffer(orgId, id, offer, details).catch((e) => this.log.warn(`offer join ${orgId}: ${(e as Error).message}`));
    return { ok: true };
  }

  /** The client takes the yes back, as long as Flipkart does not show the offer as joined. */
  async cancel(user: AuthUser, body: unknown) {
    const orgId = await this.orgFor(user), offerId = String((body as { id?: unknown })?.id ?? '');
    const j = (await this.joins(orgId)).find((x) => x.status !== 'APPROVED' && (x.details as unknown as JoinDetails).offerId === offerId);
    if (!j) throw new BadRequestException('There is nothing to take back for this offer. If it is already joined, tell your manager in Manager Chat.');
    await this.db.$transaction([this.db.promotionRequest.update({ where: { id: j.id }, data: { status: 'CLOSED' } }), ...(j.approvalId ? [this.db.approval.update({ where: { id: j.approvalId }, data: { status: 'DECLINED' } })] : [])]);
    await this.audit.log({ action: 'offer_join.cancelled', entity: 'PromotionRequest', entityId: j.id, organizationId: orgId, after: { offerId, by: user.id } });
    await this.owner(orgId, `The client took back the yes to the Flipkart offer "${(j.details as unknown as JoinDetails).name}". Do not join it; if it was joined by hand already, leave it on Flipkart.`);
    return { ok: true };
  }
  private async owner(orgId: string, body: string) { await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: body.slice(0, 6000) } }).catch(() => undefined); }

  /** Opens the approved offer on Flipkart and keeps what the page asks. Nothing that could join is pressed. */
  private async openOffer(orgId: string, id: string, offer: OfferRow, d: JoinDetails) {
    const shots: { step: string; png: string }[] = [];
    let error: string | null = null, seen = '';
    try {
      await this.pages.use(orgId, 'offers', async (page, url) => {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await page.waitForTimeout(10_000);
        await this.bot.dismissPopups(page);
        const snap = async (step: string) => { const png = await page.screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
        // The smallest box that holds this offer's name and a button. Flipkart writes some names with _ instead of a space.
        seen = await page.evaluate((name) => {
          const flat = (t: string) => t.replace(/[_\s]+/g, ' ').trim().toLowerCase();
          const boxes = Array.from(document.querySelectorAll('div, li, tr')).filter((e) => flat(e.textContent ?? '').includes(name) && e.querySelector('button, a, [role="button"]') && (e as HTMLElement).getClientRects().length);
          const box = boxes[boxes.length - 1] as HTMLElement | undefined;
          if (!box) return '';
          box.scrollIntoView({ block: 'center' });
          return `${box.innerText.replace(/\s+/g, ' ').slice(0, 400)} | buttons: ${Array.from(box.querySelectorAll('button, a, [role="button"], input')).map((b) => `${b.tagName} "${(b.textContent ?? '').trim().slice(0, 40)}"`).join(', ').slice(0, 500)}`;
        }, offer.name.toLowerCase());
        await snap('Offer on Flipkart');
        if (!seen) throw new Error('the offer is not on the first screen of the Offers page');
      });
    } catch (e) { error = (e as Error).message.split('\n')[0].slice(0, 400); }
    this.log.log(`offer join ${id}: ${seen || error}`);
    await this.db.portalRun.create({ data: { organizationId: orgId, kind: JOIN_KIND, status: error ? 'FAILED' : 'DONE', error, input: { promotionId: id, ...d, seen } as unknown as Prisma.InputJsonValue, shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
    const skus = await this.db.skuItem.findMany({ where: { organizationId: orgId, item: { in: d.items } }, select: { sku: true }, take: 300 });
    await this.owner(orgId, `The client approved a Flipkart offer.\n${d.line}\nOnly these products: ${d.items.join(', ')}${skus.length ? ` (SKUs: ${skus.map((x) => x.sku).join(', ')})` : ''}.\nPlease join it on Seller Hub → Growth → Offers with exactly these products; the bot does not press the join button yet.${error ? ` The bot could not open the offer: ${error}.` : ' Screenshot: Admin → Portal bot.'} The client is told when Flipkart shows it as joined.`);
  }

  /** What Flipkart's own list says about the approved offers. */
  private async confirm(orgId: string, offers: OfferRow[]) {
    for (const j of (await this.joins(orgId)).filter((x) => x.status !== 'APPROVED')) {
      const d = j.details as unknown as JoinDetails, o = offers.find((x) => x.id === d.offerId);
      if (!o) continue; // not in the list: nothing is known
      if (o.status !== 'Not joined') {
        await this.db.promotionRequest.update({ where: { id: j.id }, data: { status: 'APPROVED' } });
        await this.audit.log({ action: 'offer_join.confirmed', entity: 'PromotionRequest', entityId: j.id, organizationId: orgId, after: { offerId: d.offerId, flipkart: o.status } });
        await this.owner(orgId, `Flipkart shows the offer "${d.name}" as joined (${o.status}).`);
        for (const l of this.pipelines.clientTurnListeners) await l(orgId, `Flipkart now shows the offer "${d.name}" as joined, which the client approved. Tell the client in one or two short lines. Do not promise more sales.`).catch(() => undefined);
      } else if (j.status === 'CLIENT_APPROVED' && offerTerms(o) !== d.terms) {
        await this.db.promotionRequest.update({ where: { id: j.id }, data: { status: 'CLIENT_APPROVAL_REQUIRED' } });
        if (j.approvalId) await this.db.approval.update({ where: { id: j.approvalId }, data: { status: 'EXPIRED' } });
        await this.owner(orgId, `Flipkart changed the terms of the offer "${d.name}" after the client's yes. Do not join it: the client has to confirm the new terms on the Offers check first.`);
      }
    }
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
    return `Flipkart offers this client can join (${s.offers.length}), read ${istNow(l.at).toISOString().slice(0, 16).replace('T', ' ')} IST (read only). ${basis}\n${list}${s.notes ? `\nNote: ${s.notes}` : ''}\nThe page does not say which of the client's products each offer covers, so check that first. Joining an offer changes the price: the client approves it with the products in Reports → Offers check → Join this offer.${(await this.joins(orgId)).map((j) => `\n${(j.details as unknown as JoinDetails).name}: ${j.status === 'APPROVED' ? 'joined, Flipkart shows it' : j.status === 'CLIENT_APPROVAL_REQUIRED' ? 'Flipkart changed the terms, the client has to confirm again' : 'approved by the client, not joined yet'}.`).join('') || ' The client has approved none so far.'}`;
  }

  private rows(s: OffersSnapshot, rooms: RoomRow[]): (OfferRow & { isNew: boolean; terms: string; check: OfferCheck | null })[] {
    const fresh = new Set(s.newKeys);
    // The ones most items can take with a profit come first.
    return s.offers.map((o) => ({ ...o, isNew: fresh.has(offerKey(o)), terms: offerTerms(o), check: offerCheck(o, rooms) }))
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
      await this.confirm(orgId, snap.offers).catch((e) => this.log.warn(`offer join check ${orgId}: ${(e as Error).message}`));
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
  @Post('join') @HttpCode(200) join(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.s.join(u, b); }
  @Post('cancel') @HttpCode(200) cancel(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.s.cancel(u, b); }
}

@Controller('ops/clients/:orgId/offers-check')
@StaffOnly()
export class OpsOffersCheckController {
  constructor(private readonly s: FlipkartOffersService) {}
  @Get() view(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.view(u, o); }
  @Post('run') @HttpCode(200) run(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.runNow(u, o); }
}
