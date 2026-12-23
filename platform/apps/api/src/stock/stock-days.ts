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
