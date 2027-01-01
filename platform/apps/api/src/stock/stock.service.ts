import { budgetPlan } from './stock-budget';
import { daysLeft, fastDaysLeft, MIN_LEAD_DAYS, recommendedAlert, refillOffer, sellWarning, showTip } from './stock-days';
import { readXlsx } from '../reports/xlsx';
import { GAP_MS, gapFiles, readFrom, returnDays, shippedSince } from './catch-up';
import { INSIGHT_DAYS, insightText, returnInsights } from './return-insights';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { Page, Route } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { AccessService } from '../common/access.service';
import { parse } from '../common/zod';
import { DispatcherService } from '../connectors/dispatcher.service';
import { EntitlementsService } from '../features/entitlements.service';
import { PortalBotService } from '../portal/portal-bot.service';
import { skuKey, suggestItem, type StoredLine } from '../reports/flipkart-orders-pl';
import type { AuthUser } from '../auth/auth.types';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { StorageService } from '../documents/storage.service';
import { writeXlsx } from '../reports/xlsx-writer';
import { createHash } from 'node:crypto';
import { pace } from '../common/pace';

/**
 * Stock (owner, 11 Dec 2026). Items come from the client's order files (P&L SKU → item mapping). The client enters the
 * opening stock once. Every day the bot balances it:
 *  • 1 PM IST: Flipkart Orders → To Dispatch, every order item there is taken out (once per order item).
 *  • 4 PM and 9 PM IST: Flipkart Returns → Important for today → Handed Over, every returned item is added back (once per return).
 *  • With the returns check: Orders → Cancellations. An order taken out at 1 PM and cancelled before it left the seller is added back
 *    (once per order item). Cancelled orders already on the way come back as returns and are added there, never twice.
 * The browser only reads these pages; nothing is clicked that changes an order or a return.
 */
const ORDERS_URL = 'https://seller.flipkart.com/index.html#dashboard/active-orders?query=%7B%22activeShipmentTile%22%3A%22pendingToDispatch%22%7D';
const RETURNS_URL = 'https://seller.flipkart.com/index.html#dashboard/returnsV2?tab=important_for_today&state=delivered';
export const KIND_RUN = 'FLIPKART_STOCK';
/** The client says a return is with them although the bot did not see it (0 units, never stock; missing-returns.service.ts). */
export const SEEN_KIND = 'RETURN_SEEN';
const itemKey = (s: string) => s.toUpperCase().replace(/\s+/g, ' ').trim();
const istNow = (d = new Date()) => new Date(d.getTime() + 330 * 60_000);
const istDay = (d = new Date()) => istNow(d).toISOString().slice(0, 10);

export interface ReturnInfo { orderId: string; tracking: string; returnId: string; type: string; reason: string; subReason: string; title: string; qty: number }
export interface StockLine { ref: string; sku: string; qty: number; orderId?: string; note?: string; at?: string; ret?: ReturnInfo; /** when it really happened, for a move entered later */ movedAt?: Date }
type Kind = 'ORDER_OUT' | 'RETURN_IN';
type What = 'orders' | 'returns' | 'cancelled';
const CANCEL_URL = 'https://seller.flipkart.com/index.html#dashboard/cancelled_orders';
export interface CancelLine extends StockLine { status: string; reason: string }
/** Orders → Cancellations: one line per cancelled order item, newest first. */
export function parseCancelled(json: unknown): CancelLine[] {
  const items = (json as { items?: { orderItems?: Record<string, unknown>[] }[] } | null)?.items ?? [];
  return items.flatMap((x) => x.orderItems ?? []).filter((r) => r.orderItemId && r.sku).map((r) => ({
    ref: String(r.orderItemId), sku: String(r.sku), qty: Number(r.quantity ?? 1) || 1, orderId: String(r.orderId ?? ''), at: `cancelled=${String(r.cancellationDate ?? '')}`,
    status: String(r.status ?? ''), reason: String(r.cancelSubReason || r.cancelReason || ''),
  }));
}

/**
 * Flipkart's "Order ID" shipment list: each shipment has shipmentOrderItems (order item ID + quantity) and, next to them,
 * shipmentContents.shipmentGroupSpecs (listing → product SKU). Items and specs are paired in order; one spec covers all.
 */
export function parseShipments(json: unknown): StockLine[] {
  const out: StockLine[] = [];
  const walk = (o: unknown) => {
    if (Array.isArray(o)) { for (const x of o) walk(x); return; }
    if (!o || typeof o !== 'object') return;
    const r = o as Record<string, unknown>;
    if (Array.isArray(r.shipmentOrderItems)) {
      const specs = (((r.shipmentContents as { shipmentGroupSpecs?: unknown[] } | undefined)?.shipmentGroupSpecs ?? []) as { listing?: { product?: { sku?: string } } }[])
        .map((x) => x.listing?.product?.sku ?? '').filter(Boolean);
      (r.shipmentOrderItems as Record<string, unknown>[]).forEach((it, i) => {
        const id = String(it.orderItemId ?? '');
        const sku = specs[i] ?? specs[0] ?? '';
        if (id && sku) out.push({ ref: id, sku, qty: Number(it.quantity ?? 1) || 1, orderId: String(it.orderId ?? r.orderId ?? '') });
      });
      return;
    }
    for (const v of Object.values(r)) walk(v);
  };
  walk(json);
  const seen = new Set<string>();
  return out.filter((l) => (seen.has(l.ref) ? false : (seen.add(l.ref), true)));
}

/** Returns handed over to the seller: one line per returned order item. */
export function parseReturns(json: unknown): StockLine[] {
  const list = (json as { data?: { response?: { return_item_list?: unknown[] } } })?.data?.response?.return_item_list ?? [];
  const out: StockLine[] = [];
  for (const r of list as Record<string, unknown>[]) {
    const tracking = (r.tracking_id as { trackingId?: string } | undefined)?.trackingId ?? '';
    // When it reached the seller (Handed Over / delivered date), whatever Flipkart names that field.
    const m = /"([A-Za-z_]*(?:deliver|handover|handed|completed|received)[A-Za-z_]*)"\s*:\s*"?([0-9][0-9T:.\- +Z]{7,})/i.exec(JSON.stringify(r));
    const at = m ? `${m[1]}=${m[2]}` : undefined;
    const rid = typeof r.return_id === 'string' || typeof r.return_id === 'number' ? String(r.return_id) : ((r.return_type as { returnId?: string } | undefined)?.returnId ?? '');
    for (const p of (r.product as Record<string, unknown>[] | undefined) ?? []) {
      const oi = String(p.order_item_id ?? '');
      const sku = String(p.sku ?? '');
      if (!oi || !sku) continue;
      const qty = Number(p.quantity ?? 1) || 1;
      const ret: ReturnInfo = { orderId: String(p.order_id ?? ''), tracking, returnId: rid, type: String((r.return_type as { returnType?: string } | undefined)?.returnType ?? ''), reason: String(p.reason ?? ''), subReason: String(p.sub_reason ?? ''), title: String(p.title ?? '').slice(0, 200), qty };
      out.push({ ref: `${rid || tracking}:${oi}`, sku, qty, orderId: ret.orderId, note: tracking ? `tracking ${tracking}` : undefined, at: at !== undefined ? String(at) : undefined, ret });
    }
  }
  return out;
}

const OpeningInput = z.object({ items: z.array(z.object({ item: z.string().min(1).max(120), opening: z.number().int().min(0).max(10_000_000) })).min(1).max(1000) });
const AddInput = z.object({ item: z.string().min(1).max(120) });
const ItemPatch = z.object({ lowAt: z.number().int().min(0).max(1_000_000).optional(), rate: z.number().min(0).max(10_000_000).optional(), tip: z.enum(['USE', 'CLOSE']).optional() });
const SettingInput = z.object({ leadDays: z.number().int().min(MIN_LEAD_DAYS, `Use ${MIN_LEAD_DAYS} days or more`).max(90) });
/** Manual stock change (owner, 11 Dec 2026). Inward: purchase / other. Outward: fake or damaged / used or other sale. */
export const ADJUST_REASONS = { PURCHASE: { dir: 1, label: 'Purchase' }, OTHER_IN: { dir: 1, label: 'Other inward' }, DAMAGED: { dir: -1, label: 'Fake or damaged' }, USED_OR_SALE: { dir: -1, label: 'Used or other sale' } } as const;
const AdjustInput = z.object({
  item: z.string().min(1).max(120), qty: z.number().int().min(1).max(1_000_000),
  reason: z.enum(['PURCHASE', 'OTHER_IN', 'DAMAGED', 'USED_OR_SALE']),
  price: z.number().min(0).max(10_000_000).optional(), // ₹ per unit
  note: z.string().trim().max(300).optional(),
}).refine((d) => !['OTHER_IN', 'USED_OR_SALE'].includes(d.reason) || (d.note ?? '').length >= 2, { message: 'Write the reason', path: ['note'] });

@Injectable()
export class StockService implements OnModuleInit {
  private readonly log = new Logger('Stock');
  private busy = false;
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly access: AccessService,
    private readonly dispatch: DispatcherService, private readonly ent: EntitlementsService, private readonly bot: PortalBotService,
    private readonly agent: ManagerAgentService, private readonly storage: StorageService,
  ) {}

  onModuleInit() {
    // Owner chat skills (every manager): stock status and update now.
    this.agent.ownerActions.set('stock_status', async (orgId) => {
      if (!(await this.included(orgId))) return 'Stock tracking is not in this client\'s plan (Growth and Premium).';
      const items = await this.db.stockItem.findMany({ where: { organizationId: orgId }, orderBy: { item: 'asc' } });
      const runs = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: KIND_RUN }, orderBy: { createdAt: 'desc' }, take: 4, select: { status: true, error: true, input: true, updatedAt: true } });
      if (!items.length) return 'No stock items yet; they appear when the client opens Stock (taken from the order files).';
      const pace = await this.pace(orgId), { shown, leadDays } = await this.tips(orgId);
      const days = (i: { item: string; balance: number }) => { const d = daysLeft(i.balance, pace.monthly.get(i.item) ?? 0); return d === null ? 'no recent sale' : `about ${d} days left`; };
      const lines = items.map((i) => i.openingSetAt ? `${i.item}: ${i.balance}, ${days(i)} (opening ${i.opening}, alert at ${i.lowAt}${shown.has(i.id) ? `, recommended alert ${shown.get(i.id)}` : ''})${i.balance <= i.lowAt ? ' LOW' : ''}` : `${i.item}: opening stock not entered`);
      const r = runs.map((x) => `${(x.input as { what?: string }).what} ${x.status} ${x.updatedAt.toISOString().slice(0, 16)}${x.error ? `: ${x.error}` : ` (${(x.input as { applied?: number }).applied ?? 0} new)`}`);
      return `${lines.join('\n')}\nDays left use the average sale of ${pace.periods.join(' + ') || 'no month yet'}; new stock arrives in ${leadDays} days.\nLast runs: ${r.join('; ') || 'none'}`;
    });
    this.agent.ownerActions.set('return_reasons', async (orgId) => ((await this.included(orgId)) ? insightText(await this.insights(orgId)) : 'Returns tracking is not in this client\'s plan (Growth and Premium).'));
    this.agent.ownerActions.set('sales_history', (orgId) => this.salesHistory(orgId));
    this.agent.ownerActions.set('stock_forecast', (orgId, input) => { const i = input as { months?: number; budget_inr?: number }; return this.forecastText(orgId, Number(i?.months ?? 1), i?.budget_inr); });
    this.agent.stockForecast = (orgId, months, budget) => this.forecastText(orgId, months, budget);
    this.agent.stockForecastFile = (orgId, months, visibility, budget) => this.forecastFile(orgId, months, visibility, budget);
    this.agent.ownerActions.set('stock_update_now', async (orgId, input) => {
      const what = (input as { what?: string })?.what === 'returns' ? 'returns' : 'orders';
      if (!(await this.included(orgId))) return 'Stock tracking is not in this client\'s plan.';
      if (!this.bot.configured) return 'Portal bot is not configured.';
      try { const r = await this.run(orgId, what, `owner-${Date.now()}`); return `Done: ${r.found} ${what === 'orders' ? 'order item(s) to dispatch' : 'return(s) handed over'} found, ${r.applied} new stock change(s).`; }
      catch (e) { return `Failed: ${(e as Error).message}`; }
    });
    this.agent.ownerActions.set('after_stock_gap', (orgId, input) => this.catchUp(orgId, input as { since: string; documentIds: string[] }));
    if (process.env.STOCK_BOT !== 'off') pace.every(5 * 60_000, () => this.tick().catch((e) => this.log.warn(`stock tick: ${(e as Error).message}`)));
  }

  /** Rate per unit (the Stock tab's Rate column): the latest of the P&L purchase cost and the last Purchase adjustment price. */
  private async rates(orgId: string) {
    const rates = new Map<string, { paise: number; at: number }>();
    const put = (item: string, paise: number, at: Date) => { const k = itemKey(item); const c = rates.get(k); if (!c || at.getTime() >= c.at) rates.set(k, { paise, at: at.getTime() }); };
    for (const c of await this.db.productCost.findMany({ where: { organizationId: orgId, effectiveFrom: { lte: new Date() } }, select: { sku: true, costPaise: true, effectiveFrom: true } })) put(c.sku, c.costPaise, c.effectiveFrom);
    for (const m of await this.db.stockMove.findMany({ where: { organizationId: orgId, reason: 'PURCHASE', pricePaise: { not: null } }, select: { item: true, pricePaise: true, at: true } })) put(m.item, m.pricePaise!, m.at);
    return rates;
  }

  /**
   * Next month's stock requirement (owner, 12 Dec 2026): units sold (delivered, not returned or cancelled) in the latest
   * finished P&L month, Flipkart + Amazon, per item; need for next month = that, to buy = need − in stock.
   */
  /**
   * Next month's stock requirement (owner, 12 Dec 2026): units sold (delivered, not returned or cancelled) per item,
   * Flipkart + Amazon, averaged over the last `months` P&L months (latest report per marketplace and month, temporary
   * ones included); need next month = that average (rounded up), to buy = need − in stock, amount = to buy × Stock rate.
   */
  /** Month by month sales from the saved P&L months (latest report per marketplace and month), for "why did sales drop". */
  async salesHistory(orgId: string): Promise<string> {
    const rows = await this.db.ordersPl.findMany({ where: { organizationId: orgId, status: 'DONE' }, orderBy: { createdAt: 'desc' }, select: { marketplace: true, periodMonth: true, lines: true, meta: true } });
    const latest = new Map<string, (typeof rows)[number]>();
    for (const r of rows) { const k = `${r.marketplace}:${r.periodMonth.toISOString().slice(0, 7)}`; if (!latest.has(k)) latest.set(k, r); }
    if (!latest.size) return 'No P&L months are saved for this client yet. Build them first with build_pl_report.';
    const map = await this.mapping(orgId);
    const out: string[] = ['Sales by month (from the saved P&L reports; units are single pieces; "kept" = delivered and not returned):'];
    for (const r of [...latest.values()].sort((a, b) => a.periodMonth.getTime() - b.periodMonth.getTime())) {
      const lines = (r.lines as StoredLine[] | null) ?? [];
      const orders = new Set(lines.map((l) => l.oid)).size;
      let units = 0, kept = 0, returned = 0, cancelled = 0, sale = 0, fees = 0;
      const byItem = new Map<string, number>();
      for (const l of lines) {
        const pcs = l.q * (map(l.sku).packQty || 1);
        units += pcs; sale += l.sale ?? 0; fees += l.fee ?? 0;
        if (l.st === 'CANCELLED') cancelled += pcs;
        else if (['RETURNED', 'RETURN_REQUESTED'].includes(l.st)) returned += pcs;
        else if (l.del) { kept += pcs; const it = itemKey(map(l.sku).item) || l.sku; byItem.set(it, (byItem.get(it) ?? 0) + pcs); }
      }
      const top = [...byItem.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([i, q]) => `${i} ${q}`).join(', ');
      const temp = (r.meta as { provisional?: unknown } | null)?.provisional ? ' (temporary)' : '';
      out.push(`${r.periodMonth.toISOString().slice(0, 7)} ${r.marketplace}${temp}: ${orders} orders, ${units} units, kept ${kept}, returned ${returned} (${units ? Math.round((returned / units) * 100) : 0}%), cancelled ${cancelled}, gross sale Rs ${Math.round(sale).toLocaleString('en-IN')}, Flipkart fees Rs ${Math.round(Math.abs(fees)).toLocaleString('en-IN')}. Top kept items: ${top || '-'}`);
    }
    return out.join('\n');
  }

  async forecast(orgId: string, months = 1) {
    const n = Math.min(Math.max(Math.round(months) || 1, 1), 6);
    const rows = await this.db.ordersPl.findMany({ where: { organizationId: orgId, status: 'DONE' }, orderBy: { createdAt: 'desc' }, select: { marketplace: true, periodMonth: true, lines: true, meta: true } });
    const latest = new Map<string, typeof rows[number]>();
    for (const r of rows) { const k = `${r.marketplace}:${r.periodMonth.toISOString()}`; if (!latest.has(k)) latest.set(k, r); }
    const periods = [...new Set([...latest.values()].map((r) => r.periodMonth.toISOString().slice(0, 7)))].sort().reverse().slice(0, n);
    if (!periods.length) return null;
    const used = [...latest.values()].filter((r) => periods.includes(r.periodMonth.toISOString().slice(0, 7)));
    const map = await this.mapping(orgId);
    const sold = new Map<string, number>();
    let unmapped = 0;
    for (const p of used) for (const l of ((p.lines as StoredLine[] | null) ?? [])) {
      if (!l.del || !l.sku || ['RETURNED', 'CANCELLED', 'RETURN_REQUESTED'].includes(l.st)) continue;
      const m = map(l.sku);
      const item = itemKey(m.item);
      if (!item) { unmapped += l.q; continue; }
      sold.set(item, (sold.get(item) ?? 0) + l.q * (m.packQty || 1));
    }
    const stock = new Map((await this.db.stockItem.findMany({ where: { organizationId: orgId } })).map((i) => [i.item, i]));
    const rates = await this.rates(orgId);
    const items = [...new Set([...sold.keys(), ...stock.keys()])].map((item) => {
      const s = stock.get(item);
      const avg = (sold.get(item) ?? 0) / periods.length;
      const need = Math.ceil(avg);
      const inStock = s?.openingSetAt ? s.balance : null;
      const toBuy = inStock === null ? null : Math.max(0, need - inStock);
      const rate = rates.has(item) ? rates.get(item)!.paise / 100 : null;
      return { item, avgSold: Math.round(avg * 10) / 10, need, inStock, toBuy, rate, cost: toBuy !== null && rate !== null ? toBuy * rate : null };
    }).sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || (b.toBuy ?? b.need) - (a.toBuy ?? a.need));
    const temporary = used.filter((r) => (r.meta as { provisional?: unknown } | null)?.provisional).map((r) => r.periodMonth.toISOString().slice(0, 7));
    return { periods: [...periods].reverse(), marketplaces: [...new Set(used.map((p) => p.marketplace))], rows: items, unmapped, temporary };
  }
  /** What to buy with a fixed amount (owner, 23 Dec 2026): the last months' kept units plus the pace of the orders since stock tracking started. */
  async budget(orgId: string, months: number, budget: number) {
    const n = Math.min(Math.max(Math.round(months) || 2, 2), 6);
    const rows = await this.db.ordersPl.findMany({ where: { organizationId: orgId, status: 'DONE' }, orderBy: { createdAt: 'desc' }, select: { marketplace: true, periodMonth: true, lines: true, meta: true } });
    const latest = new Map<string, (typeof rows)[number]>();
    for (const r of rows) { const k = `${r.marketplace}:${r.periodMonth.toISOString()}`; if (!latest.has(k)) latest.set(k, r); }
    const per = (r: (typeof rows)[number]) => r.periodMonth.toISOString().slice(0, 7);
    const periods = [...new Set([...latest.values()].map(per))].sort().slice(-n);
    if (!periods.length) return null;
    const used = [...latest.values()].filter((r) => periods.includes(per(r)));
    const map = await this.mapping(orgId);
    const kept = new Map<string, number[]>(), all = new Map<string, number>();
    for (const p of used) for (const l of ((p.lines as StoredLine[] | null) ?? [])) {
      const m = map(l.sku), item = itemKey(m.item);
      if (!item) continue;
      const pcs = l.q * (m.packQty || 1);
      if (l.st !== 'CANCELLED') all.set(item, (all.get(item) ?? 0) + pcs);
      if (!l.del || ['RETURNED', 'CANCELLED', 'RETURN_REQUESTED'].includes(l.st)) continue;
      const a = kept.get(item) ?? periods.map(() => 0);
      a[periods.indexOf(per(p))] += pcs; kept.set(item, a);
    }
    const outs = await this.db.stockMove.findMany({ where: { organizationId: orgId, kind: 'ORDER_OUT', at: { gte: new Date(Date.now() - 30 * 86_400_000) } }, select: { item: true, units: true, at: true }, orderBy: { at: 'asc' } });
    const tracked = outs.length ? Math.round((outs[outs.length - 1].at.getTime() - outs[0].at.getTime()) / 86_400_000) + 1 : 0;
    const out = new Map<string, number>();
    for (const o of outs) out.set(o.item, (out.get(o.item) ?? 0) - o.units);
    const rates = await this.rates(orgId);
    const stock = await this.db.stockItem.findMany({ where: { organizationId: orgId } });
    const known = new Set(stock.map((s) => s.item));
    const items = [...stock.map((s) => ({ item: s.item, inStock: s.openingSetAt ? s.balance : null })), ...[...kept.keys()].filter((i) => !known.has(i)).map((item) => ({ item, inStock: null }))].map((s) => {
      const k = kept.get(s.item) ?? periods.map(() => 0), sent = all.get(s.item) ?? 0;
      // Part of what is sent comes back; the P&L months say how much.
      const share = sent ? k.reduce((a, b) => a + b, 0) / sent : 1;
      return { ...s, months: k, recent: tracked >= 7 ? ((out.get(s.item) ?? 0) / tracked) * 30 * share : null, rate: rates.has(s.item) ? rates.get(s.item)!.paise / 100 : null };
    });
    return { periods, tracked, since: outs[0]?.at ?? null, budget, ...budgetPlan(items, budget) };
  }

  /** The same estimate as an Excel file (owner, 12 Dec 2026: list-type data also goes as Excel). */
  async forecastFile(orgId: string, months: number, visibility: 'CLIENT' | 'INTERNAL', budget?: number) {
    const mon = (p: string) => new Date(`${p}-01T00:00:00Z`).toLocaleString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });
    if (budget) {
      const b = await this.budget(orgId, months, budget);
      if (!b) return null;
      const buy = b.rows.filter((r) => r.buy > 0);
      const x = writeXlsx([{ name: 'Purchase plan', widths: [30, 16, 12, 12, 12, 14, 16], moneyCols: [4, 5], boldRows: [0, 2, buy.length + 3], rows: [
        [`Purchase plan for a budget of Rs ${budget.toLocaleString('en-IN')} (${b.periods.map(mon).join(' + ')} sales${b.tracked >= 7 ? ' and current orders' : ''})`],
        [],
        ['Item', 'Sells per month', 'In stock', 'Buy', 'Rate (Rs)', 'Amount (Rs)', 'Lasts (days)'],
        ...buy.map((r) => [r.item, r.monthly, r.inStock, r.buy, r.rate, Math.round(r.cost * 100) / 100, r.days]),
        ['Total', '', '', '', '', Math.round(b.spent * 100) / 100, ''],
      ] }]);
      return this.saveSheet(orgId, x, `Purchase plan (Rs ${budget.toLocaleString('en-IN')})`, `purchase-plan-${budget}`, visibility);
    }
    const f = await this.forecast(orgId, months);
    if (!f) return null;
    const shown = f.rows.filter((r) => r.need > 0 || (r.inStock ?? 0) > 0);
    const total = shown.reduce((a, r) => a + (r.cost ?? 0), 0);
    const basis = f.periods.map(mon).join(' + ');
    const xls = writeXlsx([{ name: 'Stock estimate', widths: [30, 16, 14, 12, 12, 12, 14], moneyCols: [5, 6], boldRows: [0, 1, 3, shown.length + 4], rows: [
      [`Next month stock estimate (${f.periods.length > 1 ? 'average of ' : ''}${basis} sales, ${f.marketplaces.join(' + ')}, delivered units only)`],
      [f.temporary.length ? `${f.temporary.map(mon).join(', ')} is from the temporary P&L; final numbers on the 20th.` : 'Rate = Stock tab rate (purchase cost per unit).'],
      [],
      ['Item', 'Sold per month', 'Need next month', 'In stock', 'To buy', 'Rate (Rs)', 'Amount (Rs)'],
      ...shown.map((r) => [r.item, r.avgSold, r.need, r.inStock ?? '', r.toBuy ?? '', r.rate ?? '', r.cost === null ? '' : Math.round(r.cost * 100) / 100]),
      ['Total', '', '', '', '', '', Math.round(total * 100) / 100],
    ] }]);
    return this.saveSheet(orgId, xls, `Stock estimate (${basis})`, `stock-estimate-${f.periods.join('_')}`, visibility);
  }
  private async saveSheet(orgId: string, xls: Buffer, title: string, name: string, visibility: 'CLIENT' | 'INTERNAL') {
    const fileName = `${name}-${new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)}.xlsx`;
    const doc = await this.db.$transaction(async (tx) => tx.document.create({ data: { organizationId: orgId, kind: 'REPORT', title, fileName, visibility, fileKey: await this.storage.put(xls, tx), sha256: createHash('sha256').update(xls).digest('hex'), mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', sizeBytes: xls.length, uploadedById: 'portal-bot' } }));
    return { id: doc.id, fileName: doc.fileName, mimeType: doc.mimeType };
  }

  async plan(user: AuthUser, orgIdParam: string, budget: number, months: number) {
    const orgId = await this.orgFor(user, orgIdParam);
    if (!(budget > 0)) throw new BadRequestException('Give a budget in rupees');
    return { text: await this.forecastText(orgId, months, budget) };
  }

  private async budgetText(orgId: string, months: number, budget: number) {
    const b = await this.budget(orgId, months, budget);
    if (!b) return 'No P&L month yet, so there is no sales data to plan a purchase from.';
    const mon = (p: string) => new Date(`${p}-01T00:00:00Z`).toLocaleString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });
    const inr = (x: number) => `Rs ${x.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
    const buy = b.rows.filter((r) => r.buy > 0), enough = b.rows.filter((r) => !r.buy).map((r) => `${r.item} (${r.inStock} left, about ${r.days} days)`);
    const check = buy.filter((r) => r.noRecent).map((r) => r.item);
    const why = (w: string) => b.skipped.filter((s) => s.why === w).map((s) => s.item).join(', ');
    const since = b.since?.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
    return [`Next month stock estimate for your budget of ${inr(budget)} (${b.periods.map(mon).join(' + ')} sales${b.tracked >= 7 ? ` and orders since ${since}` : ''}; newer sales count more)`, '',
      ...buy.map((r, i) => `${i + 1}. ${r.item}: buy ${r.buy} x Rs ${r.rate} = ${inr(r.cost)} (sells about ${r.monthly}/month, in stock ${r.inStock})`), '',
      `Total: ${inr(b.spent)} of ${inr(budget)}. With this, each of these items lasts about ${b.days} days.`,
      b.capped ? `The rest, ${inr(b.left)}, is better kept: more would be over 3 months of stock.` : '',
      check.length ? `Check first: no Flipkart order since ${since} for ${check.join(', ')}. See that the listing is live and in stock on Flipkart before buying.` : '',
      enough.length ? `Do not buy now, enough in stock: ${enough.join(', ')}.` : '',
      why('NO_SALE') ? `Do not buy, no sale in ${mon(b.periods[b.periods.length - 1])} or now: ${why('NO_SALE')}.` : '',
      why('NO_RATE') ? `Rate missing in the Stock tab, not planned: ${why('NO_RATE')}.` : '',
      why('NO_STOCK') ? `Stock not entered in the Stock tab, not planned: ${why('NO_STOCK')}.` : ''].filter((l, i, a) => l !== '' || (a[i - 1] ?? '') !== '').join('\n').trim();
  }

  async forecastText(orgId: string, months = 1, budget?: number) {
    if (!(await this.included(orgId))) return 'Stock planning is not in this client\'s plan (Growth and Premium).';
    if (budget && budget > 0) return this.budgetText(orgId, months, budget);
    const f = await this.forecast(orgId, months);
    if (!f) return 'No P&L month yet, so there is no sales data to estimate from.';
    const mon = (p: string) => new Date(`${p}-01T00:00:00Z`).toLocaleString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });
    const inr = (x: number) => `Rs ${x.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
    const shown = f.rows.filter((r) => r.need > 0 || (r.inStock ?? 0) > 0);
    const basis = f.periods.length > 1 ? `average of ${f.periods.map(mon).join(' + ')}` : mon(f.periods[0]);
    const body = shown.map((r, i) => `${i + 1}. ${r.item}: sold ${r.avgSold}/month, need ${r.need}, in stock ${r.inStock ?? '-'}, buy ${r.toBuy ?? '-'}`
      + (r.toBuy ? (r.rate !== null ? ` x ${inr(r.rate)} = ${inr(r.cost!)}` : ' (rate missing)') : ''));
    const total = shown.reduce((a, r) => a + (r.cost ?? 0), 0);
    const noRate = shown.filter((r) => r.toBuy && r.rate === null).map((r) => r.item);
    return [`Next month stock estimate (${basis} sales, ${f.marketplaces.join(' + ')}, delivered units only)`,
      f.temporary.length ? `${f.temporary.map(mon).join(', ')} is from the temporary P&L; final numbers on the 20th.` : '',
      '', ...body, '',
      `Total to buy: about ${inr(total)} at the Stock tab rates${noRate.length ? ` (rate missing, not counted: ${noRate.join(', ')})` : ''}.`,
      f.unmapped ? `${f.unmapped} unit(s) had SKUs not matched to an item and are not counted.` : ''].filter((l, i, a) => l !== '' || (a[i - 1] ?? '') !== '').join('\n').trim();
  }

  private async orgFor(user: AuthUser, orgId?: string) {
    const id = user.type === 'CUSTOMER' ? user.organizationId! : orgId;
    if (!id) throw new BadRequestException('organizationId is required');
    await this.access.assertOrg(user, id);
    return id;
  }
  private async included(orgId: string) { return this.ent.check(await this.ent.context(orgId), 'LOW_STOCK_ALERTS').allowed; }
  private async requireIncluded(orgId: string) { if (!(await this.included(orgId))) throw new ForbiddenException('Stock tracking is part of the Growth and Premium plans'); }

  private async mapping(orgId: string) {
    const rows = await this.db.skuItem.findMany({ where: { organizationId: orgId } });
    const saved = new Map(rows.map((r) => [r.sku, { item: r.item, packQty: r.packQty }]));
    return (sku: string) => saved.get(skuKey(sku)) ?? suggestItem(sku);
  }

  /** Items from the client's order files (P&L) and saved SKU mapping, added once. */
  private async seed(orgId: string) {
    const map = await this.mapping(orgId);
    const items = new Set<string>();
    for (const r of await this.db.skuItem.findMany({ where: { organizationId: orgId }, select: { item: true } })) items.add(itemKey(r.item));
    const pls = await this.db.ordersPl.findMany({ where: { organizationId: orgId, status: 'DONE' }, select: { lines: true }, orderBy: { periodMonth: 'desc' }, take: 6 });
    for (const p of pls) for (const l of ((p.lines as StoredLine[] | null) ?? [])) if (l.sku) items.add(itemKey(map(l.sku).item));
    items.delete('');
    if (items.size) await this.db.stockItem.createMany({ data: [...items].map((item) => ({ organizationId: orgId, item })), skipDuplicates: true });
  }

  async view(user: AuthUser, orgIdParam?: string) {
    const orgId = await this.orgFor(user, orgIdParam);
    const included = await this.included(orgId);
    if (!included) return { included, items: [], moves: [], runs: [] };
    if (!(await this.db.stockItem.count({ where: { organizationId: orgId } }))) await this.seed(orgId);
    const [items, moves, runs, pace, tips] = await Promise.all([
      this.db.stockItem.findMany({ where: { organizationId: orgId }, orderBy: { item: 'asc' } }),
      this.db.stockMove.findMany({ where: { organizationId: orgId, kind: { not: SEEN_KIND } }, orderBy: { at: 'desc' }, take: 1000 }),
      this.db.portalRun.findMany({ where: { organizationId: orgId, kind: KIND_RUN }, orderBy: { createdAt: 'desc' }, take: 6, select: { id: true, status: true, error: true, input: true, createdAt: true, updatedAt: true } }),
      this.pace(orgId), this.tips(orgId),
    ]);
    const rates = await this.rates(orgId);
    return {
      included, paceMonths: pace.periods, leadDays: tips.leadDays,
      items: items.map((i) => ({ ...i, low: i.openingSetAt !== null && i.balance <= i.lowAt, rate: rates.has(i.item) ? rates.get(i.item)!.paise / 100 : null, monthly: Math.round(pace.monthly.get(i.item) ?? 0), daysLeft: i.openingSetAt ? daysLeft(i.balance, pace.monthly.get(i.item) ?? 0) : null, tip: tips.shown.get(i.id) ?? null })),
      moves,
      runs: runs.map((r) => ({ id: r.id, status: r.status, error: r.error, what: (r.input as { what?: string }).what, lines: (r.input as { applied?: number }).applied ?? null, at: r.updatedAt })),
    };
  }

  /** Units kept by customers per month and item: average of the latest two P&L months (final, else temporary). Kept in memory until a month or a mapping changes. */
  /** Units sold per month per item (latest two P&L months), for other services (ads plan, 25 Dec 2026). */
  async monthlyPace(orgId: string) { return (await this.pace(orgId)).monthly; }

  private async pace(orgId: string): Promise<{ periods: string[]; monthly: Map<string, number> }> {
    const [rows, names] = await Promise.all([
      this.db.ordersPl.findMany({ where: { organizationId: orgId, status: 'DONE' }, orderBy: { createdAt: 'desc' }, select: { id: true, marketplace: true, periodMonth: true } }),
      this.db.skuItem.findMany({ where: { organizationId: orgId }, select: { sku: true, item: true, packQty: true }, orderBy: { sku: 'asc' } }),
    ]);
    const month = (r: { periodMonth: Date }) => r.periodMonth.toISOString().slice(0, 7);
    const periods = [...new Set(rows.map(month))].sort().slice(-2);
    const latest = new Map<string, string>();
    for (const r of rows) if (periods.includes(month(r)) && !latest.has(`${r.marketplace}:${month(r)}`)) latest.set(`${r.marketplace}:${month(r)}`, r.id);
    const key = JSON.stringify([[...latest.values()], names]);
    const kept = this.paceKept.get(orgId);
    if (kept?.key === key) return kept.value;
    const map = await this.mapping(orgId);
    const sold = new Map<string, number>();
    for (const p of await this.db.ordersPl.findMany({ where: { id: { in: [...latest.values()] } }, select: { lines: true } })) for (const l of ((p.lines as StoredLine[] | null) ?? [])) {
      if (!l.del || !l.sku || ['RETURNED', 'CANCELLED', 'RETURN_REQUESTED'].includes(l.st)) continue;
      const m = map(l.sku), item = itemKey(m.item);
      if (item) sold.set(item, (sold.get(item) ?? 0) + l.q * (m.packQty || 1));
    }
    const value = { periods, monthly: new Map([...sold].map(([i, q]) => [i, q / Math.max(1, periods.length)])) };
    this.paceKept.set(orgId, { key, value });
    return value;
  }
  private readonly paceKept = new Map<string, { key: string; value: { periods: string[]; monthly: Map<string, number> } }>();

  /** Recommended alert level of each item where the client should see one (owner, 23 Dec 2026). It is advice: nothing is set by itself. */
  private async tips(orgId: string) {
    const [pace, items, setting] = await Promise.all([this.pace(orgId), this.db.stockItem.findMany({ where: { organizationId: orgId, openingSetAt: { not: null } } }), this.db.stockSetting.findUnique({ where: { organizationId: orgId } })]);
    const leadDays = setting?.leadDays ?? MIN_LEAD_DAYS;
    const closed = items.filter((i) => i.tipClosedAt);
    const since = closed.length ? await this.db.stockMove.findMany({ where: { organizationId: orgId, counted: true, item: { in: closed.map((i) => i.item) }, at: { gt: new Date(Math.min(...closed.map((i) => i.tipClosedAt!.getTime()))) } }, select: { item: true, units: true, at: true }, orderBy: { at: 'asc' } }) : [];
    const shown = new Map<string, number>();
    for (const i of items) {
      const monthly = pace.monthly.get(i.item) ?? 0, recommended = recommendedAlert(monthly, leadDays);
      const c = i.tipClosedAt ? { value: i.tipClosedValue ?? 0, balance: i.tipClosedBalance ?? i.balance, moves: since.filter((m) => m.item === i.item && m.at > i.tipClosedAt!).map((m) => m.units) } : null;
      if (showTip({ recommended, monthly, lowAt: i.lowAt, balance: i.balance, closed: c })) shown.set(i.id, recommended!);
    }
    return { leadDays, shown };
  }

  async setSetting(user: AuthUser, orgIdParam: string | undefined, input: unknown) {
    const orgId = await this.orgFor(user, orgIdParam);
    await this.requireIncluded(orgId);
    const d = parse(SettingInput, input);
    await this.db.stockSetting.upsert({ where: { organizationId: orgId }, create: { organizationId: orgId, leadDays: d.leadDays }, update: { leadDays: d.leadDays } });
    await this.audit.log({ actor: user, action: 'stock.lead_days', entity: 'Organization', entityId: orgId, organizationId: orgId, after: d });
    return d;
  }

  /** "Use all": every suggestion now shown becomes the item's alert level. */
  async useAllTips(user: AuthUser, orgIdParam?: string) {
    const orgId = await this.orgFor(user, orgIdParam);
    await this.requireIncluded(orgId);
    const { shown } = await this.tips(orgId);
    if (shown.size) await this.db.$transaction([...shown].map(([id, lowAt]) => this.db.stockItem.update({ where: { id }, data: { lowAt, tipClosedAt: null } })));
    await this.audit.log({ actor: user, action: 'stock.tips_used', entity: 'Organization', entityId: orgId, organizationId: orgId, after: Object.fromEntries(shown) });
    return { used: shown.size };
  }

  /** Returns & SPF tab (owner, 22 Dec 2026): every Flipkart return that reached the client, newest first. */
  async returns(user: AuthUser, orgIdParam?: string) {
    const orgId = await this.orgFor(user, orgIdParam);
    const included = await this.included(orgId);
    if (!included) return { included, returns: [], checkedAt: null };
    const [moves, last] = await Promise.all([
      this.db.stockMove.findMany({ where: { organizationId: orgId, kind: 'RETURN_IN' }, orderBy: [{ at: 'desc' }], take: 3000 }),
      this.db.portalRun.findFirst({ where: { organizationId: orgId, kind: KIND_RUN, status: 'DONE', AND: [{ input: { path: ['what'], equals: 'returns' } }, { input: { path: ['dry'], equals: false } }] }, orderBy: { createdAt: 'desc' }, select: { updatedAt: true } }),
    ]);
    return {
      included,
      checkedAt: last?.updatedAt ?? null,
      returns: moves.map((m) => {
        const i = (m.returnInfo as unknown as ReturnInfo | null) ?? null;
        return {
          id: m.id, item: m.item, sku: m.sku, units: m.units, arrivedAt: m.arrivedAt ?? m.at, exactTime: m.arrivedAt !== null,
          orderId: i?.orderId || /order (\S+)/.exec(m.note ?? '')?.[1] || '', tracking: i?.tracking || /tracking (\S+)/.exec(m.note ?? '')?.[1] || '',
          type: i?.type ?? '', reason: i?.reason ?? '', subReason: i?.subReason ?? '', title: i?.title ?? '',
        };
      }).sort((a, b) => b.arrivedAt.getTime() - a.arrivedAt.getTime()),
    };
  }

  /** Why returns come back, last 30 days (25 Dec 2026): from the saved moves only. */
  private async insights(orgId: string) {
    const since = new Date(Date.now() - INSIGHT_DAYS * 86_400_000);
    const first = (kind: string) => this.db.stockMove.findFirst({ where: { organizationId: orgId, kind }, orderBy: { at: 'asc' }, select: { at: true } });
    const [back, out, o1, r1] = await Promise.all([
      this.db.stockMove.findMany({ where: { organizationId: orgId, kind: 'RETURN_IN', OR: [{ arrivedAt: { gte: since } }, { arrivedAt: null, at: { gte: since } }] }, select: { item: true, sku: true, at: true, arrivedAt: true, returnInfo: true } }),
      this.db.stockMove.findMany({ where: { organizationId: orgId, kind: { in: ['ORDER_OUT', 'CANCEL_IN'] }, at: { gte: since } }, select: { item: true, units: true, at: true } }),
      first('ORDER_OUT'), first('RETURN_IN'),
    ]);
    return returnInsights(back.map((m) => { const i = (m.returnInfo as unknown as ReturnInfo | null) ?? null; return { item: m.item, sku: m.sku, type: i?.type ?? '', reason: i?.reason ?? '', subReason: i?.subReason ?? '', at: m.arrivedAt ?? m.at }; }), out, o1?.at ?? null, r1?.at ?? null);
  }

  async returnReasons(user: AuthUser, orgIdParam?: string) {
    const orgId = await this.orgFor(user, orgIdParam);
    return (await this.included(orgId)) ? { included: true, ...(await this.insights(orgId)) } : { included: false };
  }

  async setOpening(user: AuthUser, orgIdParam: string | undefined, input: unknown) {
    const orgId = await this.orgFor(user, orgIdParam);
    await this.requireIncluded(orgId);
    const d = parse(OpeningInput, input);
    const now = new Date();
    let set = 0;
    for (const x of d.items) {
      const item = itemKey(x.item);
      const row = await this.db.stockItem.upsert({ where: { organizationId_item: { organizationId: orgId, item } }, create: { organizationId: orgId, item }, update: {} });
      if (row.openingSetAt) continue; // later changes go through an adjustment, so the history stays honest
      await this.db.stockItem.update({ where: { id: row.id }, data: { opening: x.opening, balance: x.opening, openingSetAt: now, lastMoveAt: now } });
      set++;
    }
    await this.audit.log({ actor: user, action: 'stock.opening', entity: 'StockItem', organizationId: orgId, after: { items: d.items.length, set } });
    return { set };
  }

  async addItem(user: AuthUser, orgIdParam: string | undefined, input: unknown) {
    const orgId = await this.orgFor(user, orgIdParam);
    await this.requireIncluded(orgId);
    const item = itemKey(parse(AddInput, input).item);
    return this.db.stockItem.upsert({ where: { organizationId_item: { organizationId: orgId, item } }, create: { organizationId: orgId, item }, update: {} });
  }

  async patchItem(user: AuthUser, id: string, input: unknown) {
    const row = await this.db.stockItem.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Item not found');
    await this.orgFor(user, row.organizationId);
    const d = parse(ItemPatch, input);
    // The rate is the item's purchase cost: saved as a new effective-dated cost, so the P&L uses it from today too.
    if (d.rate !== undefined) {
      await this.db.productCost.create({ data: { organizationId: row.organizationId, sku: row.item, costPaise: Math.round(d.rate * 100), effectiveFrom: new Date(), clientConfirmed: user.type === 'CUSTOMER', enteredById: user.id } });
      await this.audit.log({ actor: user, action: 'stock.rate', entity: 'StockItem', entityId: id, organizationId: row.organizationId, after: { item: row.item, rate: d.rate } });
    }
    if (d.tip) {
      const tip = (await this.tips(row.organizationId)).shown.get(id);
      if (tip === undefined) return row;
      return this.db.stockItem.update({ where: { id }, data: d.tip === 'USE' ? { lowAt: tip, tipClosedAt: null } : { tipClosedAt: new Date(), tipClosedValue: tip, tipClosedBalance: row.balance } });
    }
    return d.lowAt !== undefined ? this.db.stockItem.update({ where: { id }, data: { lowAt: d.lowAt } }) : row;
  }

  async adjust(user: AuthUser, orgIdParam: string | undefined, input: unknown) {
    const orgId = await this.orgFor(user, orgIdParam);
    await this.requireIncluded(orgId);
    const d = parse(AdjustInput, input);
    const item = itemKey(d.item);
    const row = await this.db.stockItem.findUnique({ where: { organizationId_item: { organizationId: orgId, item } } });
    if (!row?.openingSetAt) throw new BadRequestException('Enter the opening stock for this item first');
    const now = new Date();
    const r = ADJUST_REASONS[d.reason];
    const units = r.dir * d.qty;
    const note = [r.label, d.note, d.price !== undefined ? `₹${d.price}/unit` : null].filter(Boolean).join(' · ');
    await this.db.$transaction([
      this.db.stockMove.create({ data: { organizationId: orgId, item, units, kind: 'ADJUST', reason: d.reason, pricePaise: d.price !== undefined ? Math.round(d.price * 100) : null, ref: `adj-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`, note: `${note} (by ${user.type === 'CUSTOMER' ? 'client' : 'SOLLUNA'})` } }),
      this.db.stockItem.update({ where: { id: row.id }, data: { balance: { increment: units }, lastMoveAt: now } }),
    ]);
    await this.audit.log({ actor: user, action: 'stock.adjust', entity: 'StockItem', entityId: row.id, organizationId: orgId, after: d });
    return { ok: true };
  }

  /** Each Flipkart line counts once (order item / return); before the opening stock it is recorded but not counted. */
  private async apply(orgId: string, kind: Kind, lines: StockLine[]) {
    const map = await this.mapping(orgId);
    let applied = 0;
    for (const l of lines) {
      const m = map(l.sku);
      const item = itemKey(m.item);
      const units = (kind === 'ORDER_OUT' ? -1 : 1) * l.qty * (m.packQty || 1);
      const ok = await this.db.$transaction(async (tx) => {
        const row = await tx.stockItem.upsert({ where: { organizationId_item: { organizationId: orgId, item } }, create: { organizationId: orgId, item }, update: {} });
        // A return that reached the seller before the opening stock was entered is already inside that count.
        const at = l.at ? new Date(l.at.replace(/^[^=]*=/, '')) : null;
        const before = Boolean(row.openingSetAt && at && !Number.isNaN(at.getTime()) && at < row.openingSetAt);
        const counted = row.openingSetAt !== null && !before;
        const arrival = l.ret ? { arrivedAt: at && !Number.isNaN(at.getTime()) ? at : null, returnInfo: l.ret as unknown as Prisma.InputJsonValue } : {};
        const made = await tx.stockMove.createMany({ data: [{ organizationId: orgId, item, sku: l.sku, units, kind, ref: l.ref, counted, ...(l.movedAt && l.movedAt < new Date() ? { at: l.movedAt } : {}), note: [l.orderId && `order ${l.orderId}`, l.note, before && 'reached you before the opening stock was entered'].filter(Boolean).join(' · ') || null, ...arrival }], skipDuplicates: true });
        if (!made.count) {
          // Seen before without its return details: fill them in, the stock stays as it is.
          if (l.ret) await tx.stockMove.updateMany({ where: { organizationId: orgId, kind, ref: l.ref, arrivedAt: null }, data: arrival });
          // Counted earlier by mistake (before this check existed): take it back out once.
          if (before) {
            const old = await tx.stockMove.findFirst({ where: { organizationId: orgId, kind, ref: l.ref, counted: true } });
            if (old) {
              await tx.stockMove.update({ where: { id: old.id }, data: { counted: false, note: `${old.note ?? ''} · reached you before the opening stock was entered, not counted`.replace(/^ · /, '') } });
              await tx.stockItem.update({ where: { organizationId_item: { organizationId: orgId, item: old.item } }, data: { balance: { decrement: old.units } } });
            }
          }
          return false;
        }
        if (counted) await tx.stockItem.update({ where: { id: row.id }, data: { balance: { increment: units }, lastMoveAt: new Date() } });
        // Added back as cancelled earlier, and now it came back as a return: count it once, as the return.
        const back = kind === 'RETURN_IN' && counted ? await tx.stockMove.findFirst({ where: { organizationId: orgId, kind: 'CANCEL_IN', ref: l.ref.split(':').pop() ?? '', counted: true } }) : null;
        if (back) {
          await tx.stockMove.update({ where: { id: back.id }, data: { counted: false, note: `${back.note ?? ''} · came back as a return, counted there`.replace(/^ · /, '') } });
          await tx.stockItem.update({ where: { organizationId_item: { organizationId: orgId, item: back.item } }, data: { balance: { decrement: back.units } } });
        }
        return true;
      });
      if (ok) applied++;
    }
    return applied;
  }

  private async alertLow(orgId: string) {
    const low = (await this.db.stockItem.findMany({ where: { organizationId: orgId, openingSetAt: { not: null } } })).filter((i) => i.balance <= i.lowAt);
    if (!low.length) return;
    const since = new Date(); since.setUTCHours(0, 0, 0, 0);
    const sent = await this.db.notification.findFirst({ where: { organizationId: orgId, type: 'stock.low', createdAt: { gte: since } }, select: { id: true } });
    if (sent) return;
    const list = low.slice(0, 12).map((i) => `${i.item}: ${i.balance} left${i.balance <= 0 ? ' (out of stock)' : ''}`).join('; ');
    await this.dispatch.emit({ type: 'stock.low', organizationId: orgId, title: `Low stock · ${low.length} item${low.length > 1 ? 's' : ''}`, body: `${list}${low.length > 12 ? ` and ${low.length - 12} more` : ''}. Reorder soon so Flipkart orders are not cancelled.` });
  }

  /** Told after a good returns check, with the time of the check before it (missing returns, 29 Dec 2026). */
  readonly returnsCheckedListeners: ((orgId: string, before: Date | null) => Promise<unknown>)[] = [];

  /** Set by FlipkartStockZeroService: reads and saves Flipkart's stock per item in the open browser, then tells the client if needed. */
  flipkartLevels?: (orgId: string, page: Page) => Promise<void>;

  /** Items with about 2 days of stock or less that Flipkart still sells (dashboard warning and the manager's daily message). */
  async almostOut(orgId: string) {
    const items = await this.db.stockItem.findMany({ where: { organizationId: orgId, openingSetAt: { not: null }, fkUnits: { gt: 0 } } });
    const { of, zeroing } = await this.speed(orgId);
    return items.flatMap((i) => {
      const { monthly, recent } = of(i.item);
      if (!sellWarning({ balance: i.balance, monthly, recent, fkUnits: i.fkUnits, fkAt: i.fkAt, laterUntil: i.sellLaterUntil, laterBalance: i.sellLaterBalance })) return [];
      return [{ id: i.id, item: i.item, balance: i.balance, days: fastDaysLeft(i.balance, monthly, recent) ?? 0, fkUnits: i.fkUnits!, fkSkus: i.fkSkus ?? 0, fkAt: i.fkAt!, busy: zeroing.has(i.item) }];
    }).sort((a, b) => a.days - b.days || a.balance - b.balance);
  }

  /** Items in hand that Flipkart shows at 0 (dashboard card, owner, 25 Dec 2026). */
  async zeroButInHand(orgId: string) {
    const items = await this.db.stockItem.findMany({ where: { organizationId: orgId, openingSetAt: { not: null }, balance: { gt: 0 }, fkUnits: 0, fkListed: { gt: 0 } } });
    if (!items.length) return [];
    const { of, filling } = await this.speed(orgId);
    return items.filter((i) => refillOffer({ ...i, ...of(i.item) }))
      .map((i) => ({ id: i.id, item: i.item, balance: i.balance, fkListed: i.fkListed!, fkAt: i.fkAt!, busy: filling.has(i.item) }))
      .sort((a, b) => b.balance - a.balance);
  }

  /** How fast each item sells, and the items whose Flipkart stock the bot is changing now. */
  private async speed(orgId: string) {
    const since = new Date(Date.now() - 7 * 86_400_000);
    const [pace, moves, first, running] = await Promise.all([
      this.pace(orgId),
      this.db.stockMove.findMany({ where: { organizationId: orgId, kind: { in: ['ORDER_OUT', 'CANCEL_IN'] }, counted: true, at: { gte: since } }, select: { item: true, units: true } }),
      this.db.stockMove.findFirst({ where: { organizationId: orgId, kind: 'ORDER_OUT', counted: true }, orderBy: { at: 'asc' }, select: { at: true } }),
      this.db.portalRun.findMany({ where: { organizationId: orgId, kind: { in: ['FLIPKART_STOCK_ZERO', 'FLIPKART_STOCK_FILE'] }, status: 'RUNNING' }, select: { input: true } }),
    ]);
    const days = first ? Math.min(7, Math.max(1, Math.ceil((Date.now() - first.at.getTime()) / 86_400_000))) : 0;
    const out = new Map<string, number>();
    for (const m of moves) out.set(m.item, (out.get(m.item) ?? 0) - m.units);
    const runs = running.flatMap((r): { item?: string; dry?: boolean; fill?: unknown }[] => {
      const i = r.input as { item?: string; dry?: boolean; fill?: object; items?: { item: string; units: number }[] };
      return i.items ? i.items.map((x) => ({ item: x.item, dry: false, fill: x.units > 0 })) : [i]; // several items at once with the listing file
    }).filter((i) => !i.dry);
    return {
      of: (item: string) => ({ monthly: pace.monthly.get(item) ?? 0, recent: { units: Math.max(0, out.get(item) ?? 0), days } }),
      zeroing: new Set(runs.filter((i) => !i.fill).map((i) => i.item)), filling: new Set(runs.filter((i) => i.fill).map((i) => i.item)),
    };
  }

  // ───────── Bot ─────────

  private async tick(now = new Date()) {
    if (this.busy || !this.bot.configured) return;
    const h = istNow(now).getUTCHours();
    const what = h === 13 ? 'orders' : h === 16 || h === 21 ? 'returns' : null; // 9 PM too: many returns are handed over after 4 PM (owner, 22 Dec 2026)
    if (!what) return;
    const slot = `${istDay(now)}-${what}${h === 21 ? '-21' : ''}`;
    const orgs = await this.db.stockItem.findMany({ where: { openingSetAt: { not: null } }, distinct: ['organizationId'], select: { organizationId: true } });
    this.busy = true;
    try {
      for (const { organizationId: orgId } of orgs) {
        if (!(await this.included(orgId))) continue;
        const tries = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: KIND_RUN, input: { path: ['slot'], equals: slot } }, select: { status: true, createdAt: true }, orderBy: { createdAt: 'desc' } });
        if (tries.some((t) => t.status !== 'FAILED') || tries.length >= 3) continue;
        if (tries[0] && now.getTime() - tries[0].createdAt.getTime() < 20 * 60_000) continue; // retry a failed run after 20 min
        await this.run(orgId, what, slot).catch((e) => this.log.warn(`stock ${what} ${orgId}: ${(e as Error).message}`));
      }
    } finally { this.busy = false; }
  }

  /** Staff: run now. `dry` reads Flipkart and returns the lines without changing stock. */
  async runNow(user: AuthUser, orgId: string, input: unknown) {
    await this.orgFor(user, orgId);
    const d = parse(z.object({ what: z.enum(['orders', 'returns', 'cancelled']), dry: z.boolean().default(false), tile: z.enum(['pendingToDispatch', 'pendingToAccept', 'pendingToPack']).optional() }), input);
    if (!this.bot.configured) throw new BadRequestException('Portal bot is not configured');
    return this.run(orgId, d.what, `manual-${Date.now()}`, d.dry, d.dry ? d.tile : undefined);
  }

  /** The last good check, or the start of a break in the last 30 days that no check has read yet. */
  private async lastCheck(orgId: string, what: What, before = new Date()) {
    const done = (createdAt: Prisma.DateTimeFilter) => ({ organizationId: orgId, kind: KIND_RUN, status: 'DONE', createdAt, AND: [{ input: { path: ['what'], equals: what } }, { input: { path: ['dry'], equals: false } }] });
    const runs = await this.db.portalRun.findMany({ where: done({ lt: before, gte: new Date(before.getTime() - 30 * 86_400_000) }), select: { createdAt: true, input: true } });
    if (!runs.length) return (await this.db.portalRun.findFirst({ where: done({ lt: before }), orderBy: { createdAt: 'desc' }, select: { createdAt: true } }))?.createdAt ?? null;
    return readFrom(runs.map((r) => ({ at: r.createdAt, since: (r.input as { since?: string }).since })));
  }

  /** The orders check was off for more than 36 hours: ask Flipkart for the Orders report of that time (read only). */
  private async fetchGap(orgId: string, last: Date | null) {
    const files = gapFiles(last);
    if (!files || !last) return;
    const period = last.toISOString();
    await this.db.reportFetch.upsert({
      where: { organizationId_marketplace_purpose_period: { organizationId: orgId, marketplace: 'FLIPKART', purpose: 'STOCK', period } },
      create: { organizationId: orgId, purpose: 'STOCK', period, files: files as unknown as Prisma.InputJsonValue }, update: {},
    });
    await this.audit.log({ action: 'stock.catch_up_requested', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { since: period, files: files.map((f) => `${f.from}..${f.to}`) } });
  }

  /** The Orders report is here: take out every order item that left while the check was off. */
  private async catchUp(orgId: string, d: { since: string; documentIds: string[] }) {
    const since = new Date(d.since);
    const docs = await this.db.document.findMany({ where: { organizationId: orgId, id: { in: d.documentIds }, deletedAt: null } });
    if (docs.length !== d.documentIds.length) throw new Error('the Orders report file is missing');
    const lines: StockLine[] = [], ids: string[] = [];
    for (const doc of docs) { const r = shippedSince(readXlsx(await this.storage.get(doc.fileKey)), since); lines.push(...r.lines); ids.push(...r.ids); }
    // The report also holds the week before the break. If none of the orders counted then are in it, the order item IDs do not
    // match (e.g. another format) and everything would be taken out twice: stop instead.
    const known = await this.db.stockMove.findMany({ where: { organizationId: orgId, kind: 'ORDER_OUT', at: { gte: new Date(since.getTime() - 5 * 86_400_000), lte: since } }, select: { ref: true } });
    const all = new Set(ids);
    if (known.length >= 5 && !known.some((k) => all.has(k.ref))) throw new Error('none of the orders counted before the break are in the report, so nothing was changed');
    const applied = await this.apply(orgId, 'ORDER_OUT', lines);
    await this.audit.log({ action: 'stock.catch_up', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { since: d.since, shipped: lines.length, applied } });
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Stock caught up after a break: ${applied} order item(s) that were shipped since ${istDay(since)} without a stock check were taken out, from Flipkart's Orders report (${lines.length} shipped in it; the rest were already counted). Please compare a few items with the real count.` } });
    if (applied) await this.alertLow(orgId);
    return `Took out ${applied} order item(s).`;
  }

  private async run(orgId: string, what: What, slot: string, dry = false, tile = 'pendingToDispatch') {
    const last = await this.lastCheck(orgId, what);
    const since = last && Date.now() - last.getTime() > GAP_MS ? { since: last.toISOString() } : {}; // this run reads a break
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: KIND_RUN, status: 'RUNNING', input: { what, slot, dry } } });
    const opened = await this.bot.openPage('ops-flipkart', orgId, 'STOCK_CHECK');
    const page = opened.holder.page;
    try {
      await this.bot.flipkartLogin(page, orgId);
      if (what === 'cancelled') {
        const { lines, short } = await this.readCancelled(page);
        const back = await this.applyCancelled(orgId, lines, dry);
        const applied = dry ? 0 : back.length;
        await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'DONE', input: { what, slot, dry, found: lines.length, applied, ...(short ? { short } : {}) }, filled: back as unknown as Prisma.InputJsonValue } });
        return { found: lines.length, applied, lines: back };
      }
      let fullPage = false;
      const lines = what === 'orders' ? await this.readOrders(page, tile) : await this.readReturns(page, returnDays(last), () => { fullPage = true; });
      const applied = dry ? 0 : await this.apply(orgId, what === 'orders' ? 'ORDER_OUT' : 'RETURN_IN', lines);
      // The returns check also adds back orders cancelled before dispatch, in the same browser. A problem there never undoes the returns.
      let cancelled: number | undefined;
      if (what === 'returns' && !dry) {
        try {
          const c = await this.readCancelled(page, last);
          cancelled = (await this.applyCancelled(orgId, c.lines, false)).length;
          if (c.short) throw new Error('more than 100 cancelled orders since the last check, only the newest 100 were read');
        } catch (e) {
          const msg = (e as Error).message.split('\n')[0].slice(0, 400);
          this.log.warn(`stock cancelled ${orgId}: ${msg}`);
          await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Stock: cancelled orders could not be fully checked (${msg}). Returns were updated. It is checked again at the next returns check.` } }).catch(() => undefined);
        }
      }
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'DONE', input: { what, slot, dry, ...since, found: lines.length, applied, ...(cancelled !== undefined ? { cancelled } : {}) }, filled: lines.slice(0, 300) as unknown as Prisma.InputJsonValue } });
      if (!dry) await this.alertLow(orgId);
      if (!dry && fullPage) await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Stock: Flipkart shows 200 or more returns in one list for the last ${returnDays(last)} days; only the first 200 were read. Some returns may be missing in the stock.` } }).catch(() => undefined);
      if (!dry && what === 'returns') for (const l of this.returnsCheckedListeners) await l(orgId, last).catch((e) => this.log.warn(`after the returns check ${orgId}: ${(e as Error).message}`));
      if (!dry && what === 'orders') await this.fetchGap(orgId, last).catch((e) => this.log.warn(`stock gap ${orgId}: ${(e as Error).message}`));
      // Same browser and login: Flipkart's own stock per item. A problem here never undoes the stock update.
      if (!dry && this.flipkartLevels) await this.flipkartLevels(orgId, page).catch(async (e: Error) => {
        const msg = e.message.split('\n')[0].slice(0, 300);
        this.log.warn(`flipkart levels ${orgId}: ${msg}`);
        await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Flipkart's stock per SKU could not be read (${msg}), so the "almost out, still on sale" warning was not refreshed. The stock update itself is done. It is read again at the next stock check.` } }).catch(() => undefined);
      });
      return { found: lines.length, applied, lines };
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 1600);
      const png = await page.screenshot({ type: 'png' }).catch(() => null);
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: msg, shots: png ? ([{ step: 'Stopped here', png: png.toString('base64') }] as unknown as Prisma.InputJsonValue) : undefined } }).catch(() => undefined);
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Stock ${what} update (Flipkart) failed: ${msg}. It runs again tomorrow; ask me to run it now if needed.` } }).catch(() => undefined);
      throw e;
    } finally { await opened.close(); }
  }

  /** Orders → To Dispatch, "Order ID" view: every shipment with its order items (read only). */
  async readOrders(page: Page, tile = 'pendingToDispatch'): Promise<StockLine[]> {
    let count: number | null = null;
    const lists: unknown[] = [];
    let more = false;
    await page.route('**/orchestrator/graphql**', async (route: Route) => {
      const req = route.request();
      const body = req.postData() ?? '';
      if (req.method() === 'POST' && body.includes('GetShipmentListByOrderId')) {
        try {
          const j = JSON.parse(body);
          const input = j.variables.input;
          input.status = tile;
          if (input.shipmentParams) input.shipmentParams.dbd = null;
          input.paginationInput = { pageNum: 1, pageSize: 500 };
          return route.continue({ postData: JSON.stringify(j) });
        } catch { /* send as is */ }
      }
      return route.continue();
    });
    page.on('response', (r) => {
      if (!r.url().includes('/orchestrator/graphql')) return;
      const op = r.request().postData() ?? '';
      if (op.includes('"GetStateCount"')) void r.json().then((j) => { const c = j?.data?.shipmentStatesCountAndBreakdown?.shipmentStatesCountMetrics?.shipmentStatesCount?.[tile]; if (typeof c === 'number') count = c; }, () => undefined);
      if (op.includes('GetShipmentListByOrderId') || op.includes('shipmentOrderItems')) void r.json().then((j) => { lists.push(j); if (j?.data?.filteredShipmentGroups?.pageInfo?.hasMore) more = true; }, () => undefined);
    });
    // A reused browser may already be on the orders page; a hash-only change does not reload it,
    // so Flipkart would not send the counts again. Leave the page first.
    await page.goto('about:blank').catch(() => undefined);
    await page.goto(ORDERS_URL.replace('pendingToDispatch', tile), { waitUntil: 'domcontentloaded', timeout: 60_000 });
    for (let i = 0; i < 30 && count === null; i++) await page.waitForTimeout(1000);
    if (count === null) throw new Error('Flipkart orders page did not load the To Dispatch count');
    if (count === 0) return [];
    await page.waitForTimeout(3000);
    await this.bot.dismissPopups(page);
    await page.locator('button:has-text("Skip for Later")').first().evaluate((b) => (b as HTMLElement).click(), undefined, { timeout: 3000 }).catch(() => undefined);
    // Older layout had a "By SKU / Order ID" switch; the new one (12 Dec 2026) already lists by Order ID.
    await page.locator('button:has-text("Order ID")').first().evaluate((b) => (b as HTMLElement).click(), undefined, { timeout: 5_000 }).catch(() => undefined);
    for (let i = 0; i < 15 && !lists.length; i++) await page.waitForTimeout(1000);
    if (!lists.length) { // the list came before the listener: load it again so the 500-per-page request is made
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });
      for (let i = 0; i < 30 && !lists.length; i++) await page.waitForTimeout(1000);
    }
    if (!lists.length) throw new Error(`Flipkart shows ${count} order(s) to dispatch, but the order list did not load`);
    const lines = parseShipments(lists);
    if (more) throw new Error(`More than 500 orders to dispatch; only the first page was read`);
    if (!lines.length) { const t = JSON.stringify(lists[0]); const i = t.indexOf('shipmentOrderItems'); throw new Error(`Flipkart shows ${count} order(s) to dispatch, but no order items with a SKU were found: ${t.slice(i, i + 1200)}`); }
    return lines;
  }

  /** Orders → Cancellations (read only). The page's own list request, with more orders per page. */
  private async readCancelled(page: Page, last: Date | null = null): Promise<{ lines: CancelLine[]; short: boolean }> {
    const got: unknown[] = [];
    await page.route('**/napi/cancelled_orders/fetchV2**', (route: Route) => route.continue({ url: route.request().url().replace(/page_size=\d+/, 'page_size=100') }));
    page.on('response', (r) => { if (r.url().includes('/napi/cancelled_orders/fetchV2')) void r.json().then((json) => { got.push(json); }, () => undefined); });
    await page.goto('about:blank').catch(() => undefined);
    await page.goto(CANCEL_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    for (let i = 0; i < 80 && !got.length; i++) await page.waitForTimeout(500);
    if (!got.length) throw new Error('Flipkart cancelled orders page did not load its list');
    if (!Array.isArray((got[0] as { items?: unknown } | null)?.items)) throw new Error('Flipkart sent the cancelled orders in a new format');
    const lines = parseCancelled(got[0]);
    // 100 orders are about 10 days; a full page that does not reach back to the last check (at least 2 days) means some were not read.
    const oldest = new Date((lines.at(-1)?.at ?? '').replace(/^[^=]*=/, '')).getTime();
    return { lines, short: Boolean((got[0] as { hasMore?: boolean }).hasMore) && oldest > Math.min(Date.now() - 2 * 86_400_000, last?.getTime() ?? Infinity) };
  }

  /**
   * Cancelled before dispatch (owner, 22 Dec 2026): the units taken out for that order item go back in, once. Only Flipkart status
   * "cancelled"; "return_requested" / "returned" orders were already with the courier and are added by the returns check.
   */
  private async applyCancelled(orgId: string, lines: CancelLine[], dry: boolean): Promise<CancelLine[]> {
    const done: CancelLine[] = [];
    for (const l of lines.filter((x) => x.status === 'cancelled')) {
      const ok = await this.db.$transaction(async (tx) => {
        const out = await tx.stockMove.findFirst({ where: { organizationId: orgId, kind: 'ORDER_OUT', ref: l.ref, counted: true } });
        if (!out || out.units >= 0) return false; // cancelled before it was taken out: nothing to add
        if (await tx.stockMove.findFirst({ where: { organizationId: orgId, OR: [{ kind: 'CANCEL_IN', ref: l.ref }, { kind: 'RETURN_IN', ref: { endsWith: `:${l.ref}` } }] }, select: { id: true } })) return false;
        const row = await tx.stockItem.findUnique({ where: { organizationId_item: { organizationId: orgId, item: out.item } } });
        // Cancelled before the client counted the stock again: that count already holds these units.
        const at = new Date((l.at ?? '').replace(/^[^=]*=/, ''));
        if (!row?.openingSetAt || Number.isNaN(at.getTime()) || at < row.openingSetAt) return false;
        if (dry) return true;
        const units = -out.units;
        const made = await tx.stockMove.createMany({ data: [{ organizationId: orgId, item: out.item, sku: out.sku, units, kind: 'CANCEL_IN', ref: l.ref, note: [l.orderId && `order ${l.orderId}`, l.reason && l.reason.replace(/_/g, ' ')].filter(Boolean).join(' · ') || null }], skipDuplicates: true });
        if (!made.count) return false;
        await tx.stockItem.update({ where: { id: row.id }, data: { balance: { increment: units }, lastMoveAt: new Date() } });
        return true;
      });
      if (ok) done.push(l);
    }
    return done;
  }

  /** Returns → Important for today → Handed Over (state=delivered), eKart non-large and large (read only). */
  private async readReturns(page: Page, days = 5, onFull?: () => void): Promise<StockLine[]> {
    const lists: unknown[] = [];
    let errors = 0;
    // The last 5 days (longer after a break, see returnDays), not only today: Flipkart moves packages to Handed Over hours later, and a missed day is caught up.
    // Each return counts once (unique ref), and those that came before the opening stock are not counted.
    const from = istDay(new Date(Date.now() - days * 86_400_000));
    await page.route('**/napi/graphql**', async (route: Route) => {
      const req = route.request();
      const body = req.postData() ?? '';
      if (req.method() === 'POST' && body.includes('returns_getReturnsV2')) {
        try {
          const j = JSON.parse(body);
          const v = j.variables;
          if (v?.filter?.out_for_delivery) v.filter.out_for_delivery.from_date = from;
          if (v?.pagination) v.pagination.page_size = '200';
          return route.continue({ postData: JSON.stringify(j) });
        } catch { /* send as is */ }
      }
      return route.continue();
    });
    page.on('response', (r) => {
      if (!r.url().includes('/napi/graphql') || !(r.request().postData() ?? '').includes('returns_getReturnsV2')) return;
      void r.json().then((j) => { if (j?.data?.response?.return_item_list) lists.push(j); else errors++; }, () => { errors++; });
    });
    await page.goto(RETURNS_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    for (let i = 0; i < 40 && !lists.length && !errors; i++) await page.waitForTimeout(1000);
    if (!lists.length) throw new Error('Flipkart returns page did not load the Handed Over list');
    await this.bot.dismissPopups(page);
    const large = await page.locator('text=/eKart-Large \\((\\d+)\\)/').first().innerText({ timeout: 3000 }).catch(() => '');
    if (Number(/\((\d+)\)/.exec(large)?.[1] ?? 0) > 0) {
      const n = lists.length;
      await page.locator('text=/eKart-Large \\(/').first().evaluate((b) => (b as HTMLElement).click(), undefined, { timeout: 10_000 });
      for (let i = 0; i < 20 && lists.length === n; i++) await page.waitForTimeout(1000);
    }
    if (lists.some((j) => ((j as { data?: { response?: { return_item_list?: unknown[] } } }).data?.response?.return_item_list?.length ?? 0) >= 200)) onFull?.();
    const seen = new Set<string>();
    return lists.flatMap(parseReturns).filter((l) => (seen.has(l.ref) ? false : (seen.add(l.ref), true)));
  }
}
