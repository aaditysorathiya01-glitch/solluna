import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, Logger, OnModuleInit, Param, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { pace } from '../common/pace';
import { PrismaService } from '../common/prisma.service';
import { AccessService } from '../common/access.service';
import { AuditService } from '../common/audit.service';
import { EntitlementsService } from '../features/entitlements.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { PortalBotService } from './portal-bot.service';
import { checkDue, quietHour } from './daily-check';
import { Seen, Watch, competitorNews, isWall, pageFacts, productUrl } from './competitor-page';

/**
 * Competitor prices (Growth+, COMPETITOR_PRICE_MONITORING; owner's yes 1 Jan 2027). The client (or staff) adds the public Flipkart
 * pages of competing products, and their own one to compare with. Once a day after 8 PM IST a browser WITHOUT any seller login opens
 * each page one after the other, slowly, and keeps price, stock and rating. When Flipkart asks for a person (captcha) or refuses,
 * the run stops; nothing is tried to get past it. No price is ever changed here. COMPETITOR_CHECK=off stops the daily run.
 */
export const COMPETITOR_KIND = 'COMPETITOR_PRICES';
const MAX_LINKS = 20, KEEP_DAYS = 90, GAP_MS = 6000;
const istDay = (d = new Date()) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

@Injectable()
export class CompetitorPricesService implements OnModuleInit {
  private readonly log = new Logger('CompetitorPrices');
  private readonly running = new Set<string>();
  private busy = false;
  constructor(private readonly db: PrismaService, private readonly access: AccessService, private readonly audit: AuditService, private readonly ent: EntitlementsService, private readonly bot: PortalBotService, private readonly agent: ManagerAgentService) {}

  onModuleInit() {
    this.agent.ownerActions.set('competitor_prices', (orgId) => this.text(orgId));
    if (process.env.COMPETITOR_CHECK === 'off') return;
    pace.every(5 * 60_000, () => this.tick().catch((e) => this.log.warn(`tick: ${(e as Error).message}`)));
  }

  private async orgFor(user: AuthUser, orgId?: string) {
    const id = user.type === 'CUSTOMER' ? user.organizationId! : orgId;
    if (!id) throw new BadRequestException('organizationId is required');
    await this.access.assertOrg(user, id);
    return id;
  }
  private async included(orgId: string) { return this.ent.check(await this.ent.context(orgId), 'COMPETITOR_PRICE_MONITORING').allowed; }
  private async rows(orgId: string) {
    return (await this.db.competitorWatch.findMany({ where: { organizationId: orgId }, orderBy: [{ product: 'asc' }, { mine: 'desc' }, { createdAt: 'asc' }] })).map((r) => ({ ...r, history: (Array.isArray(r.history) ? r.history : []) as unknown as Seen[] }));
  }

  async view(user: AuthUser, orgIdParam?: string) {
    const orgId = await this.orgFor(user, orgIdParam);
    if (!(await this.included(orgId))) return { included: false, running: false, max: MAX_LINKS, rows: [] };
    return { included: true, running: this.running.has(orgId), max: MAX_LINKS, rows: (await this.rows(orgId)).map((r) => ({ id: r.id, product: r.product, url: r.url, mine: r.mine, title: r.title, checkedAt: r.checkedAt, error: r.error, now: r.history.at(-1) ?? null, before: r.history.slice(-8, -1) })) };
  }

  async add(user: AuthUser, body: unknown, orgIdParam?: string) {
    const d = z.object({ product: z.string().trim().min(1).max(100), url: z.string().min(1).max(2000), mine: z.boolean().default(false) }).safeParse(body);
    if (!d.success) throw new BadRequestException('Enter the product name and the Flipkart link.');
    const orgId = await this.orgFor(user, orgIdParam), url = productUrl(d.data.url);
    if (!(await this.included(orgId))) throw new BadRequestException('Competitor price monitoring is part of the Growth and Premium plans.');
    if (!url) throw new BadRequestException('This is not a Flipkart product link. Open the product on Flipkart and copy its link.');
    if (await this.db.competitorWatch.count({ where: { organizationId: orgId } }) >= MAX_LINKS) throw new BadRequestException(`At most ${MAX_LINKS} links. Remove one first.`);
    if (await this.db.competitorWatch.findFirst({ where: { organizationId: orgId, url }, select: { id: true } })) throw new BadRequestException('This link is already in the list.');
    // The same product written another way belongs to the same group.
    const same = (await this.rows(orgId)).find((r) => r.product.toLowerCase() === d.data.product.toLowerCase());
    const row = await this.db.competitorWatch.create({ data: { organizationId: orgId, product: same?.product ?? d.data.product, url, mine: d.data.mine } });
    await this.audit.log({ action: 'competitor_link.added', entity: 'CompetitorWatch', entityId: row.id, organizationId: orgId, after: { product: row.product, url, mine: row.mine, by: user.id } });
    return { ok: true };
  }
  async remove(user: AuthUser, id: string, orgIdParam?: string) {
    const orgId = await this.orgFor(user, orgIdParam);
    const r = await this.db.competitorWatch.deleteMany({ where: { id, organizationId: orgId } });
    if (!r.count) throw new BadRequestException('This link was not found. Please reload the page.');
    await this.audit.log({ action: 'competitor_link.removed', entity: 'CompetitorWatch', entityId: id, organizationId: orgId, after: { by: user.id } });
    return { ok: true };
  }
  async runNow(user: AuthUser, orgId: string) {
    await this.orgFor(user, orgId);
    if (!(await this.included(orgId))) throw new BadRequestException('Competitor price monitoring is not in this client\'s plan');
    if (!this.bot.configured) throw new BadRequestException('The portal bot is not set up on this server.');
    if (this.running.has(orgId)) return { message: 'A check is already running for this client.' };
    void this.run(orgId, `staff ${user.id}`).catch((e) => this.log.warn(`${orgId}: ${(e as Error).message}`));
    return { message: 'Started. Prices show here in a few minutes.' };
  }

  async text(orgId: string): Promise<string> {
    if (!(await this.included(orgId))) return 'Competitor price monitoring is not in this client\'s plan (Growth and Premium).';
    const rows = await this.rows(orgId);
    if (!rows.length) return 'No competitor links yet. The client adds the Flipkart links of competing products, and of their own product to compare with, in Reports → Competitor prices. They are then read every day after 8 PM IST.';
    return `Competitor prices from public Flipkart pages (read only):\n${rows.map((r) => { const n = r.history.at(-1), p = r.history.at(-2); return `- ${r.product} | ${r.mine ? 'OUR product' : 'competitor'} | ${r.title ?? r.url} | ${!n ? 'not read yet' : `${n.stock === false ? 'sold out' : n.price === null ? 'price not shown' : `₹${n.price}`}${p?.price && p.price !== n.price ? ` (before ₹${p.price})` : ''}${n.rating ? `, rating ${n.rating}` : ''}, read ${n.d}`}${r.error ? `; last try: ${r.error}` : ''}`; }).join('\n')}\nPack sizes can differ: compare only the same pack. Changing our price needs the client's approval.`;
  }

  private async tick(now = new Date()) {
    if (this.busy || !this.bot.configured || !quietHour(now)) return;
    const orgs = await this.db.competitorWatch.groupBy({ by: ['organizationId'] });
    this.busy = true;
    try {
      for (const { organizationId: id } of orgs) {
        if (!(await this.db.organization.findFirst({ where: { id, subscriptions: { some: { status: { in: ['ACTIVE', 'GRACE_PERIOD'] } } } }, select: { id: true } })) || !(await this.included(id))) continue;
        if (!checkDue(now, await this.db.portalRun.findMany({ where: { organizationId: id, kind: COMPETITOR_KIND }, orderBy: { createdAt: 'desc' }, take: 6, select: { status: true, createdAt: true } }))) continue;
        await this.run(id, 'daily');
      }
    } finally { this.busy = false; }
  }

  async run(orgId: string, by: string) {
    if (this.running.has(orgId)) return;
    this.running.add(orgId);
    const day = istDay();
    let read = 0, stopped: string | null = null;
    try {
      const list = await this.rows(orgId);
      if (!list.length) return;
      await this.pages(orgId, list.map((r) => r.url), async (n, got) => {
        const r = list[n];
        if (typeof got === 'string' || (got.price === null && got.stock !== false)) {
          r.error = typeof got === 'string' ? got : 'Flipkart did not show a price';
          await this.db.competitorWatch.updateMany({ where: { id: r.id, organizationId: orgId }, data: { error: r.error, checkedAt: new Date() } });
          return;
        }
        read++;
        r.history = [...r.history.filter((h) => h.d !== day), { d: day, price: got.price, mrp: got.mrp, rating: got.rating, stock: got.stock }].slice(-KEEP_DAYS);
        r.title = got.title || r.title;
        await this.db.competitorWatch.updateMany({ where: { id: r.id, organizationId: orgId }, data: { history: r.history as unknown as Prisma.InputJsonValue, title: r.title, error: null, checkedAt: new Date() } });
      }).catch((e: Error) => { stopped = e.message.split('\n')[0].slice(0, 300); });
      const news = competitorNews(list as Watch[], day);
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: COMPETITOR_KIND, status: stopped || !read ? 'FAILED' : 'DONE', error: stopped ?? (read ? null : 'no page could be read'), input: { day, by, links: list.length, read, news } } });
      this.log.log(`${orgId.slice(-6)}: ${read} of ${list.length} pages read${stopped ? `; stopped: ${stopped}` : ''}; ${news.length} change(s)`);
      if (news.length) await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Competitor prices (Flipkart)\n${news.slice(0, 15).map((n) => `- ${n}`).join('\n')}\nFull list: Reports → Competitor prices. No price of ours was changed.` } }).catch(() => undefined);
    } finally { this.running.delete(orgId); }
  }

  /** One page after the other in a browser that has no seller login. A wall ends the whole run. */
  private async pages(orgId: string, urls: string[], each: (n: number, got: ReturnType<typeof pageFacts> | string) => Promise<void>) {
    const opened = await this.bot.openPage('public', undefined, 'COMPETITOR_PRICES');
    try {
      for (let n = 0; n < urls.length; n++) {
        const page = opened.holder.page;
        if (n) await page.waitForTimeout(GAP_MS);
        let status = 0;
        try {
          status = (await page.goto(urls[n], { waitUntil: 'domcontentloaded', timeout: 45_000 }))?.status() ?? 0;
          await page.locator('script[type="application/ld+json"]').first().waitFor({ state: 'attached', timeout: 10_000 }).catch(() => undefined);
          await page.waitForTimeout(2000);
        } catch (e) { await each(n, `page did not open (${(e as Error).message.split('\n')[0].slice(0, 120)})`); continue; }
        const text = await page.locator('body').innerText({ timeout: 10_000 }).catch(() => '');
        if (isWall(status, text)) throw new Error(`Flipkart did not let the bot read the page (${status || 'check for a person'})`);
        if (new URL(page.url()).hostname !== 'www.flipkart.com' || !/\/p\/itm/i.test(page.url())) { await each(n, 'the link does not open a product page any more'); continue; }
        const raw = await page.evaluate(() => ({ ld: Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map((s) => s.textContent ?? ''), h1: document.querySelector('h1')?.textContent ?? '' }));
        const got = pageFacts(raw.ld, text, raw.h1);
        if (got.price === null) this.log.warn(`no price in the page data (${raw.ld.length} blocks): ${raw.ld.join(' ').slice(0, 300)} | ${text.replace(/\s+/g, ' ').slice(0, 500)}`);
        await each(n, got);
      }
    } finally { await opened.close(); }
  }
}

@Controller('competitor-prices')
@CustomerOnly()
export class CompetitorPricesController {
  constructor(private readonly s: CompetitorPricesService) {}
  @Get() view(@CurrentUser() u: AuthUser) { return this.s.view(u); }
  @Post() @HttpCode(200) add(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.s.add(u, b); }
  @Delete(':id') remove(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.s.remove(u, id); }
}

@Controller('ops/clients/:orgId/competitor-prices')
@StaffOnly()
export class OpsCompetitorPricesController {
  constructor(private readonly s: CompetitorPricesService) {}
  @Get() view(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.view(u, o); }
  @Post() @HttpCode(200) add(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Body() b: unknown) { return this.s.add(u, b, o); }
  @Post('run') @HttpCode(200) run(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.runNow(u, o); }
  @Delete(':id') remove(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Param('id') id: string) { return this.s.remove(u, id, o); }
}
