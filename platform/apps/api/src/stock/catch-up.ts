import type { Cell, Workbook } from '../reports/xlsx';
import { cleanSku, header, itemId } from '../reports/flipkart-orders-pl';
import type { FileSpec } from '../portal/flipkart-files';
import type { StockLine } from './stock.service';

/**
 * Stock after a break (27 Dec 2026). The 1 PM check only sees orders that are in To Dispatch at that moment, so orders shipped
 * while SOLLUNA was not running never left the stock. When more than 36 hours passed since the last good check, Flipkart's own
 * Orders report is read once and every order item that left the seller in between is taken out (once per order item, as always).
 */
const DAY = 86_400_000;
export const GAP_MS = 36 * 3_600_000;
/** An order can be placed days before it is shipped, and the report goes by order date. */
const ORDER_LEAD_DAYS = 7;
const MAX_GAP_DAYS = 45;
const istDate = (t: number) => new Date(t + 330 * 60_000).toISOString().slice(0, 10);

/** The Orders reports to fetch (one per calendar month, up to yesterday), or null when nothing was missed. */
export function gapFiles(lastCheck: Date | null, now = new Date()): FileSpec[] | null {
  if (!lastCheck || now.getTime() - lastCheck.getTime() <= GAP_MS) return null;
  const to = istDate(now.getTime() - DAY);
  let from = istDate(Math.max(lastCheck.getTime(), now.getTime() - MAX_GAP_DAYS * DAY) - ORDER_LEAD_DAYS * DAY);
  const files: FileSpec[] = [];
  while (from <= to) {
    const y = Number(from.slice(0, 4)), m = Number(from.slice(5, 7));
    const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    files.push({ kind: 'ORDERS', from, to: end < to ? end : to });
    from = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  }
  return files;
}

/**
 * From when this check has to read: normally the last good run. A run that did not look back (the version before 27 Dec 2026,
 * or one started by hand) can hide a break, so the oldest break nobody has read yet counts. `since` = how far a run read back.
 */
export function readFrom(runs: { at: Date; since?: string | null }[]): Date | null {
  const r = [...runs].sort((a, b) => a.at.getTime() - b.at.getTime());
  for (let i = 1; i < r.length; i++) {
    const start = r[i - 1].at;
    if (r[i].at.getTime() - start.getTime() > GAP_MS && !r.slice(i).some((x) => x.since && Date.parse(x.since) <= start.getTime())) return start;
  }
  return r.at(-1)?.at ?? null;
}

/** How far back the returns list is read: 5 days as usual, longer after a break. */
export const returnDays = (lastCheck: Date | null, now = new Date()) => Math.min(30, Math.max(5, lastCheck ? Math.ceil((now.getTime() - lastCheck.getTime()) / DAY) + 2 : 5));

/** Flipkart statuses of an order that has left the seller. Not here: APPROVED, PACKED, READY_TO_SHIP (still in To Dispatch), CANCELLED. */
const LEFT = new Set(['PICKUP_COMPLETE', 'SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURN_REQUESTED', 'RETURNED']);
const text = (v: Cell) => (v === null || v === undefined ? '' : String(v)).trim();
const day = (v: string) => (/^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : '');

/**
 * Order items in an Orders report that left the seller on or after the day of the last check. Flipkart's dispatch date is used
 * when the report has one; without it, the order date (moved with the report's 7 extra days: items already taken out are skipped
 * by their order item ID). Orders sent from Flipkart's own warehouse (FBF) are not this stock.
 */
export function shippedSince(wb: Workbook, lastCheck: Date): { lines: StockLine[]; ids: string[] } {
  const want = ['order_item_id', 'order_id', 'order_date', 'order_item_status', 'sku', 'quantity'];
  const rows = wb['Orders'] ?? Object.values(wb).find((r) => header(r, want));
  const h = rows && header(rows, want);
  if (!rows || !h) throw new Error('This is not a Flipkart Orders report');
  const c = { id: h.col('order_item_id'), oid: h.col('order_id'), date: h.col('order_date'), st: h.col('order_item_status'), sku: h.col('sku'), q: h.col('quantity'), out: h.col('dispatched_date'), src: h.col('fulfilment_source'), type: h.col('fulfilment_type') };
  const since = istDate(lastCheck.getTime());
  const seen = new Set<string>();
  const ids: string[] = [];
  const lines = rows.slice(h.at + 1).flatMap((r) => {
    const ref = itemId(r[c.id]), sku = cleanSku(r[c.sku]);
    if (!/^\d{6,}$/.test(ref) || !sku || seen.has(ref)) return [];
    ids.push(ref);
    if ([c.src, c.type].some((i) => i >= 0 && /^(fbf|flipkart)\b/i.test(text(r[i])))) return [];
    const sent = c.out >= 0 ? text(r[c.out]) : '';
    if (!LEFT.has(text(r[c.st]).toUpperCase().replace(/ /g, '_')) || (day(sent) && day(sent) < since)) return [];
    const when = day(sent) ? sent : text(r[c.date]);
    if (!day(when)) return [];
    seen.add(ref);
    const at = `${day(when)}T${/\d{2}:\d{2}:\d{2}/.exec(when)?.[0] ?? '12:00:00'}+05:30`;
    return [{ ref, sku, qty: Number(text(r[c.q])) || 1, orderId: text(r[c.oid]), note: 'shipped while the check was off, from the Orders report', at: `shipped=${at}`, movedAt: new Date(at) }];
  });
  return { lines, ids };
}
