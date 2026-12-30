import { PL_DAY, plWindow } from './pl-window';
import { filesFor } from '../portal/flipkart-files';
import { amazonPlFilesFor } from '../portal/amazon-ca-files';
type Mp = 'FLIPKART' | 'AMAZON';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { AccessService } from '../common/access.service';
import { parse } from '../common/zod';
import { StorageService } from '../documents/storage.service';
import { DispatcherService } from '../connectors/dispatcher.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import type { AuthUser } from '../auth/auth.types';
import { readXlsx } from './xlsx';
import { writeXlsx } from './xlsx-writer';
import { periodDate } from './reports.service';
import { amazonToFlipkartShape, mergeAmazonTransactions, parseAmazonOrders, parseAmazonTransactions, rangeFromName } from './amazon-orders-pl';
import { buildLines, bySku, byItem, mergeSettlements, parseOrdersReport, parsePlReportOrders, parseSettlement, skuKey, storeLines, suggestItem, summarize, type PlLine, type SettlementFile, type StoredLine } from './flipkart-orders-pl';
import { pace } from '../common/pace';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (p: string) => `${MONTHS[Number(p.slice(5, 7)) - 1]} ${p.slice(0, 4)}`;
const endOfMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0, 23, 59, 59));
const itemKey = (s: string) => s.toUpperCase().replace(/\s+/g, ' ').trim();
/** Excel note for a temporary P&L (owner, 12 Dec 2026). */
const tempNote = (ps: { period: string; generatedOn: string; finalOn: string }[]) => ps.map((p) => ` · TEMPORARY: ${monthName(p.period)} is from Flipkart's own Profit and Loss Report (generated ${p.generatedOn}), only as accurate as that file; final on ${p.finalOn}`).join('');
const nextMonth20 = (p: string) => { const d = new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)), 20)); return d.toISOString().slice(0, 10); };

const StartSchema = z.object({ documentIds: z.array(z.string().min(5)).min(2).max(6) });
const CostSchema = z.object({ item: z.string().trim().min(1).max(120), cost: z.number().min(0).max(10_000_000) });
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const RangeSchema = z.object({ from: DATE, to: DATE, mp: z.enum(['FLIPKART', 'AMAZON', 'ALL']).default('FLIPKART') });
const MP_LABEL = { FLIPKART: 'Flipkart', AMAZON: 'Amazon', ALL: 'Amazon + Flipkart' } as const;
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const lastDay = (p: string) => new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)), 0)).getUTCDate();
const dayLabel = (d: string) => `${Number(d.slice(8, 10))} ${SHORT[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;
/** "October 2026" for a whole month, "October – December 2026" for whole months, else "1 Oct 2026 – 15 Nov 2026". */
function rangeLabel(from: string, to: string) {
  const whole = from.endsWith('-01') && Number(to.slice(8, 10)) === lastDay(to.slice(0, 7));
  if (whole && from.slice(0, 7) === to.slice(0, 7)) return monthName(from.slice(0, 7));
  if (whole) return from.slice(0, 4) === to.slice(0, 4) ? `${MONTHS[Number(from.slice(5, 7)) - 1]} – ${monthName(to.slice(0, 7))}` : `${monthName(from.slice(0, 7))} – ${monthName(to.slice(0, 7))}`;
  return `${dayLabel(from)} – ${dayLabel(to)}`;
}
const MapSchema = z.object({ sku: z.string().trim().min(1).max(200), item: z.string().trim().min(1).max(120), packQty: z.number().int().min(1).max(1000) });

/**
 * Flipkart order-level P&L (owner, 24 Nov 2026). The team (later the portal bot) uploads the month's Orders report and the
 * Settlement reports (the month + next month to the 20th); parsing runs in the background. Purchase cost is entered per
 * ITEM (1L, 500ML …) and every SKU maps to an item × pack size, so a multipack's cost = pack size × item cost.
 */
@Injectable()
export class OrdersPlService implements OnModuleInit {
  private readonly log = new Logger('OrdersPl');
  private busy = false;
  /** Told when a final (not temporary) Flipkart month is built: payment check, 28 Dec 2026. */
  readonly finalListeners: ((orgId: string, period: string) => Promise<unknown>)[] = [];
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly access: AccessService,
    private readonly storage: StorageService, private readonly dispatch: DispatcherService, private readonly agent: ManagerAgentService,
  ) {}

  onModuleInit() {
    pace.every(3000, () => this.tick().catch((e) => this.log.error(e)));
    this.agent.ownerActions.set('pl_report', (orgId, input) => this.ownerPl(orgId, input));
  }

  /** Owner chat skill: build (download if missing) the P&L for a range of months, same as the client's period picker. */
  async ownerPl(orgId: string, input: unknown): Promise<string> {
    const d = z.object({ marketplace: z.enum(['FLIPKART', 'AMAZON', 'ALL']), from_month: z.string().regex(/^\d{4}-\d{2}$/), to_month: z.string().regex(/^\d{4}-\d{2}$/) }).safeParse(input);
    if (!d.success) return 'Need marketplace (FLIPKART, AMAZON or ALL) and from_month / to_month as YYYY-MM.';
    const sys: AuthUser = { id: 'owner-chat', type: 'STAFF', staffRole: 'SUPER_ADMIN', organizationId: null, email: '', name: 'Owner chat' };
    const q = { from: `${d.data.from_month}-01`, to: `${d.data.to_month}-${String(lastDay(d.data.to_month)).padStart(2, '0')}`, mp: d.data.marketplace };
    try {
      const c = await this.requestMonths(sys, orgId, q);
      const part = (k: string, v: string[]) => (v.length ? `${k}: ${v.join(', ')}` : '');
      return [part('Ready on the Reports page', c.ready), part('Being downloaded now (about 5–10 min each, one month after another)', [...c.fetching, ...c.missing]), part('Built, waiting for publish', c.review), part('No orders', c.empty), part('Failed earlier', c.failed), c.pending ? `Not settled yet: ${c.pending}` : '']
        .filter(Boolean).join('. ') || 'No settled month in that range for the connected marketplaces.';
    } catch (e) { return `Could not start: ${(e as Error).message}`; }
  }

  async start(user: AuthUser, orgId: string, period: string, input: unknown) {
    await this.access.assertOrg(user, orgId);
    const { documentIds } = parse(StartSchema, input);
    const docs = await this.db.document.findMany({ where: { id: { in: documentIds }, organizationId: orgId, deletedAt: null } });
    if (docs.length !== new Set(documentIds).size) throw new NotFoundException('One of the files was not found for this client');
    const marketplace = docs.some((d) => d.kind.startsWith('AMAZON_')) ? 'AMAZON' : 'FLIPKART';
    if (marketplace === 'AMAZON') {
      if (docs.filter((d) => d.kind === 'AMAZON_ORDERS_REPORT').length !== 1) throw new BadRequestException('Add exactly one Amazon All Orders report');
      if (!docs.some((d) => d.kind === 'AMAZON_TRANSACTION_REPORT')) throw new BadRequestException('Add the Amazon Transaction report (Payments → Reports Repository)');
    } else {
      if (docs.filter((d) => d.kind === 'FLIPKART_ORDERS_REPORT').length !== 1) throw new BadRequestException('Add exactly one Flipkart Orders report');
      if (!docs.some((d) => d.kind === 'FLIPKART_SETTLEMENT_REPORT')) throw new BadRequestException('Add the Flipkart Settlement report(s)');
    }
    const row = await this.db.ordersPl.create({ data: { organizationId: orgId, marketplace, periodMonth: periodDate(period), documentIds, startedById: user.id } });
    await this.audit.log({ actor: user, action: 'report.orders_pl_import', entity: 'OrdersPl', entityId: row.id, organizationId: orgId, after: { period, files: docs.length } });
    setImmediate(() => this.tick().catch((e) => this.log.error(e)));
    return { id: row.id, status: row.status };
  }

  /** Portal bot: the files it downloaded → build the month (draft; the team reviews and publishes). */
  /** Temporary Flipkart P&L from Flipkart's own P&L report (the 5th, 10 PM; owner 12 Dec 2026). Skipped once the final exists. */
  async startProvisional(orgId: string, period: string, documentId: string) {
    const final = await this.db.ordersPl.findMany({ where: { organizationId: orgId, marketplace: 'FLIPKART', periodMonth: periodDate(period), status: 'DONE' }, select: { meta: true } });
    if (final.some((f) => !(f.meta as { provisional?: unknown } | null)?.provisional)) return null;
    return this.startSystem(orgId, period, [documentId]);
  }

  async startSystem(orgId: string, period: string, documentIds: string[], marketplace: 'FLIPKART' | 'AMAZON' = 'FLIPKART') {
    const row = await this.db.ordersPl.create({ data: { organizationId: orgId, marketplace, periodMonth: periodDate(period), documentIds, startedById: 'portal-bot' } });
    await this.audit.log({ action: 'report.orders_pl_import', entity: 'OrdersPl', entityId: row.id, organizationId: orgId, after: { period, files: documentIds.length, by: 'portal-bot' } });
    setImmediate(() => this.tick().catch((e) => this.log.error(e)));
    return row.id;
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (;;) {
        const next = await this.db.ordersPl.findFirst({ where: { status: 'QUEUED' }, orderBy: { createdAt: 'asc' } });
        if (!next) return;
        const claimed = await this.db.ordersPl.updateMany({ where: { id: next.id, status: 'QUEUED' }, data: { status: 'RUNNING' } });
        if (claimed.count) await this.run(next.id);
      }
    } finally { this.busy = false; }
  }

  private async run(id: string) {
    const row = await this.db.ordersPl.findUniqueOrThrow({ where: { id } });
    const period = row.periodMonth.toISOString().slice(0, 7);
    try {
      const docs = await this.db.document.findMany({ where: { id: { in: row.documentIds } } });
      const settlements: SettlementFile[] = [];
      let lines: StoredLine[];
      let provisional: { source: string; generatedOn: string; finalOn: string } | null = null;
      const notes: string[] = [];
      if (row.marketplace === 'AMAZON') {
        // Amazon (owner, 8 Dec 2026): All Orders .txt + Transaction .csv, mapped to the same order-wise lines.
        const text = async (kind: string) => Promise.all(docs.filter((d) => d.kind === kind).map(async (d) => ({ d, t: (await this.storage.get(d.fileKey)).toString('utf8') })));
        const [ordersFile] = await text('AMAZON_ORDERS_REPORT');
        const txs = (await text('AMAZON_TRANSACTION_REPORT')).map(({ d, t }) => ({ ...parseAmazonTransactions(t), ...rangeFromName(d.fileName) }));
        const tx = mergeAmazonTransactions(txs);
        const shaped = amazonToFlipkartShape(parseAmazonOrders(ordersFile.t), tx);
        lines = storeLines(shaped.orders, shaped.settle, period);
        settlements.push(...txs);
        for (const u of tx.unassigned) notes.push(`${u.type} "${u.description}" ₹${u.total.toFixed(2)} has no order ID: not counted in any order`);
      } else if (docs.length === 1 && docs[0].kind === 'FLIPKART_PL_REPORT') {
        // Temporary: Flipkart's projected settlement per order (Profit and Loss Report); the final replaces it on the 20th.
        const wb = readXlsx(await this.storage.get(docs[0].fileKey));
        lines = parsePlReportOrders(wb, period);
        const gen = (wb['Overall Summary'] ?? []).find((x) => /^generated on/i.test(String(x[0] ?? '')));
        const on = /\d{4}-\d{2}-\d{2}/.exec(String(gen?.[1] ?? ''))?.[0];
        provisional = { source: 'Flipkart Profit and Loss Report', generatedOn: on ?? row.createdAt.toISOString().slice(0, 10), finalOn: nextMonth20(period) };
      } else {
        const ordersDoc = docs.find((d) => d.kind === 'FLIPKART_ORDERS_REPORT')!;
        const orders = parseOrdersReport(readXlsx(await this.storage.get(ordersDoc.fileKey)));
        for (const d of docs.filter((x) => x.kind === 'FLIPKART_SETTLEMENT_REPORT')) settlements.push(parseSettlement(readXlsx(await this.storage.get(d.fileKey))));
        lines = storeLines(orders, mergeSettlements(settlements), period);
      }
      if (!lines.length) throw new Error(`The Orders report has no orders dated in ${monthName(period)}`);
      const covered = settlements.map((s) => s.to ?? '').sort().pop() ?? '';
      const meta = {
        settlements: settlements.map((s) => ({ from: s.from, to: s.to, rows: s.rows })).sort((a, b) => (a.from ?? '').localeCompare(b.from ?? '')),
        orderRows: lines.length, settledThrough: covered || null, recommendedThrough: nextMonth20(period),
        complete: !provisional && Boolean(covered) && covered >= nextMonth20(period),
        ...(notes.length ? { notes } : {}),
        ...(provisional ? { provisional } : {}),
      };
      // A published temporary P&L does not count: the final last month is still reviewed by the manager.
      const earlier = provisional || (await this.db.ordersPl.findMany({ where: { organizationId: row.organizationId, marketplace: row.marketplace, periodMonth: row.periodMonth, publishedAt: { not: null }, id: { not: id } }, select: { meta: true } }))
        .some((e) => !(e.meta as { provisional?: unknown } | null)?.provisional);
      // Older months the bot fetched (client asked for them, owner 8 Dec 2026) go straight to the client; last month is
      // still reviewed and published by the manager.
      const auto = earlier || (row.startedById === 'portal-bot' && period < plWindow(undefined, PL_DAY[row.marketplace] ?? 25).lastDue);
      await this.db.ordersPl.update({ where: { id }, data: { status: 'DONE', lines: lines as unknown as Prisma.InputJsonValue, meta, finishedAt: new Date(), ...(auto ? { publishedAt: new Date(), publishedById: row.startedById } : {}) } });
      if (row.marketplace === 'FLIPKART' && !provisional) for (const l of this.finalListeners) void l(row.organizationId, period).catch((e) => this.log.warn(`after the ${period} P&L: ${(e as Error).message}`));
      const v = await this.compute(row.organizationId, row.periodMonth, lines);
      if (v.summary.missingCost.length) {
        await this.agent.enqueue(row.organizationId, `The ${monthName(period)} ${row.marketplace === 'AMAZON' ? 'Amazon' : 'Flipkart'} profit report is being prepared. Purchase cost per unit is missing for ${v.summary.missingCost.length} item(s): ${v.summary.missingCost.slice(0, 15).join('; ')}${v.summary.missingCost.length > 15 ? ' …' : ''}. Ask the client for each item's purchase cost per single unit (₹). They can also enter or edit them in Reports → Purchase cost.`);
      }
    } catch (e) {
      await this.db.ordersPl.update({ where: { id }, data: { status: 'FAILED', error: (e as Error).message.slice(0, 300), finishedAt: new Date() } });
    }
  }

  private async mapping(orgId: string) {
    const rows = await this.db.skuItem.findMany({ where: { organizationId: orgId } });
    const saved = new Map(rows.map((r) => [r.sku, { item: r.item, packQty: r.packQty }]));
    return { saved, get: (sku: string) => saved.get(skuKey(sku)) ?? suggestItem(sku) };
  }

  /** Latest purchase cost per item effective by the month's end (₹ per single item unit). */
  private async costs(orgId: string, periodMonth: Date) {
    const rows = await this.db.productCost.findMany({ where: { organizationId: orgId, effectiveFrom: { lte: endOfMonth(periodMonth) } }, orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }] });
    const map = new Map<string, { cost: number; confirmed: boolean }>();
    for (const r of rows) if (!map.has(itemKey(r.sku))) map.set(itemKey(r.sku), { cost: r.costPaise / 100, confirmed: r.clientConfirmed });
    // A month older than the first cost entered: the earliest later cost is used, shown as not confirmed (estimated).
    const later = await this.db.productCost.findMany({ where: { organizationId: orgId, effectiveFrom: { gt: endOfMonth(periodMonth) } }, orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'desc' }] });
    for (const r of later) if (!map.has(itemKey(r.sku))) map.set(itemKey(r.sku), { cost: r.costPaise / 100, confirmed: false });
    return map;
  }

  private async compute(orgId: string, periodMonth: Date, stored: StoredLine[]) {
    const map = await this.mapping(orgId);
    const costs = await this.costs(orgId, periodMonth);
    const lines = buildLines(stored, map.get, (item) => costs.get(itemKey(item))?.cost ?? null);
    const items = byItem(lines).map((i) => ({ ...i, costConfirmed: costs.get(itemKey(i.item))?.confirmed ?? null }));
    const skus = bySku(lines).map((s) => ({ ...s, mapped: map.saved.has(skuKey(s.sku)) }));
    return { lines, summary: summarize(lines), items, skus };
  }

  /**
   * Ads break-even ROI per item from the latest Flipkart P&L (25 Dec 2026): Flipkart's ROI = ad sales ÷ ad spend, so ads
   * break even at order value ÷ profit before ads. Order value includes orders that came back later, as ad sales may count
   * them, while the profit is after returns. loss = no profit even before ads; roi null = not known (cost missing).
   */
  async adsBreakEven(orgId: string): Promise<Map<string, { roi: number | null; loss: boolean; estimated: boolean }>> {
    const out = new Map<string, { roi: number | null; loss: boolean; estimated: boolean }>();
    const row = await this.db.ordersPl.findFirst({ where: { organizationId: orgId, marketplace: 'FLIPKART', status: 'DONE' }, orderBy: [{ periodMonth: 'desc' }, { createdAt: 'desc' }], select: { lines: true, periodMonth: true } });
    if (!row?.lines) return out;
    const v = await this.compute(orgId, row.periodMonth, row.lines as unknown as StoredLine[]);
    const value = new Map<string, number>();
    for (const l of v.lines) if (l.settled) value.set(l.item, (value.get(l.item) ?? 0) + l.sale);
    for (const i of v.items) {
      const sales = value.get(i.item) ?? 0;
      if (i.unitCost === null || sales <= 0) { out.set(itemKey(i.item), { roi: null, loss: false, estimated: false }); continue; }
      out.set(itemKey(i.item), { roi: i.profit > 0 ? Math.ceil((sales / i.profit) * 10) / 10 : null, loss: i.profit <= 0, estimated: !i.costConfirmed });
    }
    return out;
  }

  /**
   * Offers check (27 Dec 2026): profit before ads per 100 rupees of order value, per item, from the latest PUBLISHED Flipkart
   * P&L (the client sees it). room null = purchase cost missing; loss = no profit already.
   */
  async profitRoom(orgId: string): Promise<{ month: string | null; items: { item: string; room: number | null; loss: boolean; estimated: boolean }[] }> {
    const row = await this.db.ordersPl.findFirst({ where: { organizationId: orgId, marketplace: 'FLIPKART', status: 'DONE', publishedAt: { not: null } }, orderBy: [{ periodMonth: 'desc' }, { createdAt: 'desc' }], select: { lines: true, periodMonth: true } });
    if (!row?.lines) return { month: null, items: [] };
    const v = await this.compute(orgId, row.periodMonth, row.lines as unknown as StoredLine[]);
    const value = new Map<string, number>();
    for (const l of v.lines) if (l.settled) value.set(l.item, (value.get(l.item) ?? 0) + l.sale);
    const items = v.items.filter((i) => (value.get(i.item) ?? 0) > 0).map((i) => {
      const known = i.unitCost !== null;
      return { item: i.item, room: known ? Math.floor((i.profit / value.get(i.item)!) * 1000) / 10 : null, loss: known && i.profit <= 0, estimated: known && !i.costConfirmed };
    });
    return { month: monthName(row.periodMonth.toISOString().slice(0, 7)), items };
  }

  /** Order lines of the newest published final Flipkart months, newest first (price calculator, 30 Dec 2026). */
  async finalLines(orgId: string, count: number): Promise<{ period: string; lines: PlLine[]; costConfirmed: (item: string) => boolean }[]> {
    const heads = await this.db.ordersPl.findMany({ where: { organizationId: orgId, marketplace: 'FLIPKART', status: 'DONE', publishedAt: { not: null } }, orderBy: [{ periodMonth: 'desc' }, { createdAt: 'desc' }], select: { id: true, periodMonth: true, meta: true } });
    const pick = new Map<string, (typeof heads)[number]>();
    for (const h of heads) { const p = h.periodMonth.toISOString().slice(0, 7); if (!(h.meta as { provisional?: unknown } | null)?.provisional && !pick.has(p) && pick.size < count) pick.set(p, h); }
    const out: { period: string; lines: PlLine[]; costConfirmed: (item: string) => boolean }[] = [];
    for (const [period, h] of pick) {
      const row = await this.db.ordersPl.findUnique({ where: { id: h.id }, select: { lines: true } });
      if (!row?.lines) continue;
      const v = await this.compute(orgId, h.periodMonth, row.lines as unknown as StoredLine[]);
      const sure = new Set(v.items.filter((i) => i.costConfirmed).map((i) => i.item));
      out.push({ period, lines: v.lines, costConfirmed: (item) => sure.has(item) });
    }
    return out;
  }

  private async row(user: AuthUser, orgId: string, period: string, marketplace: 'FLIPKART' | 'AMAZON' = 'FLIPKART') {
    await this.access.assertOrg(user, orgId);
    return this.db.ordersPl.findFirst({ where: { organizationId: orgId, marketplace, periodMonth: periodDate(period), ...(user.type === 'CUSTOMER' ? { publishedAt: { not: null } } : {}) }, orderBy: { createdAt: 'desc' } });
  }

  /** Months with a report (client: published only). */
  async months(user: AuthUser, orgId: string) {
    await this.access.assertOrg(user, orgId);
    const rows = await this.db.ordersPl.findMany({ where: { organizationId: orgId, status: 'DONE', ...(user.type === 'CUSTOMER' ? { publishedAt: { not: null } } : {}) }, orderBy: { periodMonth: 'desc' }, select: { periodMonth: true, publishedAt: true } });
    const seen = new Set<string>();
    return rows.map((r) => ({ period: r.periodMonth.toISOString().slice(0, 7), published: Boolean(r.publishedAt) })).filter((r) => !seen.has(r.period) && seen.add(r.period)).map((r) => ({ ...r, label: monthName(r.period) }));
  }

  /**
   * Dashboard (owner, 23 Dec 2026): totals of the last published months, newest last. Published reports only, for staff too,
   * so both see what the client sees. A month with a missing or unconfirmed purchase price is ESTIMATED, never final.
   */
  async monthly(orgId: string, count: number) {
    // The order lines are heavy to read: the totals are kept until a report, a purchase price or an item name changes.
    const [reports, prices, names] = await Promise.all([
      this.db.ordersPl.findMany({ where: { organizationId: orgId, status: 'DONE', publishedAt: { not: null } }, select: { id: true }, orderBy: { id: 'asc' } }),
      this.db.productCost.findMany({ where: { organizationId: orgId }, select: { id: true, costPaise: true, effectiveFrom: true }, orderBy: { id: 'asc' } }),
      this.db.skuItem.findMany({ where: { organizationId: orgId }, select: { sku: true, item: true, packQty: true }, orderBy: { sku: 'asc' } }),
    ]);
    const key = JSON.stringify([new Date().toISOString().slice(0, 7), count, reports, prices, names]);
    const kept = this.monthlyKept.get(orgId);
    if (kept?.key === key) return kept.value;
    const value = await this.monthlyNow(orgId, count);
    this.monthlyKept.set(orgId, { key, value });
    return value;
  }
  private readonly monthlyKept = new Map<string, { key: string; value: Awaited<ReturnType<OrdersPlService['monthlyNow']>> }>();

  private async monthlyNow(orgId: string, count: number) {
    const rows = await this.db.ordersPl.findMany({ where: { organizationId: orgId, status: 'DONE', publishedAt: { not: null }, periodMonth: { gte: periodDate(plWindow().first) } }, orderBy: { createdAt: 'desc' }, select: { id: true, marketplace: true, periodMonth: true, meta: true } });
    const latest = new Map<string, (typeof rows)[number]>();
    for (const r of rows) { const k = `${r.marketplace}:${r.periodMonth.toISOString()}`; if (!latest.has(k)) latest.set(k, r); }
    const months = [...new Set([...latest.values()].map((r) => r.periodMonth.toISOString().slice(0, 7)))].sort().slice(-count);
    const out = [];
    for (const period of months) {
      const mine = [...latest.values()].filter((r) => r.periodMonth.toISOString().slice(0, 7) === period).sort((a, b) => a.marketplace.localeCompare(b.marketplace));
      const stored = await this.db.ordersPl.findMany({ where: { id: { in: mine.map((r) => r.id) } }, select: { lines: true } });
      const v = await this.compute(orgId, periodDate(period), stored.flatMap((r) => (r.lines ?? []) as unknown as StoredLine[]));
      const meta = mine.map((r) => r.meta as { complete?: boolean; provisional?: unknown } | null);
      const s = v.summary;
      const unsure = s.missingCost.length > 0 || v.items.some((i) => i.netUnits > 0 && i.costConfirmed === false);
      out.push({
        period, label: monthName(period), marketplaces: mine.map((r) => r.marketplace), orders: s.funnel.overall.orders,
        sale: s.settlement.sale, payout: s.settlement.total, purchase: s.profit.purchase, profit: s.profit.profit, missingCost: s.missingCost,
        status: meta.some((m) => m?.provisional) ? 'TEMPORARY' as const : unsure || meta.some((m) => m?.complete === false) ? 'ESTIMATED' as const : 'FINAL' as const,
      });
    }
    return out;
  }

  async view(user: AuthUser, orgId: string, period: string, mp?: string) {
    const row = await this.row(user, orgId, period, mp === 'AMAZON' ? 'AMAZON' : 'FLIPKART');
    if (!row) return null;
    const base = { id: row.id, period, label: monthName(period), status: row.status, error: row.error, published: Boolean(row.publishedAt), meta: row.meta };
    if (row.status !== 'DONE' || !row.lines) return base;
    const v = await this.compute(orgId, row.periodMonth, row.lines as unknown as StoredLine[]);
    return { ...base, summary: v.summary, items: v.items, skus: v.skus };
  }

  /**
   * Client view for any period and marketplace (owner, 25 Nov 2026): published months that overlap the period, each with
   * the purchase costs of its own month, order lines filtered to the dates asked. Amazon has no order report yet.
   */
  async range(user: AuthUser, orgId: string, q: unknown) {
    await this.access.assertOrg(user, orgId);
    const d = parse(RangeSchema, q);
    // Only the last 12 months are shown (owner, 8 Dec 2026): dates outside are cut to the window.
    const w = plWindow();
    if (d.from < w.min) d.from = w.min;
    if (d.to > w.max) d.to = w.max;
    if (d.from > d.to) throw new BadRequestException(`Choose dates from ${w.min} to ${w.max} (the last 12 months)`);
    if ((Date.parse(d.to) - Date.parse(d.from)) / 86_400_000 > 400) throw new BadRequestException('Choose a period of up to 13 months');
    const label = rangeLabel(d.from, d.to);
    const v = await this.collect(user, orgId, d.from, d.to, d.mp);
    const available = await this.db.ordersPl.findMany({ where: { organizationId: orgId, status: 'DONE', ...(user.type === 'CUSTOMER' ? { publishedAt: { not: null } } : {}) }, select: { marketplace: true }, distinct: ['marketplace'] });
    const base = { id: `${d.mp}:${d.from}:${d.to}`, period: d.to.slice(0, 7), from: d.from, to: d.to, mp: d.mp, label, published: true, error: null, costPeriod: d.to.slice(0, 7), marketplaces: available.map((a) => a.marketplace) };
    if (!v.rows.length || !v.lines.length) return { ...base, status: 'EMPTY' as const, meta: null };
    return { ...base, status: 'DONE' as const, meta: v.meta, summary: v.summary, items: v.items, skus: v.skus };
  }

  /**
   * Which Flipkart months of a period are on the website (owner, 8 Dec 2026): a month is downloaded once and kept; months
   * the client asks for that are settled and missing are fetched by the bot, one report per month, then shown at once.
   */
  async coverage(user: AuthUser, orgId: string, q: unknown) {
    await this.access.assertOrg(user, orgId);
    const d = parse(RangeSchema, q);
    const w = plWindow(undefined, d.mp === 'AMAZON' ? PL_DAY.AMAZON : PL_DAY.FLIPKART);
    const all = plWindow(undefined, Math.min(PL_DAY.AMAZON, PL_DAY.FLIPKART));
    const want = (d.mp === 'ALL' ? all : w).months.filter((p) => p >= d.from.slice(0, 7) && p <= d.to.slice(0, 7));
    const out = { ready: [] as string[], missing: [] as string[], fetching: [] as string[], review: [] as string[], empty: [] as string[], failed: [] as string[], pending: w.pending && w.pending >= d.from.slice(0, 7) && w.pending <= d.to.slice(0, 7) ? w.pending : null, todo: [] as { mp: Mp; period: string; publish?: boolean }[] };
    if (!want.length) return out;
    // Only marketplaces the client has connected; Amazon too since 8 Dec 2026.
    const connected = (await this.db.marketplaceAccount.findMany({ where: { organizationId: orgId, status: 'CONNECTED' }, select: { marketplace: true } })).map((a) => a.marketplace);
    const mps = (d.mp === 'ALL' ? (['FLIPKART', 'AMAZON'] as Mp[]) : [d.mp as Mp]).filter((m) => connected.includes(m));
    const [reports, fetches] = await Promise.all([
      this.db.ordersPl.findMany({ where: { organizationId: orgId, marketplace: { in: mps }, periodMonth: { in: want.map(periodDate) } }, orderBy: { createdAt: 'desc' }, select: { marketplace: true, periodMonth: true, status: true, publishedAt: true, error: true } }),
      this.db.reportFetch.findMany({ where: { organizationId: orgId, marketplace: { in: mps }, purpose: 'PL', period: { in: want } }, select: { marketplace: true, period: true, status: true } }),
    ]);
    const add = (list: string[], p: string) => { if (!list.includes(p)) list.push(p); };
    for (const mp of mps) for (const p of want) {
      const wm = plWindow(undefined, PL_DAY[mp]);
      if (!wm.months.includes(p)) continue; // not settled yet on this marketplace
      const rs = reports.filter((r) => r.marketplace === mp && r.periodMonth.toISOString().slice(0, 7) === p);
      const f = fetches.find((x) => x.marketplace === mp && x.period === p);
      if (rs.some((r) => r.status === 'DONE' && r.publishedAt)) add(out.ready, p);
      else if (rs.some((r) => r.status === 'QUEUED' || r.status === 'RUNNING') || f?.status === 'REQUEST' || f?.status === 'WAITING') add(out.fetching, p);
      else if (rs.some((r) => r.status === 'DONE')) { if (p < wm.lastDue) { add(out.missing, p); out.todo.push({ mp, period: p, publish: true }); } else add(out.review, p); }
      else if (rs[0]?.status === 'FAILED' && /no orders?\b/i.test(rs[0].error ?? '')) add(out.empty, p);
      else if (rs[0]?.status === 'FAILED' || f?.status === 'FAILED') add(out.failed, p);
      else { add(out.missing, p); out.todo.push({ mp, period: p }); }
    }
    return out;
  }

  /** Client: fetch the missing months of the period asked (the marketplace connected and an active plan needed). */
  async requestMonths(user: AuthUser, orgId: string, q: unknown) {
    const c = await this.coverage(user, orgId, q);
    if (!c.todo.length) return c;
    const active = await this.db.subscription.findFirst({ where: { organizationId: orgId, status: { in: ['ACTIVE', 'GRACE_PERIOD'] } } });
    if (!active) throw new BadRequestException('An active plan is needed to fetch older months');
    for (const [i, t] of c.todo.entries()) {
      if (t.publish) {
        // Built but not shown yet (older month): show it, nothing to download.
        const built = await this.db.ordersPl.findFirst({ where: { organizationId: orgId, marketplace: t.mp, periodMonth: periodDate(t.period), status: 'DONE' }, orderBy: { createdAt: 'desc' } });
        if (built) await this.db.ordersPl.update({ where: { id: built.id }, data: { publishedAt: new Date(), publishedById: 'portal-bot' } });
        continue;
      }
      // One month after another (a minute apart), newest first.
      const files = (t.mp === 'AMAZON' ? amazonPlFilesFor(t.period) : filesFor(t.period, 'PL')) as unknown as Prisma.InputJsonValue;
      await this.db.reportFetch.upsert({
        where: { organizationId_marketplace_purpose_period: { organizationId: orgId, marketplace: t.mp, purpose: 'PL', period: t.period } },
        create: { organizationId: orgId, marketplace: t.mp, purpose: 'PL', period: t.period, files, status: t.mp === 'AMAZON' ? 'WAITING' : 'REQUEST', nextAt: new Date(Date.now() + i * 60_000) },
        update: {},
      });
    }
    await this.audit.log({ actor: user, action: 'portal_bot.report_fetch', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { purpose: 'PL', months: c.todo, by: 'client-period' } });
    return this.coverage(user, orgId, q);
  }

  private async collect(user: AuthUser, orgId: string, from: string, to: string, mp: 'FLIPKART' | 'AMAZON' | 'ALL') {
    const rows = await this.db.ordersPl.findMany({
      where: { organizationId: orgId, status: 'DONE', periodMonth: { gte: periodDate(from.slice(0, 7)), lte: periodDate(to.slice(0, 7)) }, ...(mp === 'ALL' ? {} : { marketplace: mp }), ...(user.type === 'CUSTOMER' ? { publishedAt: { not: null } } : {}) },
      orderBy: { createdAt: 'desc' },
    });
    const latest = new Map<string, typeof rows[number]>();
    for (const r of rows) { const k = `${r.marketplace}:${r.periodMonth.toISOString()}`; if (!latest.has(k)) latest.set(k, r); }
    const map = await this.mapping(orgId);
    const lines: PlLine[] = [];
    const settlements: { from: string | null; to: string | null; rows: number }[] = [];
    let complete = true;
    const provisional: { period: string; generatedOn: string; finalOn: string }[] = [];
    let lastCosts: Map<string, { cost: number; confirmed: boolean }> | null = null;
    for (const r of [...latest.values()].sort((a, b) => a.periodMonth.getTime() - b.periodMonth.getTime())) {
      const costs = await this.costs(orgId, r.periodMonth);
      lastCosts = costs;
      const stored = (r.lines as unknown as StoredLine[]).filter((x) => x.d >= from && x.d <= to);
      lines.push(...buildLines(stored, map.get, (item) => costs.get(itemKey(item))?.cost ?? null));
      const m = r.meta as { settlements?: typeof settlements; complete?: boolean; provisional?: { generatedOn: string; finalOn: string } } | null;
      settlements.push(...(m?.settlements ?? []));
      if (m?.provisional) provisional.push({ period: r.periodMonth.toISOString().slice(0, 7), ...m.provisional });
      if (m && m.complete === false) complete = false;
    }
    const items = byItem(lines).map((i) => ({ ...i, costConfirmed: lastCosts?.get(itemKey(i.item))?.confirmed ?? null }));
    const skus = bySku(lines).map((x) => ({ ...x, mapped: map.saved.has(skuKey(x.sku)) }));
    const uniq = [...new Map(settlements.map((x) => [`${x.from}-${x.to}`, x])).values()].sort((a, b) => (a.from ?? '').localeCompare(b.from ?? ''));
    return { rows: [...latest.values()], lines, summary: summarize(lines), items, skus, meta: { settlements: uniq, complete, settledThrough: uniq.at(-1)?.to ?? null, recommendedThrough: nextMonth20(to.slice(0, 7)), ...(provisional.length ? { provisional } : {}) } };
  }

  async publish(user: AuthUser, orgId: string, period: string, mp?: string) {
    if (user.type !== 'STAFF') throw new ForbiddenException();
    const marketplace = mp === 'AMAZON' ? 'AMAZON' : 'FLIPKART';
    const row = await this.row(user, orgId, period, marketplace);
    if (!row || row.status !== 'DONE') throw new BadRequestException('Import the month first');
    await this.db.ordersPl.update({ where: { id: row.id }, data: { publishedAt: new Date(), publishedById: user.id } });
    await this.audit.log({ actor: user, action: 'report.orders_pl_published', entity: 'OrdersPl', entityId: row.id, organizationId: orgId, after: { period } });
    await this.dispatch.emit({ type: 'report.published', organizationId: orgId, title: `${monthName(period)} ${marketplace === 'AMAZON' ? 'Amazon' : 'Flipkart'} profit report`, body: `Your order-wise ${marketplace === 'AMAZON' ? 'Amazon' : 'Flipkart'} profit for the month is ready in Reports.`, data: { period } });
    await this.agent.enqueue(orgId, `The ${monthName(period)} ${marketplace === 'AMAZON' ? 'Amazon' : 'Flipkart'} profit report is published in Reports (orders of the month, the marketplace's bank settlement minus purchase cost per item). Tell the client briefly; they can edit purchase costs there and the profit updates at once.`);
    return { published: true };
  }

  /** Client or team: purchase cost per single item unit, effective from the report month. */
  async setCost(user: AuthUser, orgId: string, period: string, input: unknown) {
    await this.access.assertOrg(user, orgId);
    const d = parse(CostSchema, input);
    const row = await this.db.productCost.create({ data: { organizationId: orgId, sku: itemKey(d.item), costPaise: Math.round(d.cost * 100), includesGst: false, effectiveFrom: periodDate(period), clientConfirmed: user.type === 'CUSTOMER', enteredById: user.id } });
    await this.audit.log({ actor: user, action: 'report.item_cost', entity: 'ProductCost', entityId: row.id, organizationId: orgId, after: { item: row.sku, cost: d.cost, from: period } });
    return { item: row.sku, cost: d.cost };
  }

  /** Client or team: which item and pack size a SKU is (e.g. "1L X 2 - 3" = 1L × 2). */
  async setSkuItem(user: AuthUser, orgId: string, input: unknown) {
    await this.access.assertOrg(user, orgId);
    const d = parse(MapSchema, input);
    const sku = skuKey(d.sku);
    const row = await this.db.skuItem.upsert({ where: { organizationId_sku: { organizationId: orgId, sku } }, create: { organizationId: orgId, sku, item: itemKey(d.item), packQty: d.packQty, updatedById: user.id }, update: { item: itemKey(d.item), packQty: d.packQty, updatedById: user.id } });
    await this.audit.log({ actor: user, action: 'report.sku_item', entity: 'SkuItem', entityId: row.id, organizationId: orgId, after: { sku, item: row.item, packQty: row.packQty } });
    return { sku: row.sku, item: row.item, packQty: row.packQty };
  }

  /** Excel download (one month, staff or client). */
  async xlsx(user: AuthUser, orgId: string, period: string, mp?: string) {
    const row = await this.row(user, orgId, period, mp === 'AMAZON' ? 'AMAZON' : 'FLIPKART');
    if (!row || row.status !== 'DONE' || !row.lines) throw new NotFoundException('No Flipkart profit report for this month');
    const v = await this.compute(orgId, row.periodMonth, row.lines as unknown as StoredLine[]);
    const tmp = (row.meta as { provisional?: { generatedOn: string; finalOn: string } } | null)?.provisional;
    return { fileName: `SOLLUNA-Flipkart-${period}-orders-PL${tmp ? '-TEMPORARY' : ''}.xlsx`, buf: this.workbook(`Flipkart | ${monthName(period)} orders`, `Orders dated in ${monthName(period)}${tmp ? tempNote([{ period, ...tmp }]) : ''}`, v) };
  }

  /** Excel download of the period / marketplace the client picked. */
  async rangeXlsx(user: AuthUser, orgId: string, q: unknown) {
    const r = await this.range(user, orgId, q);
    if (r.status !== 'DONE') throw new NotFoundException('No profit report for this period');
    const v = await this.collect(user, orgId, r.from, r.to, r.mp);
    return { fileName: `SOLLUNA-${r.mp === 'ALL' ? 'Amazon-Flipkart' : r.mp === 'AMAZON' ? 'Amazon' : 'Flipkart'}-${r.from}-to-${r.to}-PL.xlsx`, buf: this.workbook(`${MP_LABEL[r.mp]} | ${r.label}`, `Orders dated ${r.label}${v.meta.provisional ? tempNote(v.meta.provisional) : ''}`, v) };
  }

  /** Summary, items, SKUs, every order line, purchase cost list. */
  private workbook(title: string, scope: string, v: { lines: PlLine[]; summary: ReturnType<typeof summarize>; items: ReturnType<typeof byItem>; skus: ReturnType<typeof bySku> }) {
    const s = v.summary; const f = s.funnel; const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
    const summary = [
      [`SOLLUNA – ${title}`, null, null, null],
      [`${scope}. Sources: marketplace Orders report + Settlement reports. Amounts in ₹ including GST.`],
      [],
      ['ORDERS', 'Orders', 'Units', '% of orders'],
      ['All orders', f.overall.orders, f.overall.units, 100],
      ['Delivered', f.delivered.orders, f.delivered.units, pct(f.delivered.orders, f.overall.orders)],
      ['   Kept (not returned)', f.notReturned.orders, f.notReturned.units, pct(f.notReturned.orders, f.overall.orders)],
      ['   Customer returns', f.returned.orders, f.returned.units, pct(f.returned.orders, f.overall.orders)],
      ['   Return requested', f.returnRequested.orders, f.returnRequested.units, pct(f.returnRequested.orders, f.overall.orders)],
      ['Not delivered', f.undelivered.orders, f.undelivered.units, pct(f.undelivered.orders, f.overall.orders)],
      ['   Courier return – received back', f.courierReceived.orders, f.courierReceived.units, pct(f.courierReceived.orders, f.overall.orders)],
      ['   Courier return – in transit', f.courierInTransit.orders, f.courierInTransit.units, pct(f.courierInTransit.orders, f.overall.orders)],
      ['   Cancelled', f.cancelled.orders, f.cancelled.units, pct(f.cancelled.orders, f.overall.orders)],
      ['   Rejected', f.rejected.orders, f.rejected.units, pct(f.rejected.orders, f.overall.orders)],
      ['   Ready to ship', f.readyToShip.orders, f.readyToShip.units, pct(f.readyToShip.orders, f.overall.orders)],
      [],
      ['SETTLEMENT', 'Amount (₹)'],
      ['Gross sale', s.settlement.grossSale], ['   Sale (after offers and add-ons)', s.settlement.sale], ['   Offer amount', s.settlement.offer], ['   Customer add-ons', s.settlement.addons], ['   Protection fund (SPF)', s.settlement.spf],
      ['Refunds, cancellations and fees', s.settlement.deductions], ['   Marketplace fee', s.settlement.fee], ['   Taxes (TCS + TDS + GST on fees)', s.settlement.taxes], ['   Refunds (cancellations and returns)', s.settlement.refund],
      ['   My share of offers (information)', s.settlement.myShare],
      ['Total order settlements', s.settlement.total],
      [],
      ['PROFIT', 'Amount (₹)'],
      ['Total order settlements', s.profit.settlement], ['Purchase cost (net units × item cost)', -s.profit.purchase], ['Profit before ads', s.profit.profit], ['Profit % on purchase', s.profit.profitPctOnPurchase],
      [],
      [`Pending settlement: ${s.pending.items} order item(s) not settled yet — counted in orders, not in amounts.`],
      ...(s.missingCost.length ? [[`Purchase cost missing for: ${s.missingCost.join(', ')} — profit for these items is not counted.`]] : []),
    ];
    const items = [['Item', 'Gross units', 'Returned / cancelled', 'Net units', 'Cost per unit', 'Purchase amount', 'Sale amount (bank settlement)', 'Profit'],
      ...v.items.map((i) => [i.item, i.grossUnits, i.returnedUnits, i.netUnits, i.unitCost, i.purchase, i.sale, i.profit]),
      ['TOTAL', v.items.reduce((a, i) => a + i.grossUnits, 0), v.items.reduce((a, i) => a + i.returnedUnits, 0), v.items.reduce((a, i) => a + i.netUnits, 0), null, s.profit.purchase, s.profit.settlement, s.profit.profit]];
    const skus = [['SKU', 'Item', 'Pack qty', 'Gross qty (packs)', 'Gross units (item)', 'Returned / cancelled', 'Net units', 'Purchase amount', 'Sale amount (bank settlement)', 'Profit', 'Note'],
      ...v.skus.map((x) => [x.sku, x.item, x.packQty, x.grossQty, x.grossUnits, x.returnedUnits, x.netUnits, x.purchase, x.sale, x.profit, x.note])];
    const L = (l: PlLine) => [l.orderItemId, l.orderId, l.orderDate, l.status, l.delivered ? 'Y' : 'N', l.returnType ?? '', l.sku, l.item, l.packQty, l.qty, l.itemUnits, l.settled ? 'Y' : 'N', l.grossUnits, l.returnedUnits, l.netUnits, l.sale, l.offer, l.myShare, l.addons, l.spf, l.fee, l.taxes, l.refund, l.bank, l.unitCost, l.purchase, l.profit, l.bucket];
    const orders = [['Order item ID', 'Order ID', 'Order date', 'Status', 'Delivered', 'Return type', 'SKU', 'Item', 'Pack qty', 'Qty', 'Item units', 'Settled', 'Gross units', 'Returned / cancelled', 'Net units', 'Sale', 'Offer', 'My share (info)', 'Customer add-ons', 'SPF', 'Marketplace fee', 'Taxes', 'Refund', 'Bank settlement', 'Unit cost', 'Purchase', 'Profit', 'Bucket'], ...v.lines.map(L)];
    const costList = [['Item', 'Cost per single unit (₹)'], ...v.items.map((i) => [i.item, i.unitCost])];
    return writeXlsx([
      { name: 'Summary', rows: summary, widths: [46, 16, 12, 12], boldRows: [0, 3, 16, 29], moneyCols: [1] },
      { name: 'Item-wise', rows: items, widths: [30, 12, 18, 10, 13, 16, 26, 14], boldRows: [0, items.length - 1], moneyCols: [4, 5, 6, 7] },
      { name: 'SKU-wise', rows: skus, widths: [34, 28, 9, 16, 16, 18, 10, 16, 26, 14, 30], moneyCols: [7, 8, 9] },
      { name: 'Orders', rows: orders, widths: [22, 24, 12, 18, 9, 16, 30, 26, 8, 6, 10, 8, 11, 18, 10, 10, 9, 14, 15, 8, 14, 10, 10, 15, 10, 11, 11, 26], moneyCols: [15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26] },
      { name: 'Purchase cost', rows: costList, widths: [32, 22], moneyCols: [1] },
    ]);
  }
}
