/**
 * When a daily 8 PM (IST) check is due (1 Jan 2027). A check missed because the server was down, restarted or busy is made up
 * later instead of being lost: due = no good read since the last 8 PM, at most two tries, 30 minutes apart. The hours of the
 * labels (10 AM - 1 PM), the 4 PM stock and the 7 PM listing check are left to those bots.
 */
const IST = 330 * 60_000, DAY = 86_400_000;
const BUSY_HOURS = [10, 11, 12, 13, 16, 19];
export const lastSlot = (now: Date, hour = 20) => {
  const ist = now.getTime() + IST, today = Math.floor(ist / DAY) * DAY + hour * 3_600_000;
  return new Date((ist >= today ? today : today - DAY) - IST);
};
/** Not in the hours that belong to other bots; asked before any database question. */
export const quietHour = (now: Date) => !BUSY_HOURS.includes(new Date(now.getTime() + IST).getUTCHours());
export function checkDue(now: Date, runs: { status: string; createdAt: Date }[]): boolean {
  const since = runs.filter((r) => r.createdAt >= lastSlot(now));
  return !since.some((r) => r.status === 'DONE') && since.length < 2 && !since.some((r) => now.getTime() - r.createdAt.getTime() < 30 * 60_000);
}
