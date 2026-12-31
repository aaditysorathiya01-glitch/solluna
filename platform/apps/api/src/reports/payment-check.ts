import type { StoredLine } from './flipkart-orders-pl';

/**
 * Payment check (28 Dec 2026): from the saved Flipkart Orders and Settlement reports, no bot. Three things a seller loses money on
 * without seeing it: delivered orders with no payment, orders charged far more than the same SKU normally is, and money taken for
 * cancelled orders. Pure functions, amounts in rupees as Flipkart gives them.
 */
export const DUE_DAYS = 30;
/** Flipkart pays about 7-15 days after dispatch or delivery; the report has no delivery date, so the order date + 30 days is used. */
const PEERS_PAY = 3, PEERS_FEE = 8, FEE_TIMES = 1.5, FEE_MORE = 30, FEE_COMMON = 0.2, SAME_SALE = 0.1;

export interface MonthLines { period: string; through: string; settledThrough: string; lines: StoredLine[]; paid: Record<string, number> }
export interface UnpaidOrder { id: string; orderId: string; date: string; sku: string; qty: number; days: number; expected: number | null; due: boolean }
export interface FeeOrder { id: string; orderId: string; date: string; sku: string; qty: number; charged: number; usual: number; extra: number }
export interface CutOrder { id: string; orderId: string; date: string; sku: string; amount: number }
export interface PaymentCheck { unpaid: UnpaidOrder[]; fees: FeeOrder[]; cuts: CutOrder[]; due: { count: number; amount: number; unpriced: number }; feeExtra: number; cutTotal: number }

const r2 = (x: number) => Math.round(x * 100) / 100;
const payout = (l: StoredLine) => l.sale + l.offer + l.add + l.spf + l.fee + l.tax + l.ref;
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const groupKey = (l: StoredLine) => `${l.sku.toUpperCase().replace(/\s+/g, ' ').trim()}|${l.q}`;

/** Delivered, listed once, and no line in the settlement reports of its month. */
export const unpaidIds = (lines: StoredLine[]) => [...new Set(lines.filter((l) => l.st === 'DELIVERED' && l.set === 0).map((l) => l.id))];

/** Months are checked one at a time (an order belongs to one month), so that only one month's lines are in memory. */
export function joinChecks(parts: PaymentCheck[]): PaymentCheck {
  const all = <T>(f: (c: PaymentCheck) => T[]) => parts.flatMap(f), add = (f: (c: PaymentCheck) => number) => r2(parts.reduce((a, c) => a + f(c), 0));
  return {
    unpaid: all((c) => c.unpaid).sort((a, b) => b.days - a.days), fees: all((c) => c.fees).sort((a, b) => b.extra - a.extra), cuts: all((c) => c.cuts).sort((a, b) => b.amount - a.amount),
    due: { count: add((c) => c.due.count), amount: add((c) => c.due.amount), unpriced: add((c) => c.due.unpriced) }, feeExtra: add((c) => c.feeExtra), cutTotal: add((c) => c.cutTotal),
  };
}

export function checkPayments(months: MonthLines[]): PaymentCheck {
  const unpaid = new Map<string, UnpaidOrder>(), fees: FeeOrder[] = [], cuts = new Map<string, CutOrder>();
  for (const m of months) {
    // Normal orders: delivered, kept, one row per order item. The base for "what this SKU usually pays".
    const groups = new Map<string, StoredLine[]>();
    for (const l of m.lines) if (l.st === 'DELIVERED' && l.set === 1 && l.share === 1 && l.ref === 0 && l.refAll === 0 && l.sale > 0) groups.set(groupKey(l), [...(groups.get(groupKey(l)) ?? []), l]);
    for (const l of m.lines) {
      if (l.st === 'DELIVERED' && l.set === 0 && !(l.id in m.paid) && !unpaid.has(l.id)) {
        const peers = (groups.get(groupKey(l)) ?? []).map(payout);
        const days = daysBetween(l.d, m.through);
        unpaid.set(l.id, { id: l.id, orderId: l.oid, date: l.d, sku: l.sku, qty: l.q, days, expected: peers.length >= PEERS_PAY ? r2(median(peers)) : null, due: days >= DUE_DAYS });
      }
      if (l.st === 'CANCELLED' && l.set === 1) {
        const t = cuts.get(l.id) ?? { id: l.id, orderId: l.oid, date: l.d, sku: l.sku, amount: 0 };
        t.amount += payout(l); cuts.set(l.id, t);
      }
    }
    for (const list of groups.values()) {
      if (list.length < PEERS_FEE) continue;
      const cut = (l: StoredLine) => -(l.fee + l.tax), usual = median(list.map(cut)), sale = median(list.map((l) => l.sale));
      if (usual <= 0) continue;
      const high = list.filter((l) => Math.abs(l.sale - sale) <= sale * SAME_SALE && cut(l) >= usual * FEE_TIMES && cut(l) - usual >= FEE_MORE);
      // Many orders above the usual = normal differences (delivery distance), not mistakes.
      if (high.length > list.length * FEE_COMMON) continue;
      for (const l of high) fees.push({ id: l.id, orderId: l.oid, date: l.d, sku: l.sku, qty: l.q, charged: r2(cut(l)), usual: r2(usual), extra: r2(cut(l) - usual) });
    }
  }
  const u = [...unpaid.values()].sort((a, b) => b.days - a.days), due = u.filter((x) => x.due);
  const c = [...cuts.values()].map((x) => ({ ...x, amount: r2(-x.amount) })).filter((x) => x.amount >= 1).sort((a, b) => b.amount - a.amount);
  fees.sort((a, b) => b.extra - a.extra);
  return {
    unpaid: u, fees, cuts: c,
    due: { count: due.length, amount: r2(due.reduce((a, x) => a + Math.max(0, x.expected ?? 0), 0)), unpriced: due.filter((x) => x.expected === null).length },
    feeExtra: r2(fees.reduce((a, x) => a + x.extra, 0)), cutTotal: r2(c.reduce((a, x) => a + x.amount, 0)),
  };
}
