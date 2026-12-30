import type { PlLine } from './flipkart-orders-pl';

/**
 * Price and profit calculator (30 Dec 2026). From the client's own final Flipkart P&L, per SKU and one unit per order.
 * How Flipkart's cut moves with the price is not known from the reports (part is a percentage, part a fixed or slab amount), so
 * nothing is guessed: a new price is worked out twice, with the same cut in rupees and with the same cut in percent, and the
 * result is shown as "from ... to ...". Pure functions, rupees.
 */
export const MIN_ORDERS = 5;
export interface PriceBase {
  sku: string; item: string; month: string; orders: number; returned: number;
  value: number; // order value per kept order (sale after offers, with add-ons)
  cut: number; // Flipkart fees and taxes per kept order
  payout: number; // bank settlement per kept order
  returnCost: number; // what returns and cancellations cost, spread over the kept orders
  cost: number | null; costConfirmed: boolean; // purchase cost of the pack
  profit: number | null; // per kept order, returns included, before ads
  floorPayout: number | null; // lowest bank settlement without a loss
}
export interface PriceResult { price: number; payout: [number, number]; profit: [number, number]; now: number; floor: [number, number]; ordersNeeded: [number, number] | null }

const r2 = (x: number) => Math.round(x * 100) / 100;
const sum = (xs: PlLine[], f: (l: PlLine) => number) => xs.reduce((a, l) => a + f(l), 0);

export function priceBases(lines: PlLine[], month: string, confirmed: (item: string) => boolean): PriceBase[] {
  const count = new Map<string, number>();
  for (const l of lines) count.set(l.orderItemId, (count.get(l.orderItemId) ?? 0) + 1);
  const bySku = new Map<string, PlLine[]>();
  // One unit per order and listed once: two packs in one box have another delivery fee.
  for (const l of lines) if (l.settled && l.qty === 1 && count.get(l.orderItemId) === 1) bySku.set(l.sku, [...(bySku.get(l.sku) ?? []), l]);
  return [...bySku].flatMap(([sku, all]) => {
    const kept = all.filter((l) => l.status === 'DELIVERED' && !l.returnType), n = kept.length;
    if (n < MIN_ORDERS) return [];
    const gone = all.filter((l) => l.returnType || l.status === 'CANCELLED');
    const value = sum(kept, (l) => l.sale + l.offer + l.addons) / n, cut = -sum(kept, (l) => l.fee + l.taxes) / n, payout = sum(kept, (l) => l.bank) / n;
    if (value <= 0) return [];
    const returnCost = Math.max(0, -sum(gone, (l) => l.bank) / n), first = kept[0];
    const cost = first.unitCost === null ? null : first.unitCost * first.packQty;
    return [{
      sku, item: first.item, month, orders: n, returned: gone.filter((l) => l.returnType).length, value: r2(value), cut: r2(cut), payout: r2(payout), returnCost: r2(returnCost),
      cost: cost === null ? null : r2(cost), costConfirmed: cost !== null && confirmed(first.item),
      profit: cost === null ? null : r2(payout - returnCost - cost), floorPayout: cost === null ? null : r2(cost + returnCost),
    }];
  });
}

/** null = the purchase cost is missing, so no profit can be said. */
export function atPrice(b: PriceBase, price: number): PriceResult | null {
  if (b.cost === null || b.profit === null || b.floorPayout === null) return null;
  const share = b.cut / b.value, extra = b.payout - (b.value - b.cut); // protection fund and the like, kept as it is
  const range = (a: number, c: number): [number, number] => [r2(Math.min(a, c)), r2(Math.max(a, c))];
  const payout = range(price - b.cut + extra, price * (1 - share) + extra);
  const profit: [number, number] = [r2(payout[0] - b.returnCost - b.cost), r2(payout[1] - b.returnCost - b.cost)];
  const need = b.floorPayout - extra;
  const floor = range(need + b.cut, share < 1 ? need / (1 - share) : need + b.cut);
  // How many orders bring the same total profit as now: only when both now and then there is a profit.
  const ordersNeeded: [number, number] | null = b.profit > 0 && profit[0] > 0 ? [Math.ceil((b.orders * b.profit) / profit[1]), Math.ceil((b.orders * b.profit) / profit[0])] : null;
  return { price: r2(price), payout, profit, now: b.profit, floor, ordersNeeded };
}
