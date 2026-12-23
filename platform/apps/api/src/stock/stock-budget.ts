/**
 * Purchase plan inside a budget (owner, 23 Dec 2026: "200000 hai mere pass, kis kis cheezo ka stock mangwau").
 * The whole budget is used so that every selling item lasts about the same number of days; one month's need is not a ceiling.
 */
export interface BudgetItem {
  item: string;
  /** Units kept by customers in each month, oldest first. */
  months: number[];
  /** Units a month at the pace of the orders since stock tracking started; null = not tracked long enough. */
  recent: number | null;
  inStock: number | null;
  rate: number | null;
}
export interface BudgetRow { item: string; monthly: number; inStock: number; buy: number; rate: number; cost: number; days: number; noRecent: boolean }
export interface BudgetPlan { rows: BudgetRow[]; spent: number; left: number; days: number; capped: boolean; skipped: { item: string; why: 'NO_SALE' | 'NO_RATE' | 'NO_STOCK' }[] }

/** More than three months of stock is not worth the locked money. */
export const MAX_COVER_MONTHS = 3;

/** Newer months count more (1, 2, 3 …) and the current pace counts most. No recent order is not read as no demand: the item may be out of stock. */
export function monthlyDemand(i: Pick<BudgetItem, 'months' | 'recent'>): number {
  const parts = i.months.map((v, k) => [v, k + 1]);
  if (i.recent) parts.push([i.recent, i.months.length + 1]);
  const w = parts.reduce((a, [, x]) => a + x, 0);
  return w ? parts.reduce((a, [v, x]) => a + v * x, 0) / w : 0;
}

export function budgetPlan(items: BudgetItem[], budget: number): BudgetPlan {
  const skipped: BudgetPlan['skipped'] = [];
  const pool: { item: string; d: number; stock: number; rate: number; noRecent: boolean }[] = [];
  for (const i of items) {
    const d = monthlyDemand(i);
    // Not sold in the latest month and not selling now: money does not go there on an old month's sales.
    if (d <= 0 || (!i.months[i.months.length - 1] && !i.recent)) { if (d > 0) skipped.push({ item: i.item, why: 'NO_SALE' }); continue; }
    if (!i.rate) { skipped.push({ item: i.item, why: 'NO_RATE' }); continue; }
    if (i.inStock === null) { skipped.push({ item: i.item, why: 'NO_STOCK' }); continue; }
    pool.push({ item: i.item, d, stock: Math.max(0, i.inStock), rate: i.rate, noRecent: i.recent === 0 });
  }
  const qty = (p: (typeof pool)[number], t: number) => Math.max(0, Math.floor(p.d * t - p.stock + 1e-9));
  const cost = (t: number) => pool.reduce((a, p) => a + qty(p, t) * p.rate, 0);
  let lo = 0, hi = MAX_COVER_MONTHS;
  const capped = cost(hi) <= budget;
  if (capped) lo = hi; else for (let k = 0; k < 50; k++) { const mid = (lo + hi) / 2; if (cost(mid) <= budget) lo = mid; else hi = mid; }
  const buy = new Map(pool.map((p) => [p.item, qty(p, lo)]));
  let left = budget - cost(lo);
  // What rounding left over goes, unit by unit, to the item that would run out first.
  while (!capped) {
    const next = pool.filter((p) => p.rate <= left).sort((a, b) => (a.stock + buy.get(a.item)!) / a.d - (b.stock + buy.get(b.item)!) / b.d)[0];
    if (!next) break;
    buy.set(next.item, buy.get(next.item)! + 1); left -= next.rate;
  }
  const rows = pool.map((p) => { const b = buy.get(p.item)!; return { item: p.item, monthly: Math.round(p.d), inStock: p.stock, buy: b, rate: p.rate, cost: b * p.rate, days: Math.round(((p.stock + b) / p.d) * 30), noRecent: p.noRecent }; }).sort((a, b) => b.cost - a.cost);
  return { rows, spent: budget - left, left, days: Math.round(lo * 30), capped, skipped };
}
