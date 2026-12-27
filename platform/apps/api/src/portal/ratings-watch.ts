/**
 * Ratings watch (daily run, 27 Dec 2026): each product's rating from Flipkart's Product Quality Insights page, kept with the
 * daily listing health check, so a falling rating is seen. Pure functions; no browser and no database here.
 */
export interface RatingRow { sku: string; title: string; rating: number; count: number | null }
export interface RatingView extends RatingRow { best: number; since: string | null; change: number; fell: boolean; newLow: boolean }

export const RATING_DAYS = 30;
/** A fall this big against the best rating of the last 30 days is worth telling the owner. */
export const RATING_FALL = 0.2;
const NEAR = 500; // characters around the product's name in which its rating must stand

const id = (r: { sku: string; title: string }) => (r.sku || r.title).trim().toLowerCase();
/** The page may show a SKU one day and only the title the next: either one matching is the same product. */
const same = (a: RatingRow, b: RatingRow) => (a.sku && b.sku ? a.sku.toLowerCase() === b.sku.toLowerCase() : Boolean(a.title) && a.title.toLowerCase() === b.title.toLowerCase());
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Every number in a text, with where it stands ("1,234" = 1234). */
function numbers(text: string) {
  return [...text.matchAll(/(?<![\d.,])\d[\d,]*(?:\.\d+)?(?![\d])/g)].map((m) => ({ at: m.index!, n: Number(m[0].replace(/,/g, '')) }));
}

/**
 * Keeps only what the page really shows: the product's SKU or title is in the text and the rating (1 to 5) stands near it.
 * A count that is not near it is dropped (null), never guessed.
 */
export function checkedRatings(raw: unknown, pageText: string): RatingRow[] {
  const text = pageText.toLowerCase(), nums = numbers(text), out = new Map<string, RatingRow>();
  for (const x of (Array.isArray(raw) ? raw : []) as Record<string, unknown>[]) {
    const s = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
    const row = { sku: s(x?.sku, 80), title: s(x?.title, 160) };
    const rating = typeof x?.rating === 'number' ? x.rating : Number.NaN;
    if (!id(row) || !(rating >= 1 && rating <= 5)) continue;
    const spots = [row.sku, row.title].filter(Boolean).map((v) => text.indexOf(v.toLowerCase())).filter((i) => i >= 0);
    const near = (n: number) => nums.some((m) => m.n === n && spots.some((i) => Math.abs(m.at - i) <= NEAR));
    if (!spots.length || !near(rating)) continue;
    const count = typeof x.count === 'number' && Number.isInteger(x.count) && x.count >= 0 && near(x.count) ? x.count : null;
    if (!out.has(id(row))) out.set(id(row), { ...row, rating, count });
  }
  return [...out.values()].slice(0, 60);
}

/**
 * Compares today's ratings with the earlier checks of the last 30 days. fell = 0.2 or more under the best of them;
 * newLow = it fell and is lower than every earlier check, so the same fall is told once and a further fall again.
 */
export function ratingChanges(now: RatingRow[], earlier: { at: Date; rows: RatingRow[] }[], today = new Date()): RatingView[] {
  const from = today.getTime() - RATING_DAYS * 86_400_000;
  const past = earlier.filter((e) => e.at.getTime() >= from && e.at.getTime() < today.getTime());
  return now.map((r) => {
    const seen = past.flatMap((e) => e.rows.filter((x) => same(x, r)).map((x) => ({ at: e.at, rating: x.rating })));
    const best = Math.max(r.rating, ...seen.map((x) => x.rating));
    const first = seen.length ? new Date(Math.min(...seen.map((x) => x.at.getTime()))) : null;
    const change = round2(r.rating - best);
    const fell = change <= -RATING_FALL;
    return { ...r, best, since: first?.toISOString() ?? null, change, fell, newLow: fell && seen.every((x) => r.rating < x.rating) };
  }).sort((a, b) => Number(b.fell) - Number(a.fell) || a.rating - b.rating);
}

export function ratingLine(r: RatingView): string {
  return `${r.sku || r.title}: ${r.rating}${r.count === null ? '' : ` (${r.count} ratings)`}${r.fell ? `, FELL from ${r.best} in the last ${RATING_DAYS} days` : ''}`;
}
