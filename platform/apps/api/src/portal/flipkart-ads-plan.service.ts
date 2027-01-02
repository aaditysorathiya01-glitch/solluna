import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import Anthropic from '@anthropic-ai/sdk';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { EntitlementsService } from '../features/entitlements.service';
import { AGENT_MODEL, ManagerAgentService, PRICE } from '../chat/manager-agent.service';
import { StockService } from '../stock/stock.service';
import { daysLeft } from '../stock/stock-days';
import { OrdersPlService } from '../reports/orders-pl.service';
import { PortalBotService } from './portal-bot.service';
import { FlipkartKeywordsService, type Debranded } from './flipkart-keywords.service';

/**
 * Flipkart ad campaign PLAN (owner, 25 Dec 2026). The client gives the total budget and chooses how many days or months the ads
 * run (the manager asks and suggests 7 days; the client's choice stands). The bot decides the rest: which products (best
 * sellers with stock that earn money before ads), the budget per product, and per product the include keywords (relevant) and exclude / negative keywords
 * (not about this product, or another brand's), using the owner's keyword research (Search Trends, 1K+ weekly searches,
 * brand rule). Nothing is created on Flipkart: launching a campaign is not built until the owner shows the Campaign
 * Manager create steps (never guessed). Saved as a PortalRun of kind FLIPKART_ADS_PLAN.
 * Defaults below are the bot's own choices, flagged to the owner for review.
 */
export const PLAN_KIND = 'FLIPKART_ADS_PLAN';
const MAX_DAYS = 365, MAX_PRODUCTS = 3;
const MIN_STOCK_DAYS = 15;        // stock a product must have: the campaign's days, at most this many
const MIN_DAILY = Number(process.env.ADS_MIN_DAILY_INR ?? 300); // Flipkart's daily minimum per the owner (25 Dec 2026)
/** Flipkart's "Total Budget Limit" needs ₹1,000 or more per campaign (create form, 1 Jan 2027). Only a total limit keeps the spend inside the client's budget. */
const MIN_TOTAL = Number(process.env.ADS_MIN_TOTAL_INR ?? 1000);
const GST = 1.18;                 // Flipkart: "The campaign budget is exclusive of tax" (create form, 25 Dec 2026)
const MAX_INCLUDE = 25, MAX_NEGATIVE = 25;

export interface PlanProduct { item: string; monthly: number; stockDays: number | null; budget: number; daily: number; topic: string; include: string[]; negative: string[]; breakEvenRoi: number | null; roiEstimated: boolean }
export interface AdsPlan { budget: number; days: number; daily: number; products: PlanProduct[]; notes: string[]; from: 'CLIENT' | 'OWNER'; by: string | null; approvalId: string | null }

/** What goes into Flipkart's budget box: the client's total holds the 18% GST too, so nothing is ever spent above it. */
export const beforeTax = (total: number) => Math.floor(total / GST + 1e-6);

/** Smallest client budget (GST inside) for these days: ₹300 a day, and ₹1,000 for one campaign. */
export const leastBudget = (days: number, minDaily = MIN_DAILY, minTotal = MIN_TOTAL) => Math.ceil(Math.max(minDaily * days, minTotal) * GST - 1e-6);

/** Daily budget (before GST) for the days the client chose; null when it is under one of Flipkart's minimums. */
export function planDays(budget: number, days: number, minDaily = MIN_DAILY, minTotal = MIN_TOTAL): { days: number; daily: number } | null {
  const box = beforeTax(budget), daily = Math.floor(box / days);
  return daily < minDaily || box < minTotal ? null : { days, daily };
}

/** Budget per product by share of units sold (one campaign each: at least the daily and the total minimum, or it is dropped). */
export function splitBudget<T extends { monthly: number }>(items: T[], budget: number, days: number, minDaily = MIN_DAILY, minTotal = MIN_TOTAL): (T & { budget: number; daily: number })[] {
  let pick = [...items];
  while (pick.length) {
    const total = pick.reduce((a, x) => a + x.monthly, 0);
    const rows = pick.map((x) => { const b = Math.floor((budget * x.monthly) / total); return { ...x, budget: b, daily: Math.floor(b / days) }; });
    if (rows.every((r) => r.daily >= minDaily && r.budget >= minTotal) || pick.length === 1) return rows;
    pick = pick.slice(0, -1); // drop the smallest seller and split again
  }
  return [];
}

@Injectable()
export class FlipkartAdsPlanService implements OnModuleInit {
  private readonly log = new Logger('AdsPlan');
  private readonly running = new Set<string>();
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly ent: EntitlementsService, private readonly agent: ManagerAgentService,
    private readonly stock: StockService, private readonly bot: PortalBotService, private readonly kw: FlipkartKeywordsService, private readonly pl: OrdersPlService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('plan_flipkart_ads', async (orgId, input) => {
      const i = input as { budget_inr?: unknown; days?: unknown; item?: unknown; from?: unknown };
      return this.start(orgId, Math.round(Number(i.budget_inr)), Math.round(Number(i.days)), typeof i.item === 'string' ? i.item : '', i.from === 'CLIENT' ? 'CLIENT' : 'OWNER').catch((e: Error) => `Not started: ${e.message}`);
    });
  }

  /** Checks, then plans in the background (keyword research takes minutes); the plan is posted in the owner's private chat. */
  async start(orgId: string, budget: number, days: number, item: string, from: 'CLIENT' | 'OWNER'): Promise<string> {
    if (!this.ent.check(await this.ent.context(orgId), 'ADS_MANAGEMENT').allowed) throw new BadRequestException('Ads management is not in this client\'s plan (Growth and Premium)');
    if (!Number.isFinite(budget) || budget <= 0) throw new BadRequestException('Give the total ad budget in rupees');
    if (!Number.isFinite(days) || days < 1) throw new BadRequestException('ask how many days or months the ads should run (suggest 7 days)');
    if (days > MAX_DAYS) throw new BadRequestException(`${days} days is too long; at most ${MAX_DAYS} days`);
    const d = planDays(budget, days);
    if (!d) {
      const most = beforeTax(budget) < MIN_TOTAL ? 0 : Math.floor(beforeTax(budget) / MIN_DAILY);
      throw new BadRequestException(`Flipkart needs at least ₹${MIN_DAILY} a day and ₹${MIN_TOTAL} per campaign, plus 18% GST: ${days} day${days > 1 ? 's' : ''} need ₹${leastBudget(days)} in all${most >= 1 ? `, or ₹${budget} runs for at most ${most} day${most > 1 ? 's' : ''}` : ''}. Ask the client which one they want`);
    }
    if (!this.bot.configured) throw new BadRequestException('The portal bot is not set up on this server');
    if (this.running.has(orgId)) return 'An ad plan for this client is already being made.';
    this.running.add(orgId); // before the approval is saved: two messages at once never make two
    const approvalId = from === 'CLIENT' ? await this.approve(orgId, budget, days, item).catch((e) => { this.running.delete(orgId); throw e; }) : null;
    void this.plan(orgId, budget, days, item, from, approvalId).catch((e) => this.log.warn(`ads plan ${orgId}: ${(e as Error).message}`)).finally(() => this.running.delete(orgId));
    return `Started the Flipkart ad plan for ₹${budget}: ${d.days} days at about ₹${d.daily} a day before 18% GST (GST is inside the ₹${budget}). Products, budget per product and keywords (include + negative) come in the owner's chat in about 5-15 minutes. Nothing is created on Flipkart yet.`;
  }

  /**
   * The client's budget is the client's confirmation (owner, 25 Dec 2026: "Ad budget hi client ka confirmation hoga").
   * Kept as an APPROVED AD_BUDGET approval with the client's own latest messages: at most this total, for the days they
   * chose, for this product if named. The launch step (not built) uses it once and may never spend above it.
   */
  private async approve(orgId: string, budget: number, days: number, item: string): Promise<string> {
    const recent = await this.db.message.findMany({ where: { conversation: { organizationId: orgId }, senderType: 'CUSTOMER', isInternalNote: false }, orderBy: { createdAt: 'desc' }, take: 5, select: { id: true, senderId: true, body: true, createdAt: true } });
    const said = recent[0]; // the budget and the days may come in different messages, so the last few are kept
    if (!said) throw new BadRequestException('no message from the client with this budget');
    const now = new Date();
    const a = await this.db.approval.create({ data: {
      organizationId: orgId, actionType: 'AD_BUDGET', status: 'APPROVED', requestedById: 'manager-chat', decidedById: said.senderId, decidedAt: now,
      parameters: { marketplace: 'FLIPKART', budgetInr: budget, days, item: item || null, messageId: said.id, messages: recent.reverse().map((m) => ({ at: m.createdAt.toISOString(), text: m.body.slice(0, 300) })) },
    } });
    await this.audit.log({ action: 'approval.ad_budget_from_chat', entity: 'Approval', entityId: a.id, organizationId: orgId, after: { budgetInr: budget, days, item: item || null, messageId: said.id } });
    return a.id;
  }

  private async plan(orgId: string, budget: number, days: number, asked: string, from: 'CLIENT' | 'OWNER', approvalId: string | null) {
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: PLAN_KIND, status: 'RUNNING', input: { budget, days, item: asked, from, approvalId } } });
    try {
      const d = planDays(budget, days)!;
      const needStock = Math.min(days, MIN_STOCK_DAYS);
      const roi = await this.pl.adsBreakEven(orgId).catch(() => new Map<string, { roi: number | null; loss: boolean; estimated: boolean }>());
      const roiOf = (item: string) => roi.get(item.toUpperCase().replace(/\s+/g, ' ').trim());
      const notes: string[] = [];
      const pace = await this.stock.monthlyPace(orgId);
      const stock = new Map((await this.db.stockItem.findMany({ where: { organizationId: orgId }, select: { item: true, balance: true, openingSetAt: true } })).map((s) => [s.item.toLowerCase(), s]));
      let cands = [...pace.entries()].filter(([, m]) => m > 0).map(([item, monthly]) => {
        const st = stock.get(item.toLowerCase());
        return { item, monthly, stockDays: st?.openingSetAt ? daysLeft(st.balance, monthly) : null };
      });
      if (asked) {
        const hit = cands.filter((c) => c.item.toLowerCase() === asked.toLowerCase());
        cands = hit.length ? hit : [{ item: asked, monthly: 1, stockDays: null }];
        if (!hit.length) notes.push(`"${asked}" has no sales in the last P&L months; planned on its own.`);
      } else {
        const losing = cands.filter((c) => roiOf(c.item)?.loss).map((c) => c.item);
        if (losing.length) notes.push(`Left out (no profit even before ads in the last P&L): ${losing.slice(0, 8).join(', ')}.`);
        cands = cands.filter((c) => !losing.includes(c.item));
        const low = cands.filter((c) => c.stockDays !== null && c.stockDays < needStock).map((c) => c.item);
        if (low.length) notes.push(`Left out (stock for less than ${needStock} days): ${low.slice(0, 8).join(', ')}.`);
        cands = cands.filter((c) => c.stockDays === null || c.stockDays >= needStock).sort((a, b) => b.monthly - a.monthly).slice(0, MAX_PRODUCTS);
        if (cands.some((c) => c.stockDays === null)) notes.push('Some products have no opening stock in the Stock tab, so their stock could not be checked.');
      }
      if (!cands.length) throw new Error('no product to advertise: no sales in the saved P&L months (or no stock). Name the product, e.g. "500ML".');
      for (const c of cands) {
        if (c.stockDays !== null && c.stockDays < days) notes.push(`${c.item}: stock lasts about ${Math.round(c.stockDays)} days at the normal sale, the ads run ${days}; ads make it run out sooner.`);
        if (asked && roiOf(c.item)?.loss) notes.push(`${c.item} made no profit even before ads in the last P&L: every ad rupee is a loss until its price or cost changes.`);
      }
      const split = splitBudget(cands, beforeTax(budget), d.days);
      const products: PlanProduct[] = [];
      for (const c of split) {
        const topic = await this.topic(orgId, c.item);
        const detail: { keep?: Debranded[]; dropped?: string[] } = {};
        await this.kw.run(orgId, topic, false, detail);
        const kws = await this.keywords(orgId, c.item, topic, detail.keep ?? [], detail.dropped ?? []);
        products.push({ item: c.item, monthly: Math.round(c.monthly), stockDays: c.stockDays === null ? null : Math.round(c.stockDays), budget: c.budget, daily: c.daily, topic, ...kws, breakEvenRoi: roiOf(c.item)?.roi ?? null, roiEstimated: roiOf(c.item)?.estimated ?? false });
      }
      const plan: AdsPlan = { budget, days: d.days, daily: d.daily, products, notes, from, by: null, approvalId };
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'PLANNED', input: plan as unknown as Prisma.InputJsonValue } });
      await this.audit.log({ action: 'ads_plan.made', entity: 'PortalRun', entityId: run.id, organizationId: orgId, after: { budget, days: d.days, products: products.map((p) => p.item) } }).catch(() => undefined);
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: this.text(plan) } });
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 400);
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: msg } }).catch(() => undefined);
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Flipkart ad plan for ₹${budget} not made: ${msg}` } }).catch(() => undefined);
    }
  }

  text(p: AdsPlan): string {
    const lines = p.products.map((x) => [
      `• ${x.item}: ₹${x.budget} (₹${x.daily}/day)${x.stockDays !== null ? `, stock for about ${x.stockDays} days` : ''}, sells ~${x.monthly}/month. ${x.breakEvenRoi ? `Break-even ROI ${x.breakEvenRoi}${x.roiEstimated ? ' (estimated cost)' : ''}: below this the ads lose money.` : 'Break-even ROI not known (no P&L or purchase cost).'} Topic "${x.topic}".`,
      `  Include (${x.include.length}): ${x.include.join(', ') || '—'}`,
      `  Negative (${x.negative.length}): ${x.negative.join(', ') || '—'}`,
    ].join('\n'));
    return [`Flipkart ad plan (${p.from === 'CLIENT' ? 'client' : 'owner'} budget ₹${p.budget}): ${p.days} days. In Flipkart's budget box: ₹${beforeTax(p.budget)} (₹${p.daily}/day) before 18% GST, as Flipkart's Total Budget Limit (one campaign per product), so the total with GST stays within ₹${p.budget}.`, ...lines, ...p.notes.map((n) => `Note: ${n}`),
      p.approvalId ? `The client's budget message is the approval: at most ₹${p.budget} in all, for ${p.days} days.` : 'Budget given by the owner; no client approval is recorded for it.',
      'Nothing is created on Flipkart yet: the campaign launch step is not built.'].join('\n');
  }

  private async ask<T>(orgId: string, note: string, system: string, user: string, max = 3000): Promise<T> {
    const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: max, system, messages: [{ role: 'user', content: user }] });
    const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('').trim();
    await this.db.agentRun.create({ data: { organizationId: orgId, status: 'DONE', model: AGENT_MODEL, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens, costMicroUsd: Math.round(res.usage.input_tokens * PRICE.input + res.usage.output_tokens * PRICE.output), note, finishedAt: new Date(), trace: { kind: note.replace(/\s+/g, '_'), answer: text.slice(0, 1500) } } }).catch(() => undefined);
    const a = text.search(/[[{]/), b = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
    try { return JSON.parse(text.slice(a, b + 1)) as T; } catch { throw new Error(`could not read the answer (${text.length} chars)`); }
  }

  /** A shopper's search phrase for the item, from its SKUs and titles we know. */
  private async topic(orgId: string, item: string): Promise<string> {
    const skus = (await this.db.skuItem.findMany({ where: { organizationId: orgId, item: { equals: item, mode: 'insensitive' } }, select: { sku: true }, take: 10 })).map((s) => s.sku);
    const titles = (await this.db.product.findMany({ where: { organizationId: orgId, OR: [{ sku: { in: skus } }, { name: { contains: item, mode: 'insensitive' } }] }, select: { name: true }, take: 5 }).catch(() => [])).map((p) => p.name);
    const r = await this.ask<{ topic: string }>(orgId, 'ads plan topic', 'Return ONLY JSON {"topic": "<2-4 word generic search phrase an Indian Flipkart shopper types for this product, no brand>"}.', JSON.stringify({ item, skus, titles }), 200);
    const t = String(r.topic ?? '').trim().toLowerCase().slice(0, 60);
    if (!t) throw new Error(`no search topic for ${item}`);
    return t;
  }

  /** Include = keywords from the research that fit the product; negative = research keywords about other products, and other brands' keywords. */
  private async keywords(orgId: string, item: string, topic: string, keep: Debranded[], dropped: string[]): Promise<{ include: string[]; negative: string[] }> {
    if (!keep.length) return { include: [], negative: [] };
    const brandQueries = [...new Set([...keep.flatMap((k) => k.inspiredBy.map((x) => x.query)), ...dropped])].slice(0, 60);
    const r = await this.ask<{ include: string[]; negative: string[] }>(orgId, 'ads plan keywords', [
      'You plan Flipkart ad keywords for ONE product. KEYWORDS are researched Flipkart searches (weekly searches 1,000+, sorted high to low, other brands already removed).',
      `include: up to ${MAX_INCLUDE} keywords from KEYWORDS that a buyer of exactly this product would type (same product type, size or feature it really has). Highest searches first. Only words from KEYWORDS, exactly as written.`,
      `negative: up to ${MAX_NEGATIVE} keywords from KEYWORDS that are about a different product, size, gender or use (they would waste clicks). Only from KEYWORDS, exactly as written.`,
      'Return ONLY JSON {"include": [string], "negative": [string]}.',
    ].join('\n'), `PRODUCT: ${item} (search topic "${topic}")\nKEYWORDS:\n${keep.map((k) => k.query).join('\n')}`);
    const allowed = new Set(keep.map((k) => k.query.toLowerCase()));
    const clean = (a: unknown, n: number) => [...new Set((Array.isArray(a) ? a : []).map((x) => String(x).trim()).filter((x) => allowed.has(x.toLowerCase())))].slice(0, n);
    const include = clean(r.include, MAX_INCLUDE);
    // Owner's brand rule, for ads too: other brands' searches are never targeted, so they are excluded.
    const negative = [...new Set([...clean(r.negative, MAX_NEGATIVE).filter((x) => !include.includes(x)), ...brandQueries])].slice(0, MAX_NEGATIVE + 20);
    return { include, negative };
  }
}
