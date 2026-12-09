/**
 * Profit report window (owner, 8 Dec 2026): the website shows at most the last 12 months, the current month included
 * (in December 2026: 1 Jan 2026 to today). A month's report can be built from the 20th of the next month (the marketplace
 * settles its orders until the 20th), so last month is "pending" until then.
 */
const shift = (p: string, n: number) => new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 7);
/** Day of the next month from which a month's P&L is fetched: the 20th for Amazon and Flipkart (owner, 9 Dec 2026; was the 25th). */
export const PL_DAY: Record<string, number> = { FLIPKART: 20, AMAZON: 20 };
export function plWindow(now = new Date(), day = 20) {
  const ist = new Date(now.getTime() + 5.5 * 3_600_000);
  const cur = ist.toISOString().slice(0, 7);
  const first = shift(cur, -11);
  const lastDue = ist.getUTCDate() >= day ? shift(cur, -1) : shift(cur, -2);
  /** Months the bot should have, newest first: last settled month back to the window's first month. */
  const months: string[] = [];
  for (let p = lastDue; p >= first; p = shift(p, -1)) months.push(p);
  return { first, min: `${first}-01`, max: ist.toISOString().slice(0, 10), lastDue, pending: lastDue === shift(cur, -1) ? null : shift(cur, -1), months };
}
