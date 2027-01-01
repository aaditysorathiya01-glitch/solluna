import { BadRequestException, Controller, Get, HttpCode, Injectable, Logger, OnModuleInit, Param, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import Anthropic from '@anthropic-ai/sdk';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { PrismaService } from '../common/prisma.service';
import { AccessService } from '../common/access.service';
import { AuditService } from '../common/audit.service';
import { EntitlementsService } from '../features/entitlements.service';
import { AGENT_MODEL, ManagerAgentService, PRICE } from '../chat/manager-agent.service';
import { PortalBotService } from './portal-bot.service';
import { FlipkartPageViewService } from './flipkart-page-view.service';
import { pace } from '../common/pace';
import { checkDue, quietHour } from './daily-check';

/**
 * Ads check (Growth+, ADS_MANAGEMENT; daily run 25 Dec 2026). Every day at 8 PM IST the bot opens the client's Flipkart
 * Seller Hub → Ads → Campaign Manager READ ONLY (only "Last 30 days" is pressed; a missed day is made up) and Haiku reads the visible
 * text into one row per campaign with the numbers exactly as shown (status, budget, spend, sales, ROI / ROAS, views, clicks,
 * orders, period). Flags come only from those numbers: spend with no sales or orders, a campaign that stopped or paused,
 * a budget used up. New flags go to the owner's private chat. Budget, bid and pause changes are ad changes: they need the
 * client's approval (ads-management skill) and are never done here. ADS_CHECK=off stops the daily run.
 */
export const ADS_KIND = 'FLIPKART_ADS_HEALTH';
const istNow = (d = new Date()) => new Date(d.getTime() + 330 * 60_000);
const istDay = (d = new Date()) => istNow(d).toISOString().slice(0, 10);

export interface AdsCampaign { name: string; status: string; budget: string; spend: string; sales: string; roi: string; views: string; clicks: string; orders: string }
export interface AdsFlag { campaign: string; flag: string; detail: string }
export interface AdsSnapshot { day: string; period: string; campaigns: AdsCampaign[]; flags: AdsFlag[]; newFlags?: AdsFlag[]; notes: string; wallet?: string; spend?: string; revenue?: string }
const fkey = (f: AdsFlag) => `${f.campaign.toLowerCase()}|${f.flag.toLowerCase()}`;
const num = (v: string) => { const m = /-?[\d,]+(\.\d+)?/.exec((v ?? '').replace(/₹/g, '')); return m ? Number(m[0].replace(/,/g, '')) : null; };

/** What stands above the campaign table, as Flipkart shows it. count = null: the table is not there (not loaded, signed out). */
export function adsTop(text: string) {
  const one = (r: RegExp) => r.exec(text)?.[1]?.trim() ?? '';
  const count = /Showing ([\d,]+) Campaigns?\b/i.exec(text);
  return {
    count: count ? Number(count[1].replace(/,/g, '')) : null, period: one(/Showing data from (.+? to .+?\d{4})/i), wallet: one(/wallet balance:?\s*(₹[\d,.]+)/i),
    spend: one(/\bAd Spends\s*(₹[\d,.]+(?: ?(?:K|L|Cr))?)/i), revenue: one(/\bRevenue\s*(₹[\d,.]+(?: ?(?:K|L|Cr))?)/i),
  };
}

/** Flags from the numbers only (no business threshold of ours: an ROI cut-off is the owner's call). */
export function adsFlags(cs: AdsCampaign[]): AdsFlag[] {
  const out: AdsFlag[] = [];
  for (const c of cs) {
    const spend = num(c.spend), sales = num(c.sales), orders = num(c.orders);
    if (spend !== null && spend > 0 && (sales === 0 || orders === 0)) out.push({ campaign: c.name, flag: 'Spend with no sales', detail: `spent ${c.spend}${c.clicks ? `, ${c.clicks} clicks` : ''}, ${sales === 0 ? `sales ${c.sales}` : `orders ${c.orders}`}` });
    if (/pause|stop|inactive|ended|exhaust|out of budget|budget (?:used|over)/i.test(c.status)) out.push({ campaign: c.name, flag: 'Not running', detail: c.status });
  }
  return out;
}

@Injectable()
export class AdsHealthService implements OnModuleInit {
  private readonly log = new Logger('AdsCheck');
  private busy = false;
  private readonly running = new Set<string>();
  constructor(
    private readonly db: PrismaService, private readonly access: AccessService, private readonly audit: AuditService, private readonly ent: EntitlementsService,
    private readonly bot: PortalBotService, private readonly pages: FlipkartPageViewService, private readonly agent: ManagerAgentService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('ads_check', async (orgId, input) => {
      if (String((input as { refresh?: unknown } | undefined)?.refresh) === 'true' && (await this.included(orgId))) {
        if (this.running.has(orgId)) return 'An ads check is already running for this client; ask again in a few minutes.';
        void this.run(orgId, 'owner chat').catch((e) => this.log.warn(`ads check ${orgId}: ${(e as Error).message}`));
        return `Started a fresh read of Flipkart Campaign Manager (2-3 minutes). Until it finishes, the last result:\n${await this.text(orgId)}`;
      }
      return this.text(orgId);
    });
    if (process.env.ADS_CHECK === 'off') return;
    pace.every(5 * 60_000, () => this.tick().catch((e) => this.log.warn(`ads check tick: ${(e as Error).message}`)));
  }

  private async orgFor(user: AuthUser, orgId?: string) {
    const id = user.type === 'CUSTOMER' ? user.organizationId! : orgId;
    if (!id) throw new BadRequestException('organizationId is required');
    await this.access.assertOrg(user, id);
    return id;
  }
  private async included(orgId: string) { return this.ent.check(await this.ent.context(orgId), 'ADS_MANAGEMENT').allowed; }
  private async latest(orgId: string) {
    const row = await this.db.portalRun.findFirst({ where: { organizationId: orgId, kind: ADS_KIND, status: 'DONE' }, orderBy: { createdAt: 'desc' } });
    return row ? { at: row.createdAt, snap: row.input as unknown as AdsSnapshot } : null;
  }

  async view(user: AuthUser, orgIdParam?: string) {
    const orgId = await this.orgFor(user, orgIdParam);
    const included = await this.included(orgId);
    if (!included) return { included, running: false, latest: null, failed: null };
    const rows = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: ADS_KIND }, orderBy: { createdAt: 'desc' }, take: 5, select: { status: true, input: true, error: true, createdAt: true } });
    const done = rows.find((r) => r.status === 'DONE');
    return {
      included, running: this.running.has(orgId),
      latest: done ? { checkedAt: done.createdAt, ...(done.input as unknown as AdsSnapshot) } : null,
      failed: rows[0]?.status === 'FAILED' ? { at: rows[0].createdAt, error: rows[0].error } : null,
    };
  }

  /** Staff: read now, in the background (heavy job, never inside the HTTP request). */
  async runNow(user: AuthUser, orgId: string) {
    await this.orgFor(user, orgId);
    if (!(await this.included(orgId))) throw new BadRequestException('Ads management is not in this client\'s plan');
    if (!this.bot.configured) throw new BadRequestException('The portal bot is not set up on this server.');
    if (this.running.has(orgId)) return { started: false, message: 'An ads check is already running for this client.' };
    void this.run(orgId, `staff ${user.id}`).catch((e) => this.log.warn(`ads check ${orgId}: ${(e as Error).message}`));
    return { started: true, message: 'Started. The result shows here in about 2-3 minutes.' };
  }

  async text(orgId: string): Promise<string> {
    if (!(await this.included(orgId))) return 'Ads management is not in this client\'s plan (Growth and Premium).';
    const l = await this.latest(orgId);
    if (!l) return 'No ads check yet. It reads Flipkart Campaign Manager every day at 8 PM IST; a missed day is made up within the next hours.';
    const s = l.snap;
    const camps = s.campaigns.length ? s.campaigns.slice(0, 25).map((c) => `- ${c.name}: ${[c.status, c.budget && `budget ${c.budget}`, c.spend && `spend ${c.spend}`, c.sales && `sales ${c.sales}`, c.roi && `ROI ${c.roi}`, c.orders && `orders ${c.orders}`].filter(Boolean).join(', ')}`).join('\n') : 'No campaign was shown.';
    const flags = s.flags.length ? `\nNeeds a look:\n${s.flags.map((f) => `- ${f.campaign}: ${f.flag} (${f.detail})`).join('\n')}` : '\nNo campaign flagged.';
    return `Flipkart ads, read ${istNow(l.at).toISOString().slice(0, 16).replace('T', ' ')} IST from Campaign Manager (read only)${s.period ? `, period ${s.period}` : ''}.${s.wallet ? ` Ads wallet balance ${s.wallet}.` : ''}\n${camps}${flags}${s.notes ? `\nNote: ${s.notes}` : ''}\nBudget, bid or pause changes need the client's approval.`;
  }

  private async tick(now = new Date()) {
    if (this.busy || !this.bot.configured || !quietHour(now)) return;
    const orgs = await this.db.organization.findMany({ where: { subscriptions: { some: { status: { in: ['ACTIVE', 'GRACE_PERIOD'] } } }, marketplaceAccounts: { some: { marketplace: 'FLIPKART' } } }, select: { id: true } });
    this.busy = true;
    try {
      for (const o of orgs) {
        if (!(await this.included(o.id))) continue;
        if (!checkDue(now, await this.db.portalRun.findMany({ where: { organizationId: o.id, kind: ADS_KIND }, orderBy: { createdAt: 'desc' }, take: 6, select: { status: true, createdAt: true } }))) continue;
        await this.run(o.id, 'daily').catch((e) => this.log.warn(`ads check ${o.id}: ${(e as Error).message}`));
      }
    } finally { this.busy = false; }
  }

  async run(orgId: string, by: string): Promise<AdsSnapshot | string> {
    if (this.running.has(orgId)) return 'An ads check is already running for this client.';
    this.running.add(orgId);
    const day = istDay();
    try {
      const page = await this.campaignPage(orgId), top = adsTop(page);
      if (top.count === null) throw new Error('Campaign Manager did not show its campaigns');
      const read = top.count ? await this.extract(orgId, page) : { campaigns: [], notes: '' };
      if (top.count && !read.campaigns.length) throw new Error(`Flipkart shows ${top.count} campaigns but none could be read`);
      if (top.count > read.campaigns.length) read.notes = `Flipkart shows ${top.count} campaigns; ${read.campaigns.length} are listed here.`;
      const flags = adsFlags(read.campaigns);
      const prev = await this.latest(orgId);
      const before = new Set((prev?.snap.flags ?? []).map(fkey));
      this.log.log(`ads check: ${top.count} campaigns, ${top.period}, ${flags.length} flagged`);
      const snap: AdsSnapshot = { day, ...read, period: top.period, wallet: top.wallet, spend: top.spend, revenue: top.revenue, flags, newFlags: prev ? flags.filter((f) => !before.has(fkey(f))) : flags };
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: ADS_KIND, status: 'DONE', input: { ...snap, by } as unknown as Prisma.InputJsonValue } });
      await this.audit.log({ action: 'ads_check.read', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { by, campaigns: snap.campaigns.length, flags: flags.length } }).catch(() => undefined);
      if (snap.newFlags?.length) {
        await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Ads check (Flipkart): ${snap.newFlags.length} campaign(s) need a look.\n${snap.newFlags.slice(0, 15).map((f) => `- ${f.campaign}: ${f.flag} (${f.detail})`).join('\n')}\nBudget, bid or pause changes need the client's approval.` } }).catch(() => undefined);
      }
      return snap;
    } catch (e) {
      const error = (e as Error).message.split('\n')[0].slice(0, 400);
      this.log.warn(`ads check ${orgId}: ${error}`);
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: ADS_KIND, status: 'FAILED', error, input: { day, by } } }).catch(() => undefined);
      return `Ads check failed: ${error}`;
    } finally { this.running.delete(orgId); }
  }

  /** Campaign Manager for the last 30 days: the page opens on 7 days, where a campaign that stopped last week is not seen. */
  private campaignPage(orgId: string): Promise<string> {
    return this.pages.use(orgId, 'ads_campaigns', async (page, url) => {
      const text = async () => (await page.locator('body').innerText({ timeout: 15_000 }).catch(() => '')).replace(/[ \t]+/g, ' ').replace(/\n\s*\n/g, '\n').trim();
      const ready = async () => { let t = ''; for (let i = 0; i < 30; i++) { t = await text(); if (adsTop(t).count !== null) return t; await page.waitForTimeout(1000); } return t; };
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await ready();
      await this.bot.dismissPopups(page);
      const before = adsTop(await text()).period;
      await page.getByText('Last 30 days', { exact: true }).first().click({ timeout: 5000 }).catch(() => undefined);
      for (let i = 0; i < 10 && adsTop(await text()).period === before; i++) await page.waitForTimeout(1000);
      await page.waitForTimeout(4000); // the rows come after the dates
      return (await ready()).slice(0, 25_000);
    });
  }

  private async extract(orgId: string, text: string): Promise<Pick<AdsSnapshot, 'campaigns' | 'notes'>> {
    const system = [
      'You read the visible text of the Flipkart Seller Hub Ads → Campaign Manager page of one seller.',
      'Return ONLY JSON: {"period": string, "campaigns": [{"name": string, "status": string, "budget": string, "spend": string, "sales": string, "roi": string, "views": string, "clicks": string, "orders": string}], "notes": string}.',
      'period = the date range the page shows, else "". One entry per campaign row. Copy every value exactly as the page shows it (with ₹ and units); "" when the page does not show that column. Never compute or invent a number.',
      'notes = one short line on what could not be seen (e.g. only some campaigns visible, page asked to log in); "" if nothing. At most 60 campaigns.',
    ].join('\n');
    const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 10000, system, messages: [{ role: 'user', content: text }] });
    const out = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('').trim();
    const cost = res.usage.input_tokens * PRICE.input + res.usage.output_tokens * PRICE.output;
    await this.db.agentRun.create({ data: { organizationId: orgId, status: 'DONE', model: AGENT_MODEL, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens, costMicroUsd: Math.round(cost), note: 'ads check', finishedAt: new Date(), trace: { kind: 'ads_check', answer: out.slice(0, 1500) } } }).catch(() => undefined);
    let j: { period?: unknown; campaigns?: Partial<Record<keyof AdsCampaign, unknown>>[]; notes?: unknown } = {};
    try { j = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)); } catch { throw new Error(`could not read the page's answer (${out.length} chars)`); }
    const s = (v: unknown, max = 60) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const campaigns = (Array.isArray(j.campaigns) ? j.campaigns : []).slice(0, 60).map((c) => ({ name: s(c.name, 120), status: s(c.status), budget: s(c.budget), spend: s(c.spend), sales: s(c.sales), roi: s(c.roi), views: s(c.views), clicks: s(c.clicks), orders: s(c.orders) })).filter((c) => c.name);
    return { campaigns, notes: s(j.notes, 300) };
  }
}

@Controller('ads-check')
@CustomerOnly()
export class AdsCheckController {
  constructor(private readonly s: AdsHealthService) {}
  @Get() view(@CurrentUser() u: AuthUser) { return this.s.view(u); }
}

@Controller('ops/clients/:orgId/ads-check')
@StaffOnly()
export class OpsAdsCheckController {
  constructor(private readonly s: AdsHealthService) {}
  @Get() view(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.view(u, o); }
  @Post('run') @HttpCode(200) run(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.runNow(u, o); }
}
