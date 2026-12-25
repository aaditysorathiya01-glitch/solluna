/**
 * Days of stock left and the recommended alert level (owner, 23 Dec 2026).
 * Pace = average units kept by customers in the latest two P&L months (in December: Oct + Nov; in January: Nov + Dec), so it moves on every month.
 */
export const MIN_LEAD_DAYS = 7;
/** Extra days so that the last units are not sold on the day the new stock arrives. */
export const SPARE_DAYS = 3;

export function daysLeft(balance: number, monthly: number): number | null {
  return monthly > 0 ? Math.max(0, Math.floor((balance / monthly) * 30)) : null;
}
export function recommendedAlert(monthly: number, leadDays: number): number | null {
  return monthly > 0 ? Math.max(1, Math.ceil((monthly / 30) * (Math.max(MIN_LEAD_DAYS, leadDays) + SPARE_DAYS))) : null;
}

export interface TipState {
  recommended: number | null; monthly: number; lowAt: number; balance: number;
  /** What the client saw when closing the suggestion, and the stock changes since then, oldest first. */
  closed: { value: number; balance: number; moves: number[] } | null;
}
/** Whether the suggestion is shown. A closed one comes back only for a new reason. */
export function showTip(s: TipState): boolean {
  const { recommended: r, closed } = s;
  // Only when the client's alert would come too late; never advice to lower it.
  if (r === null || r - s.lowAt <= Math.max(1, r * 0.2)) return false;
  if (!closed) return true;
  if (closed.value > 0 && Math.abs(r - closed.value) / closed.value > 0.3) return true; // the sales changed
  let b = closed.balance, above = b > r;
  for (const m of closed.moves) { b += m; if (b > r) above = true; }
  if (above) return s.balance <= r; // fell below the recommended level after closing
  const three = (s.monthly / 30) * 3;
  return closed.balance > three && s.balance <= three; // was already below: once more when three days are left
}

/**
 * "Almost out, still on sale on Flipkart" (owner, 23 Dec 2026): warned at 2 days of stock or less. The faster of two paces counts:
 * the two-month average, or the orders of the last days (an item that took off this month runs out sooner than the average says).
 */
export const SELL_WARN_DAYS = 2;
export const SELL_LATER_DAYS = 2;
export interface SellState {
  balance: number; monthly: number;
  /** Units ordered in the last `days` days (at most 7). */
  recent: { units: number; days: number };
  fkUnits: number | null; fkAt: Date | null;
  laterUntil: Date | null; laterBalance: number | null;
}
export function fastDaysLeft(balance: number, monthly: number, recent: { units: number; days: number }): number | null {
  if (balance <= 0) return 0;
  const perDay = Math.max(monthly / 30, recent.days >= 3 ? recent.units / recent.days : 0);
  return perDay > 0 ? Math.floor(balance / perDay) : null;
}
export function sellWarning(s: SellState, now = new Date()): boolean {
  // Flipkart's stock must be known and fresh; an old figure is not a reason to alarm the client.
  if (!s.fkUnits || !s.fkAt || now.getTime() - s.fkAt.getTime() > 36 * 3_600_000) return false;
  const left = fastDaysLeft(s.balance, s.monthly, s.recent);
  if (left === null || left > SELL_WARN_DAYS) return false;
  if (!s.laterUntil || s.laterUntil <= now) return true;
  return s.balance <= 0 && (s.laterBalance ?? 0) > 0; // put off, but it ran out meanwhile
}

/**
 * "In stock, but 0 on Flipkart" (owner, 25 Dec 2026): units in hand, active listings, and Flipkart shows 0 on all of them.
 * Not shown for an item with 2 days of stock or less (the other card asks to set those to 0), nor for one kept at 0 on purpose
 * until its stock has really grown (25%, at least 3 units).
 */
export interface RefillState extends Omit<SellState, 'laterUntil' | 'laterBalance'> { fkListed: number | null; fkMinPack: number | null; keepZeroBalance: number | null }
export function refillOffer(s: RefillState, now = new Date()): boolean {
  if (s.fkUnits !== 0 || !s.fkListed || !s.fkAt || now.getTime() - s.fkAt.getTime() > 36 * 3_600_000) return false;
  if (s.balance <= 0 || s.balance < (s.fkMinPack ?? 1)) return false;
  const left = fastDaysLeft(s.balance, s.monthly, s.recent);
  if (left !== null && left <= SELL_WARN_DAYS) return false;
  return s.keepZeroBalance === null || s.balance >= s.keepZeroBalance + Math.max(3, Math.ceil(s.keepZeroBalance * 0.25));
}

/** What one SKU gets: the packs that can be made from the units, so a customer never orders more than is in hand in one order. */
export const packsFrom = (units: number, packQty: number) => Math.max(0, Math.floor(units / Math.max(1, packQty)));
