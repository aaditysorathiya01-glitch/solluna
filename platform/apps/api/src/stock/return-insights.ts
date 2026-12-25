/**
 * Why returns come back (25 Dec 2026): counted from the returns and orders the stock checks already saved. No marketplace call.
 * One saved move = one order item, so orders and returns are compared like with like. Returns belong to earlier orders,
 * so the rate is a guide, and it is left out below MIN_ORDERS or when the window is not covered by both checks yet.
 */
export const INSIGHT_DAYS = 30;
export const MIN_ORDERS = 20;
/** An item needs this many returns, and a rate this far above the client's average, before it is pointed out. */
const MIN_RETURNS = 5, ABOVE = 1.5;
const DAY = 86_400_000;

export interface ReturnRow { item: string; sku: string; type: string; reason: string; subReason: string; at: Date }
export interface OrderRow { item: string; at: Date; units: number }
export interface ItemInsight { item: string; returns: number; customer: number; courier: number; orders: number; rate: number | null; high: boolean; reasons: { reason: string; count: number }[]; sku: { sku: string; count: number } | null; tip: string | null }
export interface ReturnInsights { from: Date; days: number; returns: number; customer: number; courier: number; orders: number; rate: number | null; items: ItemInsight[]; reasons: { reason: string; count: number; tip: string | null }[] }

const clean = (s: string) => { const t = s.replace(/_/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase(); return t ? t[0].toUpperCase() + t.slice(1) : ''; };
/** What the seller can do about a reason; only for wordings that are clear, otherwise nothing is suggested. */
export function reasonTip(reason: string): string | null {
  const r = reason.toLowerCase().replace(/_/g, ' ');
  if (/missing|incomplete|less quantity|not in (the )?box|empty/.test(r)) return 'Count the pieces against the label before sealing the packet.';
  if (/wrong|mis-?ship|different (product|item)|incorrect/.test(r)) return 'Match the product with the SKU on the label before packing.';
  if (/damage|broken|leak|spill|torn/.test(r)) return 'Use stronger packing for this item.';
  if (/not as (described|expected|shown)|description|image|colou?r|size|fit\b/.test(r)) return 'Check that the photos, size and description match the product.';
  if (/quality|defect|not working|expired|performance/.test(r)) return 'Check this batch of the product before sending more.';
  return null;
}
const top = (list: string[]) => { const m = new Map<string, number>(); for (const x of list) if (x) m.set(x, (m.get(x) ?? 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])); };
const isCourier = (r: ReturnRow) => r.type === 'courier_return';
const why = (r: ReturnRow) => clean(r.subReason) || clean(r.reason);

/** `ordersSince` / `returnsSince`: when each check first saved something for this client. */
export function returnInsights(returns: ReturnRow[], orders: OrderRow[], ordersSince: Date | null, returnsSince: Date | null, now = new Date()): ReturnInsights {
  const from = new Date(Math.max(now.getTime() - INSIGHT_DAYS * DAY, ordersSince?.getTime() ?? 0, returnsSince?.getTime() ?? 0));
  const rs = returns.filter((r) => r.at >= from), os = orders.filter((o) => o.at >= from);
  const days = Math.max(1, Math.round((now.getTime() - from.getTime()) / DAY));
  // Fewer than 7 days of both checks says nothing about a rate: returns arrive a week or more after the order.
  const rateOf = (r: number, o: number) => (ordersSince && days >= 7 && o >= MIN_ORDERS ? Math.round((r / o) * 1000) / 10 : null);
  const sent = new Map<string, number>();
  for (const o of os) sent.set(o.item, (sent.get(o.item) ?? 0) + (o.units < 0 ? 1 : -1)); // a cancelled order (units back) takes its order out again
  const total = [...sent.values()].reduce((a, n) => a + Math.max(0, n), 0);
  const avg = rateOf(rs.length, total);
  const by = new Map<string, ReturnRow[]>();
  for (const r of rs) by.set(r.item, [...(by.get(r.item) ?? []), r]);
  const items = [...by.entries()].map(([item, list]): ItemInsight => {
    const ordersOf = Math.max(0, sent.get(item) ?? 0), rate = rateOf(list.length, ordersOf), cust = list.filter((r) => !isCourier(r));
    // Reasons only from customers: a courier return says nothing about the product.
    const reasons = top(cust.map(why)).slice(0, 3).map(([reason, count]) => ({ reason, count }));
    const s = top(list.map((r) => r.sku))[0];
    return { item, returns: list.length, customer: cust.length, courier: list.length - cust.length, orders: ordersOf, rate, high: rate !== null && avg !== null && list.length >= MIN_RETURNS && rate >= avg * ABOVE, reasons, sku: s ? { sku: s[0], count: s[1] } : null, tip: reasons[0] ? reasonTip(reasons[0].reason) : null };
  }).sort((a, b) => b.returns - a.returns || a.item.localeCompare(b.item));
  const courier = rs.filter(isCourier).length;
  return { from, days, returns: rs.length, customer: rs.length - courier, courier, orders: total, rate: avg, items, reasons: top(rs.filter((r) => !isCourier(r)).map(why)).slice(0, 8).map(([reason, count]) => ({ reason, count, tip: reasonTip(reason) })) };
}

/** The same figures as text for the manager. */
export function insightText(x: ReturnInsights): string {
  if (!x.returns) return `No Flipkart returns were saved in the last ${x.days} days.`;
  const pct = (r: number | null) => (r === null ? 'rate not known yet' : `${r} returns per 100 orders`);
  return [
    `Flipkart returns in the last ${x.days} days: ${x.returns} (${x.customer} from customers, ${x.courier} courier returns / RTO), ${pct(x.rate)}.`,
    ...x.items.slice(0, 12).map((i) => `- ${i.item}: ${i.returns} (customer ${i.customer}, courier ${i.courier}), ${pct(i.rate)}${i.high ? ', HIGHER than the average' : ''}${i.reasons.length ? `; reasons: ${i.reasons.map((r) => `${r.reason} ${r.count}`).join(', ')}` : ''}${i.tip ? `; idea: ${i.tip}` : ''}`),
    x.items.length > 12 ? `and ${x.items.length - 12} more items.` : '',
    'The rate compares returns and orders of the same days; returns belong to earlier orders, so it is a guide.',
  ].filter(Boolean).join('\n');
}
