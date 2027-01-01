import { BadRequestException, Body, Controller, HttpCode, Injectable, Logger, NotFoundException, OnModuleInit, Param, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Page } from 'playwright-core';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { AccessService } from '../common/access.service';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { PipelineService } from '../chat/pipeline.service';
import { EntitlementsService } from '../features/entitlements.service';
import { skuKey, suggestItem } from '../reports/flipkart-orders-pl';
import { StockService } from '../stock/stock.service';
import { packsFrom, SELL_LATER_DAYS } from '../stock/stock-days';
import { PortalBotService } from './portal-bot.service';

/**
 * "500ML 0 kar do" (owner, 23 Dec 2026): the client asks the manager and the bot sets the Flipkart stock of EVERY active SKU of that
 * item to 0, multi packs ("500ML X 3 - 1") included. My Listings → Active → the SKU's Stock box → Update Stock → 0 → Apply.
 * This writes only 0, only on SKUs of the asked item, and the client's request is the approval. The quantities before are kept
 * on the run. The SOLLUNA Stock tab (units in hand) is not touched.
 *
 * Filling (owner, 25 Dec 2026): the dashboard card "in stock, but 0 on Flipkart" or a chat message ("500ML ka stock bhar do"). Never more
 * than the units in hand: a SKU gets floor(units / pack). Without a number only SKUs at 0 are filled; with a number ("500ML 40 kar do")
 * every SKU of the item is set from that number.
 */
export const KIND = 'FLIPKART_STOCK_ZERO';
const LISTINGS = 'https://seller.flipkart.com/index.html#dashboard/listings-management?listingState=ACTIVE';
const ROW = 'tr[data-testid^="listing-management-table-row-"]';
const BROWSER_MS = 10 * 60_000; // a cloud browser lives 15 minutes; the rest goes on in a new one
type From = 'CLIENT' | 'OWNER' | 'STAFF';
type Shot = { step: string; png: string };
export interface Listing { sku: string; listingId: string; profile: string }
/** units: units of the item to offer; onlyEmpty: leave SKUs above 0 as they are. */
export interface Fill { units: number; onlyEmpty: boolean }
export interface ZeroInput { item: string; from: From; by: string | null; dry: boolean; fill?: Fill; skus?: Listing[]; before?: Record<string, number>; done?: string[]; already?: string[]; failed?: Record<string, string>; rounds?: number; target?: Record<string, number>; small?: string[] }

/** The active listings that are packs of one item: "500ML - 7", "500ML X 3 - 1", never "1500ML - 1" or another item. */
export function listingsOf<T extends { sku: string }>(item: string, all: T[], itemOf: (sku: string) => string): T[] {
  return all.filter((l) => skuKey(itemOf(l.sku)) === skuKey(item));
}

@Injectable()
export class FlipkartStockZeroService implements OnModuleInit {
  private readonly log = new Logger('StockZero');
  private readonly busy = new Set<string>();
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly bot: PortalBotService, private readonly agent: ManagerAgentService,
    private readonly pipelines: PipelineService, private readonly ent: EntitlementsService, private readonly access: AccessService, private readonly stock: StockService,
  ) {}

  onModuleInit() {
    this.stock.flipkartLevels = (orgId, page) => this.levels(orgId, page);
    this.agent.ownerActions.set('flipkart_stock_zero', async (orgId, input) => {
      const i = input as { item?: string; from?: From };
      return this.start(orgId, String(i.item ?? ''), i.from === 'CLIENT' ? 'CLIENT' : 'OWNER', null).catch((e: Error) => `Not started: ${e.message}`);
    });
    this.agent.ownerActions.set('flipkart_stock_fill', async (orgId, input) => {
      const i = input as { item?: string; units?: number; from?: From };
      return this.start(orgId, String(i.item ?? ''), i.from === 'CLIENT' ? 'CLIENT' : 'OWNER', null, false, Number(i.units) || 0).catch((e: Error) => `Not started: ${e.message}`);
    });
    // After a restart: SKUs already at their number are skipped, so going on is safe.
    setTimeout(() => {
      this.db.portalRun.findMany({ where: { kind: KIND, status: 'RUNNING', createdAt: { gt: new Date(Date.now() - 6 * 3_600_000) } }, distinct: ['organizationId'], select: { organizationId: true } })
        .then((r) => r.forEach((x) => void this.work(x.organizationId))).catch((e) => this.log.warn(`resume: ${(e as Error).message}`));
    }, 30_000).unref();
  }

  async startAsStaff(user: AuthUser, orgId: string, b: { item?: string; dry?: boolean; fill?: boolean; units?: number }) {
    await this.access.assertOrg(user, orgId);
    return { result: await this.start(orgId, String(b?.item ?? ''), 'STAFF', user.id, b?.dry !== false, b?.fill ? Number(b.units) || 0 : undefined) };
  }

  // ───────── Almost out, still on sale (owner, 23 Dec 2026) ─────────
  /** Dashboard button: the client confirmed there, so it starts at once. */
  async fromDashboard(user: AuthUser, id: string) {
    const it = await this.mine(user, id);
    const result = await this.start(it.organizationId, it.item, 'CLIENT', user.id);
    if (result.startsWith('Not started')) throw new BadRequestException('This could not be started. Please tell your manager in chat.');
    return { ok: true };
  }
  // ───────── In stock, but 0 on Flipkart (owner, 25 Dec 2026) ─────────
  async fillFromDashboard(user: AuthUser, id: string) {
    const it = await this.mine(user, id);
    const result = await this.start(it.organizationId, it.item, 'CLIENT', user.id, false, 0);
    if (result.startsWith('Not started')) throw new BadRequestException('This could not be started. Please tell your manager in chat.');
    return { ok: true };
  }
  /** "Keep at 0": the card returns only when the stock in hand has grown. */
  async keepZero(user: AuthUser, id: string) {
    const it = await this.mine(user, id);
    await this.db.stockItem.update({ where: { id: it.id }, data: { keepZeroBalance: it.balance } });
    await this.audit.log({ actor: user, action: 'stock.keep_zero', entity: 'StockItem', entityId: it.id, organizationId: it.organizationId, after: { item: it.item, balance: it.balance } });
    return { ok: true };
  }
  /** "New stock is coming": the warning rests for 2 days, but comes back at once if the item runs out. */
  async later(user: AuthUser, id: string) {
    const it = await this.mine(user, id);
    const until = new Date(Date.now() + SELL_LATER_DAYS * 86_400_000);
    await this.db.stockItem.update({ where: { id: it.id }, data: { sellLaterUntil: until, sellLaterBalance: it.balance } });
    await this.audit.log({ actor: user, action: 'stock.sell_later', entity: 'StockItem', entityId: it.id, organizationId: it.organizationId, after: { item: it.item, balance: it.balance, until } });
    return { ok: true };
  }
  private async mine(user: AuthUser, id: string) {
    const it = await this.db.stockItem.findFirst({ where: { id, organizationId: user.organizationId! } });
    if (!it) throw new NotFoundException('Item not found');
    return it;
  }

  /** Flipkart's stock of every item, read in the stock check's browser (read only), then one chat message a day when it matters. */
  private async levels(orgId: string, page: Page, tell = true) {
    const asks = this.listen(page);
    await page.goto('about:blank').catch(() => undefined);
    await page.goto(LISTINGS, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const all = (await this.active(page, asks)).filter((l) => !l.profile || l.profile === 'NON_FBF');
    const counts = await this.counts(page, asks, all);
    const saved = await this.savedItems(orgId);
    const by = new Map<string, { units: number; live: number; unknown: number; listed: number; minPack: number }>();
    for (const l of all) {
      const e = this.entry(saved, l.sku), k = skuKey(e.item), r = by.get(k) ?? { units: 0, live: 0, unknown: 0, listed: 0, minPack: Infinity }, c = counts.get(l.listingId);
      r.listed++; r.minPack = Math.min(r.minPack, e.packQty);
      if (!c) r.unknown++; else { r.units += c.units; if (c.units > 0) r.live++; }
      by.set(k, r);
    }
    const at = new Date();
    for (const i of await this.db.stockItem.findMany({ where: { organizationId: orgId }, select: { id: true, item: true } })) {
      const r = by.get(skuKey(i.item)) ?? { units: 0, live: 0, unknown: 0, listed: 0, minPack: Infinity };
      if (!r.units && r.unknown) continue; // Flipkart did not show it: keep the last figure with its own time
      await this.db.stockItem.update({ where: { id: i.id }, data: { fkUnits: r.units, fkSkus: r.live, fkListed: r.listed, fkMinPack: r.listed ? r.minPack : null, fkAt: at } });
    }
    await this.report(orgId, by).catch((e: Error) => this.log.warn(`stock levels report: ${e.message}`));
    if (tell) await this.tellAlmostOut(orgId);
  }

  /** Server log only: every item with units in hand against Flipkart, and why one at 0 is not on the dashboard card. */
  private async report(orgId: string, by: Map<string, { units: number; live: number; unknown: number; listed: number }>) {
    const [items, card, low] = await Promise.all([this.db.stockItem.findMany({ where: { organizationId: orgId }, orderBy: { item: 'asc' } }), this.stock.zeroButInHand(orgId), this.stock.almostOut(orgId)]);
    const on = new Set(card.map((c) => c.id)), out = new Set(low.map((c) => c.id));
    const lines = items.map((i) => {
      const r = by.get(skuKey(i.item)), hand = i.openingSetAt ? i.balance : null;
      const why = !r?.listed ? 'no active listing' : r.unknown && !r.units ? 'Flipkart gave no quantity' : hand === null ? 'opening stock not entered' : out.has(i.id) ? 'ALMOST OUT card'
        : r.units ? (r.live + r.unknown < r.listed && hand > 0 ? `${r.listed - r.live - r.unknown} SKU at 0` : 'ok') : on.has(i.id) ? 'IN STOCK BUT 0 card' : hand <= 0 ? 'nothing in hand' : i.keepZeroBalance !== null ? 'kept at 0' : 'at 0, 2 days of stock or less, or packs too big';
      return `${i.item} | hand ${hand ?? '-'} | flipkart ${r?.units ?? '-'} in ${r?.live ?? 0}/${r?.listed ?? 0} SKU | ${why}`;
    });
    for (let n = 0; n < lines.length; n += 15) this.log.log(`[levels] ${orgId.slice(-6)} ${n + 1}-${Math.min(n + 15, lines.length)}/${lines.length}\n${lines.slice(n, n + 15).join('\n')}`);
  }

  /** Staff: read Flipkart's stock now, without a message to the client. */
  async levelsNow(user: AuthUser, orgId: string) {
    await this.access.assertOrg(user, orgId);
    const opened = await this.bot.openPage('ops-flipkart', orgId, 'STOCK_CHECK');
    try { await this.bot.flipkartLogin(opened.holder.page, orgId); await this.levels(orgId, opened.holder.page, false); } finally { await opened.close(); }
    return { almostOut: await this.stock.almostOut(orgId), zeroButInHand: await this.stock.zeroButInHand(orgId), items: await this.db.stockItem.findMany({ where: { organizationId: orgId }, orderBy: { item: 'asc' }, select: { item: true, balance: true, fkUnits: true, fkSkus: true, fkListed: true } }) };
  }

  private async tellAlmostOut(orgId: string) {
    const list = (await this.stock.almostOut(orgId)).filter((i) => !i.busy);
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    if (!list.length || (await this.db.stockSetting.findUnique({ where: { organizationId: orgId } }))?.sellAlertDay === day) return;
    await this.db.stockSetting.upsert({ where: { organizationId: orgId }, create: { organizationId: orgId, sellAlertDay: day }, update: { sellAlertDay: day } });
    const info = `Stock check: ${list.length === 1 ? 'this item is' : 'these items are'} almost finished but still on sale on Flipkart: ${list.slice(0, 10).map((i) => `${i.item} (${i.balance} left, ${i.balance <= 0 ? 'finished' : i.days < 1 ? 'less than a day' : `about ${i.days} day${i.days === 1 ? '' : 's'}`}, on sale in ${i.fkSkus} SKU${i.fkSkus === 1 ? '' : 's'})`).join('; ')}${list.length > 10 ? `; and ${list.length - 10} more on the Dashboard` : ''}. Tell the client in one short message, items as a list. An order that cannot be sent gets cancelled and hurts the account. If no new stock is coming they can reply e.g. "${list[0].item} 0 kar do", or use the button on the Dashboard. Do NOT set anything to 0 now: the client has not asked.`;
    for (const l of this.pipelines.clientTurnListeners) await l(orgId, info).catch(() => undefined);
  }
  /**
   * Set by the listing file bot. Filling goes through the file (1 Jan 2027): on a SKU at 0 Flipkart's own stock box did not open and
   * every fill from the dashboard stopped after three SKUs. So does a 0 asked for while a file is on its way, or the file would undo it.
   */
  withFile?: (orgId: string, item: string, units: number, opts: { onlyEmpty: boolean; from: From; by: string | null }) => Promise<string>;

  async savedItems(orgId: string) {
    return new Map((await this.db.skuItem.findMany({ where: { organizationId: orgId }, select: { sku: true, item: true, packQty: true } })).map((r) => [r.sku, { item: r.item, packQty: r.packQty }]));
  }
  entry(saved: Map<string, { item: string; packQty: number }>, sku: string) { return saved.get(skuKey(sku)) ?? suggestItem(sku); }

  /** Returns what the manager may say. The work goes on in the background; the result is posted when Flipkart shows it. */
  private async start(orgId: string, item: string, from: From, by: string | null, dry = false, fillUnits?: number): Promise<string> {
    if (!this.bot.configured) throw new BadRequestException('the portal bot is not set up on this server');
    if (!(await this.ent.check(await this.ent.context(orgId), 'LOW_STOCK_ALERTS')).allowed) throw new BadRequestException('stock services are part of the Growth and Premium plans');
    const acct = await this.db.marketplaceAccount.findFirst({ where: { organizationId: orgId, marketplace: 'FLIPKART' }, select: { id: true } });
    if (!acct) throw new BadRequestException('this client has no Flipkart seller account recorded');
    const known = await this.items(orgId);
    const want = known.find((k) => k === skuKey(item));
    if (!want) {
      const words = skuKey(item).split(' ').filter(Boolean);
      const near = known.filter((k) => words.some((w) => k.includes(w))).slice(0, 12);
      return `Not started: no item is called exactly "${item}". Ask which one is meant: ${(near.length ? near : known).slice(0, 25).join(', ') || 'no items are known yet'}.`;
    }
    const open = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: KIND, status: 'RUNNING' }, select: { input: true } });
    const now = open.map((r) => r.input as unknown as ZeroInput).find((r) => r.item === want);
    if (now && Boolean(now.fill) === (fillUnits !== undefined)) return `Already running for ${want}; the result will be posted when it is done.`;
    if (now) return `Not started: the bot is already ${now.fill ? 'filling' : 'setting to 0'} the Flipkart stock of ${want}. If this is a different request, ask again after its result is posted.`;
    const input: ZeroInput = { item: want, from, by, dry };
    const row = (await this.db.stockItem.findMany({ where: { organizationId: orgId } })).find((i) => skuKey(i.item) === want);
    if (fillUnits !== undefined) {
      const hand = row?.openingSetAt ? row.balance : null;
      if (hand === null) return `Not started: the units in hand of ${want} are not entered in the Stock tab yet, so the bot does not know how many can be sold. Ask for the opening stock there first.`;
      if (hand <= 0) return `Not started: the Stock tab shows ${hand} units of ${want} in hand. If new stock came, it has to be added there first (Adjust, Purchase).`;
      if (!Number.isInteger(fillUnits) || fillUnits < 0) return 'Not started: the number of units must be a whole number.';
      if (fillUnits > hand) return `Not started: only ${hand} units of ${want} are in hand in the Stock tab, fewer than ${fillUnits}. Ask: use ${hand}, or add the new stock there first (Adjust, Purchase).`;
      input.fill = { units: fillUnits || hand, onlyEmpty: !fillUnits };
    }
    // Set to 0 on purpose: the dashboard does not ask to fill it again until new stock comes.
    if (row && !dry) await this.db.stockItem.update({ where: { id: row.id }, data: { keepZeroBalance: input.fill ? null : row.balance } });
    if (this.withFile && !dry && (input.fill || (await this.db.portalRun.findFirst({ where: { organizationId: orgId, kind: 'FLIPKART_STOCK_FILE', status: 'RUNNING' }, select: { id: true } })))) {
      const said = await this.withFile(orgId, want, input.fill?.units ?? 0, { onlyEmpty: Boolean(input.fill?.onlyEmpty), from, by });
      if (!said.startsWith('Started') || !input.fill) return said;
      return `Started: the bot is updating the Flipkart stock of ${want} from ${input.fill.units} units${input.fill.onlyEmpty ? ' in hand; only SKUs at 0 are filled' : ', on every active SKU'}; a pack gets as many as those units can make. It is NOT done yet: the result is posted here when Flipkart shows it. Say only that it has started.`;
    }
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: KIND, status: 'RUNNING', input: input as unknown as Prisma.InputJsonValue } });
    await this.audit.log({ action: input.fill ? 'stock_fill.requested' : 'stock_zero.requested', entity: 'PortalRun', entityId: run.id, organizationId: orgId, after: { item: want, from, by, dry, ...(input.fill ? { units: input.fill.units, onlyEmpty: input.fill.onlyEmpty } : {}) } });
    void this.work(orgId);
    if (input.fill) return `Started: the bot is updating the Flipkart stock of ${want} from ${input.fill.units} units${input.fill.onlyEmpty ? ' in hand; only SKUs at 0 are filled' : ', on every active SKU'}; a pack gets as many as those units can make. It is NOT done yet: the result is posted here when Flipkart shows it. Say only that it has started.`;
    return `Started: the bot is setting the Flipkart stock of every active ${want} SKU to 0, multi packs included. It is NOT done yet: the result is posted here when Flipkart shows 0. Say only that it has started.`;
  }

  async items(orgId: string) {
    const [stock, map] = await Promise.all([this.db.stockItem.findMany({ where: { organizationId: orgId }, select: { item: true } }), this.db.skuItem.findMany({ where: { organizationId: orgId }, select: { item: true } })]);
    return [...new Set([...stock, ...map].map((x) => skuKey(x.item)))].filter(Boolean).sort();
  }

  private async work(orgId: string) {
    if (this.busy.has(orgId)) return;
    this.busy.add(orgId);
    try {
      for (let n = 0; n < 20; n++) {
        const run = await this.db.portalRun.findFirst({ where: { organizationId: orgId, kind: KIND, status: 'RUNNING' }, orderBy: { createdAt: 'asc' }, select: { id: true, input: true } });
        if (!run) return;
        const old = run.input as unknown as ZeroInput;
        if (old.fill && !old.dry && this.withFile) { // started before fills went through the file
          const said = await this.withFile(orgId, old.item, old.fill.units, { onlyEmpty: old.fill.onlyEmpty, from: old.from, by: old.by });
          await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'DONE', error: `moved to the listing file: ${said}`.slice(0, 300) } });
          continue;
        }
        await this.once(orgId, run.id, run.input as unknown as ZeroInput);
      }
    } catch (e) { this.log.warn(`${orgId}: ${(e as Error).message}`); } finally { this.busy.delete(orgId); }
  }

  /** One browser: read all active listings, set the item's SKUs (to 0, or filled), read Flipkart's counts again. */
  private async once(orgId: string, runId: string, input: ZeroInput) {
    const shots: Shot[] = [];
    const save = (data: Prisma.PortalRunUpdateInput = {}) => this.db.portalRun.update({ where: { id: runId }, data: { ...data, input: input as unknown as Prisma.InputJsonValue, shots: shots.slice(-8) as unknown as Prisma.InputJsonValue } });
    let opened: { holder: { page: Page }; close: () => Promise<void> } | null = null;
    try {
      input.rounds = (input.rounds ?? 0) + 1;
      if (input.rounds > 6) throw new Error('not finished after 6 browser rounds');
      opened = await this.bot.openPage('ops-flipkart', orgId, 'STOCK_UPDATE');
      const page = opened.holder.page, t0 = Date.now();
      const snap = async (step: string) => { const png = await page.screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
      const asks = this.listen(page);
      await this.bot.flipkartAt(page, orgId, LISTINGS);
      await page.locator(ROW).first().waitFor({ timeout: 60_000 });
      const all = await this.active(page, asks);
      const saved = await this.savedItems(orgId);
      const mine = listingsOf(input.item, all, (sku) => this.entry(saved, sku).item);
      if (!mine.length) { await save({ status: 'DONE' }); await this.tell(orgId, input, `No active Flipkart listing of ${input.item} was found, so nothing was changed.`); return; }
      const fbf = mine.filter((l) => l.profile && l.profile !== 'NON_FBF'), todo = mine.filter((l) => !fbf.includes(l));
      input.skus = mine; input.before ??= {}; input.done ??= []; input.already ??= []; input.failed = Object.fromEntries(fbf.map((l) => [l.sku, 'stock is in a Flipkart warehouse (FBF) and cannot be set here']));
      const fill = input.fill, target = (input.target = Object.fromEntries(todo.map((l) => [l.sku, fill ? packsFrom(fill.units, this.entry(saved, l.sku).packQty) : 0])));
      input.small = fill?.onlyEmpty ? todo.filter((l) => !target[l.sku]).map((l) => l.sku) : []; // packs bigger than the units in hand stay as they are
      await save();
      const counts = await this.counts(page, asks, todo);
      let row = 0;
      for (const l of todo) {
        if (input.done.includes(l.sku) || input.already.includes(l.sku) || input.small.includes(l.sku)) continue;
        const c = counts.get(l.listingId), to = target[l.sku];
        const fine = (u: number) => u === to || Boolean(fill?.onlyEmpty && u > 0);
        if (c && fine(c.units)) { input.before[l.sku] ??= c.units; input.already.push(l.sku); continue; }
        if (c && c.places > 1) { input.failed[l.sku] = 'stock is kept at more than one location'; continue; }
        if (Date.now() - t0 > BROWSER_MS) { await save(); return; } // still RUNNING: work() goes on in a new browser
        try {
          const go = () => this.put(page, l.sku, c?.units ?? null, to, fine, input.dry, shots.length < 3 ? snap : undefined);
          const was = await go().catch((e: Error) => { this.log.warn(`${l.sku}: ${e.message.split('\n')[0]}; once more`); return go(); });
          input.before[l.sku] ??= was;
          (fine(was) ? input.already : input.done).push(l.sku);
          row = 0;
        } catch (e) {
          input.failed[l.sku] = (e as Error).message.split('\n')[0].slice(0, 200);
          await snap(`${l.sku}: ${input.failed[l.sku]}`);
          if (++row >= 3) break; // three in a row: the page has changed, stop instead of clicking on
        }
        await save();
      }
      // Evidence: Flipkart's own counts, read again after the changes (they can lag a few seconds).
      if (!input.dry && input.done.length) {
        const changed = todo.filter((l) => input.done!.includes(l.sku));
        // A filled SKU can already have sold a few by now.
        const shows = (l: Listing, u: number | undefined) => u !== undefined && (u === target[l.sku] || (target[l.sku] > 0 && u > 0 && u < target[l.sku] && u !== input.before![l.sku]));
        let now = await this.counts(page, asks, changed);
        for (let k = 0; k < 6 && changed.some((l) => !shows(l, now.get(l.listingId)?.units)); k++) { await page.waitForTimeout(5000); now = await this.counts(page, asks, changed); }
        for (const l of changed) {
          const u = now.get(l.listingId)?.units;
          if (shows(l, u)) continue;
          input.failed[l.sku] = u === undefined ? `set to ${target[l.sku]}, but Flipkart did not show the stock again` : `Flipkart still shows ${u} units`;
          input.done = input.done!.filter((x) => x !== l.sku);
        }
      }
      if (!input.dry) {
        // The dashboard card goes away as soon as Flipkart shows the new stock.
        const c2 = [...(await this.counts(page, asks, todo).catch(() => new Map<string, { units: number; places: number }>())).values()];
        if (c2.length === todo.length) await this.db.stockItem.updateMany({ where: { organizationId: orgId, item: input.item }, data: { fkUnits: c2.reduce((a, x) => a + x.units, 0), fkSkus: c2.filter((x) => x.units > 0).length, fkAt: new Date() } });
      }
      const left = todo.filter((l) => !input.done!.includes(l.sku) && !input.already!.includes(l.sku) && !input.small!.includes(l.sku) && !input.failed![l.sku]);
      for (const l of left) input.failed[l.sku] = 'not reached';
      const bad = Object.keys(input.failed).length;
      await snap(input.dry ? 'Dry run finished, nothing applied' : 'Finished');
      await save({ status: bad && !input.done.length && !input.already.length ? 'FAILED' : 'DONE', error: bad ? Object.entries(input.failed).map(([s, w]) => `${s}: ${w}`).join('; ').slice(0, 1000) : null });
      await this.audit.log({ action: `${fill ? 'stock_fill' : 'stock_zero'}.${input.dry ? 'dry' : 'done'}`, entity: 'PortalRun', entityId: runId, organizationId: orgId, after: { item: input.item, set: input.done, already: input.already, before: input.before, failed: input.failed, ...(fill ? { target } : {}) } });
      await this.tell(orgId, input);
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 500);
      this.log.warn(`${orgId} ${input.item}: ${msg}`);
      const png = await opened?.holder.page.screenshot({ type: 'png' }).catch(() => null);
      if (png) shots.push({ step: 'Stopped here', png: png.toString('base64') });
      await save({ status: 'FAILED', error: msg });
      await this.tell(orgId, input, `${input.fill ? `Updating the Flipkart stock of ${input.item}` : `Setting the Flipkart stock of ${input.item} to 0`} stopped: ${msg}.${input.done?.length ? ` Already ${input.fill ? 'updated' : 'set to 0'}: ${input.done.join(', ')}.` : ' Nothing was changed.'}`, true);
    } finally { await opened?.close(); }
  }

  // ───────── The page ─────────
  /** Keeps the page's own list request, to ask for the next pages the same way (read only). */
  listen(page: Page) {
    const kept: { url?: string; headers?: Record<string, string>; body?: string } = {};
    page.on('request', (q) => {
      if (q.method() !== 'POST' || !q.url().includes('/napi/listing/listingsDataForStates') || !(q.postData() ?? '').includes('"pagination"')) return;
      kept.url = q.url(); kept.body = q.postData()!; kept.headers = Object.fromEntries(Object.entries(q.headers()).filter(([k]) => /^(content-type|accept|fk-.*|x-.*)$/.test(k)));
    });
    return kept;
  }

  async active(page: Page, ask: { url?: string; headers?: Record<string, string>; body?: string }): Promise<Listing[]> {
    for (let i = 0; i < 40 && !ask.body; i++) await page.waitForTimeout(250);
    if (!ask.url || !ask.body) throw new Error('Flipkart did not load the listings');
    const out = new Map<string, Listing>();
    let total = Infinity;
    // Listings with the same rank can move between pages while reading (212 of 213 on 23 Dec 2026): read again in the
    // other order and with other page sizes until every one is there.
    for (const [sort, size] of [['DESC', 20], ['ASC', 20], ['DESC', 15], ['ASC', 15], ['DESC', 11]] as const) {
    if (out.size >= total) break;
    for (let n = 0; out.size < total && n < 200; n++) {
      const b = JSON.parse(ask.body) as { search_text: string; search_filters: { internal_state?: string }; column: { sort?: { column_name: string; sort_by: string }; pagination: { batch_no: number; batch_size: number } } };
      b.search_text = ''; b.search_filters = { internal_state: 'ACTIVE' }; b.column.pagination = { batch_no: n, batch_size: size }; if (b.column.sort) b.column.sort.sort_by = sort;
      const r = await page.evaluate(async (q) => { const x = await fetch(q.url, { method: 'POST', headers: q.headers, body: q.body, credentials: 'include' }); return { status: x.status, text: await x.text() }; }, { url: ask.url, headers: ask.headers ?? {}, body: JSON.stringify(b) });
      if (r.status !== 200) throw new Error(`Flipkart's listing list answered ${r.status}`);
      const j = JSON.parse(r.text) as { count?: number; listing_data_response?: { sku_id: string; listing_id: string; service_profile?: string; internal_state?: string }[] };
      total = Number(j.count ?? 0);
      const rows = j.listing_data_response ?? [];
      if (!rows.length) break;
      for (const x of rows) if (x.internal_state === 'ACTIVE') out.set(x.listing_id, { sku: x.sku_id, listingId: x.listing_id, profile: x.service_profile ?? '' });
      if (rows.length < size) break;
    }
    }
    // A short list would leave SKUs on sale without anyone knowing.
    if (out.size < total) throw new Error(`only ${out.size} of ${total} active listings could be read`);
    return [...out.values()];
  }

  /** Units on Flipkart per listing, from the page's own stock request (read only). The table itself sometimes stays at "NA units". */
  async counts(page: Page, ask: { url?: string; headers?: Record<string, string> }, ls: Listing[]): Promise<Map<string, { units: number; places: number }>> {
    const out = new Map<string, { units: number; places: number }>();
    // Flipkart leaves some listings out of an answer, different ones each time ("NA units" on the page): ask again for those only.
    for (let round = 0; round < 8; round++) {
    const ask1 = ls.filter((l) => !out.has(l.listingId));
    if (!ask1.length) break;
    if (round) await page.waitForTimeout(700 * round);
    const size = round < 2 ? 20 : 8;
    for (let n = 0; n < ask1.length; n += size) {
      const body = JSON.stringify(ask1.slice(n, n + size).map((l) => ({ listing_id: l.listingId, service_profile: l.profile || 'NON_FBF' })));
      const r = await page.evaluate(async (q) => { const x = await fetch(q.url, { method: 'POST', headers: q.headers, body: q.body, credentials: 'include' }); return { status: x.status, text: await x.text() }; }, { url: ask.url!.replace(/listingsDataForStates.*$/, 'listingsStockCount'), headers: ask.headers ?? {}, body });
      if (r.status !== 200) throw new Error(`Flipkart's stock list answered ${r.status}`);
      const got = JSON.parse(r.text) as Record<string, Record<string, { quantity?: number }[]>>;
      for (const [id, v] of Object.entries(got)) {
        const places = Object.values(v ?? {}).flat().filter((x) => typeof x?.quantity === 'number');
        if (places.length) out.set(id, { units: places.reduce((a, x) => a + x.quantity!, 0), places: places.length });
      }
    }
    }
    const none = ls.filter((l) => !out.has(l.listingId));
    if (none.length) this.log.warn(`no quantity after 8 tries: ${none.map((l) => l.sku).slice(0, 20).join(', ')}`);
    return out;
  }

  /** Opens the one row whose SKU is exactly this one. */
  private async row(page: Page, sku: string) {
    await page.goto('about:blank').catch(() => undefined);
    await page.goto(`${LISTINGS}&listingsSearchQuery=${encodeURIComponent(sku)}&partnerContext=ALL`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.locator(ROW).first().waitFor({ timeout: 40_000 });
    for (let i = 0; i < 40; i++) {
      const rows = page.locator(ROW);
      const names = await rows.evaluateAll((els) => els.map((e) => Array.from(e.querySelectorAll('a')).map((a) => (a.textContent ?? '').replace(/\s+/g, ' ').trim())));
      const hits = names.map((a, n) => (a.includes(sku.replace(/\s+/g, ' ').trim()) ? n : -1)).filter((n) => n >= 0);
      if (hits.length > 1) throw new Error('more than one listing has this SKU');
      if (hits.length === 1) return rows.nth(hits[0]);
      await page.waitForTimeout(500);
    }
    throw new Error('the SKU was not found in My Listings');
  }
  private async read(r: Awaited<ReturnType<FlipkartStockZeroService['row']>>): Promise<number> {
    for (let i = 0; i < 60; i++) {
      const m = /(?:^|\s)([\d,]+) units?\b/.exec((await r.locator('td').nth(3).innerText().catch(() => '')).replace(/\s+/g, ' '));
      if (m) return Number(m[1].replace(/,/g, ''));
      await r.page().waitForTimeout(250);
    }
    throw new Error('Flipkart did not show the stock of this SKU');
  }

  /** Sets one SKU's stock and returns the stock before; `fine` = already right, left as it is. dry: everything but Apply. */
  private async put(page: Page, sku: string, known: number | null, to: number, fine: (u: number) => boolean, dry: boolean, snap?: (s: string) => Promise<void>): Promise<number> {
    const r = await this.row(page, sku);
    const was = known ?? await this.read(r);
    if (fine(was)) return was;
    await this.bot.dismissPopups(page);
    const cell = r.locator('td').nth(3);
    // A row at 0 may word its stock differently: then the cell itself is used. The box is checked against the row's stock below.
    const words = cell.getByText(/\b(\d+|NA) units?\b/).first();
    const label = await words.waitFor({ timeout: 10_000 }).then(() => words, () => cell);
    await label.hover({ timeout: 10_000 });
    const box = page.locator('#input-field-stock:visible').first();
    await cell.locator('svg').first().click({ timeout: 4000, force: true }).catch(() => undefined);
    if (!(await box.waitFor({ timeout: 4000 }).then(() => true, () => false))) await label.click({ timeout: 10_000 });
    await box.waitFor({ timeout: 8000 });
    // The box opens with this row's stock in it: proof that it belongs to this SKU.
    for (let i = 0; i < 20 && Number(await box.inputValue()) !== was; i++) await page.waitForTimeout(250);
    if (Number(await box.inputValue()) !== was) throw new Error(`the Update Stock box shows ${await box.inputValue()}, the row ${was}`);
    await box.fill(String(to));
    if ((await box.inputValue()) !== String(to)) throw new Error(`${to} could not be typed in the Update Stock box`);
    const apply = page.locator('xpath=//*[@id="input-field-stock"]/ancestor::*[.//button[normalize-space()="Apply"]][1]//button[normalize-space()="Apply"]').first();
    await apply.waitFor({ timeout: 5000 });
    await snap?.(`${sku}: ${was} → ${to}, before Apply`);
    if (dry) { await page.keyboard.press('Escape'); return was; }
    if (await apply.isDisabled()) throw new Error('Apply is not available for this SKU');
    await apply.click({ timeout: 8000 });
    // The box answers "Value updated successfully. It will be reflected shortly."; the table keeps the old figure (seen 23 Dec 2026).
    // Without that answer the counts read at the end decide.
    await page.getByText(/updated successfully/i).first().waitFor({ timeout: 12_000 }).catch(() => undefined);
    return was;
  }

  // ───────── The result ─────────
  private async tell(orgId: string, i: ZeroInput, text?: string, failed = false) {
    const bad = Object.entries(i.failed ?? {});
    const body = text ?? (i.fill ? [
      `${i.dry ? 'TEST, nothing applied. ' : ''}Flipkart stock of ${i.item}, from ${i.fill.units} units: ${i.dry ? 'would be updated' : 'updated'} on ${i.done?.length ?? 0} SKU${i.done?.length === 1 ? '' : 's'}${i.done?.length ? ` (${i.done.map((s) => `${s}: ${i.before?.[s] ?? '?'} → ${i.target?.[s] ?? '?'}`).join(', ')})` : ''}.`,
      i.already?.length ? `Left as they were (${i.fill.onlyEmpty ? 'already above 0' : 'already at that number'}): ${i.already.join(', ')}.` : '',
      i.small?.length ? `Still 0 because the pack is bigger than the units in hand: ${i.small.join(', ')}.` : '',
      bad.length ? `NOT updated: ${bad.map(([s, w]) => `${s} (${w})`).join(', ')}.` : '',
    ] : [
      `${i.dry ? 'TEST, nothing applied. ' : ''}Flipkart stock of ${i.item}: ${i.dry ? 'would be set' : 'set'} to 0 on ${i.done?.length ?? 0} SKU${i.done?.length === 1 ? '' : 's'}${i.done?.length ? ` (${i.done.map((s) => `${s}: was ${i.before?.[s] ?? '?'}`).join(', ')})` : ''}.`,
      i.already?.length ? `Already 0: ${i.already.join(', ')}.` : '',
      bad.length ? `NOT set to 0: ${bad.map(([s, w]) => `${s} (${w})`).join(', ')}.` : '',
    ]).filter(Boolean).join('\n');
    if (i.dry) return;
    const alert = failed || bad.length > 0;
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', ...(alert ? { kind: 'alert' } : {}), body: `${i.from === 'CLIENT' ? 'The client asked in chat. ' : ''}${body}`.slice(0, 6000) } }).catch(() => undefined);
    if (i.from !== 'CLIENT') return;
    const info = alert
      ? `${body} Tell the client in one or two short lines ${i.fill ? 'what is updated on Flipkart' : 'what is at 0'} and which SKUs are not yet; the SOLLUNA team already has the alert. No technical reasons.`
      : i.fill ? `${body} Tell the client in one or two short lines how many SKUs are updated on Flipkart. Say "on sale again" only for SKUs that were at 0.`
      : `${body} Tell the client this is done and how many SKUs, in one or two short lines. Orders already placed still have to be sent. To sell the item again they can ask here, or fill it from the Dashboard.`;
    for (const l of this.pipelines.clientTurnListeners) await l(orgId, info).catch(() => undefined);
  }
}

@Controller('stock/items/:id')
@CustomerOnly()
export class FlipkartStockZeroController {
  constructor(private readonly s: FlipkartStockZeroService) {}
  @Post('flipkart-zero') @HttpCode(200) zero(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.s.fromDashboard(u, id); }
  @Post('flipkart-fill') @HttpCode(200) fill(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.s.fillFromDashboard(u, id); }
  @Post('flipkart-keep-zero') @HttpCode(200) keep(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.s.keepZero(u, id); }
  @Post('flipkart-later') @HttpCode(200) later(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.s.later(u, id); }
}

@Controller('ops/clients/:orgId/flipkart-stock-zero')
@StaffOnly()
export class OpsFlipkartStockZeroController {
  constructor(private readonly s: FlipkartStockZeroService) {}
  @Post('levels') @HttpCode(200) levels(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.levelsNow(u, o); }
  /** Staff test: { item, dry, fill, units } — dry unless dry is false; fill: fill instead of 0, units 0 = the units in hand. */
  @Post() @HttpCode(200) run(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Body() b: { item?: string; dry?: boolean; fill?: boolean; units?: number }) { return this.s.startAsStaff(u, o, b); }
}
