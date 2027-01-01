/** Bot time (OPEN_DISCUSSIONS §9.3): measured minutes a cloud browser is open, per client and task. */
export const BOT_TASKS = {
  LABELS: 'Daily labels', COMPETITOR_PRICES: 'Competitor prices', STOCK_CHECK: 'Stock checks', STOCK_UPDATE: 'Stock update on Flipkart', STOCK_ITEMS: 'Listings file', SPF: 'SPF claims',
  NEW_LISTING: 'New listings', FAST_COPY: 'Fast listing copies', MAPPING: 'Mapping', LISTING_CHECK: 'QC and live checks', KEYWORDS: 'Keyword research',
  BRAND_APPROVAL: 'Brand approval', LISTING_HEALTH: 'Listing health', ADS: 'Ads', TICKETS: 'Marketplace tickets', REPORTS: 'Reports', PAGE_READ: 'Page reads (profile and ads check, manager)',
} as const;
export type BotTask = keyof typeof BOT_TASKS;
export interface TimeRow { organizationId: string | null; task: string; seconds: number; longest: number; sessions: number }

const min = (s: number) => Math.round(s / 6) / 10;
const tasksOf = (rows: TimeRow[]) => {
  const m = new Map<string, TimeRow>();
  for (const r of rows) { const x = m.get(r.task); m.set(r.task, x ? { ...x, seconds: x.seconds + r.seconds, sessions: x.sessions + r.sessions, longest: Math.max(x.longest, r.longest) } : { ...r }); }
  return [...m.values()].sort((a, b) => b.seconds - a.seconds).map((x) => ({ task: x.task, label: BOT_TASKS[x.task as BotTask] ?? x.task, minutes: min(x.seconds), sessions: x.sessions, average: min(x.seconds / x.sessions), longest: min(x.longest) }));
};
export function sumBotTime(rows: TimeRow[], name: (id: string) => string) {
  const sum = (rs: TimeRow[]) => ({ minutes: min(rs.reduce((a, r) => a + r.seconds, 0)), sessions: rs.reduce((a, r) => a + r.sessions, 0) });
  const ids = [...new Set(rows.map((r) => r.organizationId))];
  return { ...sum(rows), tasks: tasksOf(rows), clients: ids.map((id) => { const rs = rows.filter((r) => r.organizationId === id); return { organizationId: id, name: id ? name(id) : 'No client (staff test)', ...sum(rs), tasks: tasksOf(rs) }; }).sort((a, b) => b.minutes - a.minutes) };
}
