/**
 * Returned, but the goods never came back (29 Dec 2026). Saved data only: orders the stock bot saw leaving the seller (so never
 * Flipkart's own warehouse), their status in Flipkart's report, and the returns the bot read as handed over. Pure functions.
 */
const DAY = 86_400_000;
/** A Flipkart SPF FAQ (undated): goods not received after 60 days → Seller Support ticket within 120 days, both from the day the
 *  return was created. That day is not in the saved data, so the day the order left the seller is used: always the earlier one. */
export const ASK_DAYS = 60, LAST_DAYS = 120;
/** Flipkart moves packages to Handed Over late, so the returns must have been read this long after the report. */
const SETTLE_DAYS = 5;
const MAX_GAP_DAYS = 30;

export interface SentOrder { ref: string; item: string; sku: string; units: number; orderId: string; at: Date }
/** asOf = the first report of that month that showed the order as returned. */
export interface ReportStatus { status: string; asOf: Date }
export interface MissingReturn { ref: string; item: string; sku: string; units: number; orderId: string; sentOn: Date; days: number; status: 'RETURNED' | 'RETURN_REQUESTED'; ask: boolean; /** from when it is worth asking Flipkart */ askFrom: Date; lastDay: Date }

/** Since when the returns checks have no hole: a break longer than the 30 days the bot reads back starts it again. */
export function readSince(checks: Date[]): Date | null {
  let start: Date | null = null, prev: Date | null = null;
  for (const c of [...checks].sort((a, b) => a.getTime() - b.getTime())) {
    if (!prev || c.getTime() - prev.getTime() > MAX_GAP_DAYS * DAY) start = c;
    prev = c;
  }
  return start;
}

export function missingReturns(d: { orders: SentOrder[]; status: Map<string, ReportStatus>; back: Set<string>; since: Date | null; lastCheck: Date | null }): MissingReturn[] {
  const { since, lastCheck } = d;
  if (!since || !lastCheck) return [];
  return d.orders.flatMap((o) => {
    const s = d.status.get(o.ref);
    if (!s || (s.status !== 'RETURNED' && s.status !== 'RETURN_REQUESTED') || d.back.has(o.ref) || o.at < since) return [];
    const days = Math.floor((lastCheck.getTime() - o.at.getTime()) / DAY);
    const askFrom = new Date(Math.max(o.at.getTime() + ASK_DAYS * DAY, s.asOf.getTime() + SETTLE_DAYS * DAY));
    const ask = lastCheck >= askFrom;
    // A return only asked for may have been cancelled or is still on its way: shown only when it is really late.
    if (!ask && s.status === 'RETURN_REQUESTED') return [];
    return [{ ref: o.ref, item: o.item, sku: o.sku, units: Math.abs(o.units), orderId: o.orderId, sentOn: o.at, days, status: s.status as MissingReturn['status'], ask, askFrom, lastDay: new Date(o.at.getTime() + LAST_DAYS * DAY) }];
  }).sort((a, b) => b.days - a.days);
}
