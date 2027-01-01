/** Competitor prices (1 Jan 2027): what a public Flipkart product page says. Pure functions; a value that is not clear stays null. */
export interface Seen { d: string; price: number | null; mrp: number | null; rating: number | null; stock: boolean | null }
export interface PageFacts { title: string; price: number | null; mrp: number | null; rating: number | null; stock: boolean | null }
export interface Watch { id: string; product: string; mine: boolean; title: string | null; history: Seen[] }

/** Flipkart product pages and the app's share links only. Tracking parts of the link are dropped. */
export function productUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`); } catch { return null; }
  if (u.username || u.port) return null;
  if (u.hostname === 'dl.flipkart.com' && /^\/(s|dl)\/./.test(u.pathname)) return `https://dl.flipkart.com${u.pathname}${u.searchParams.get('pid') ? `?pid=${encodeURIComponent(u.searchParams.get('pid')!)}` : ''}`;
  if (!/^(www\.|m\.)?flipkart\.com$/.test(u.hostname) || !/\/p\/itm/i.test(u.pathname)) return null;
  const pid = u.searchParams.get('pid');
  return `https://www.flipkart.com${u.pathname}${pid ? `?pid=${encodeURIComponent(pid)}` : ''}`;
}

const num = (v: unknown) => { const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(/[₹,\s]/g, '')) : NaN; return Number.isFinite(n) && n > 0 ? n : null; };

/** ld: the page's own product data for search engines. text: what stands on it. */
export function pageFacts(ld: string[], text: string, h1 = ''): PageFacts {
  const all: Record<string, unknown>[] = [];
  const walk = (x: unknown, n = 0) => { if (n > 4 || !x || typeof x !== 'object') return; if (Array.isArray(x)) return x.forEach((y) => walk(y, n + 1)); const o = x as Record<string, unknown>; if (o['@type'] === 'Product') all.push(o); if (o['@graph']) walk(o['@graph'], n + 1); };
  for (const t of ld) try { walk(JSON.parse(t)); } catch { /* not for us */ }
  const p = all[0] ?? {}, offers = (Array.isArray(p.offers) ? p.offers[0] : p.offers) as Record<string, unknown> | undefined;
  // Only the product's own part: below it stand other products with their prices.
  const top = text.split(/\n\s*(similar products|you might be interested in|frequently bought together|customers also (viewed|bought)|ratings (&|and) reviews)\s*\n/i)[0];
  const gone = /\b(sold out|currently unavailable|currently out of stock)\b/i.test(top), avail = String(offers?.availability ?? '');
  const stock = gone || /OutOfStock|SoldOut|Discontinued/i.test(avail) ? false : /InStock/i.test(avail) || /\b(add to cart|buy now|buy at ₹)/i.test(top) ? true : null;
  return { title: String(p.name ?? h1).replace(/\s+/g, ' ').trim().slice(0, 200), price: num(offers?.price ?? offers?.lowPrice), mrp: null, rating: num((p.aggregateRating as Record<string, unknown> | undefined)?.ratingValue), stock };
}
/** Flipkart wants a person here. The bot stops, it never tries to get past this. */
export const isWall = (status: number, text: string) => [403, 429, 503, 529].includes(status) || /are you a human|captcha|access denied|unusual traffic|something's not right/i.test(text.slice(0, 3000));

const rs = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const lastPriced = (h: Seen[]) => [...h].reverse().find((x) => x.price !== null && x.stock !== false)?.price ?? null;

/** What is worth telling after a check: a real price move (5% or more), now cheaper than the client, sold out or back. */
export function competitorNews(rows: Watch[], day: string): string[] {
  const out: string[] = [];
  for (const r of rows.filter((x) => !x.mine)) {
    const now = r.history.at(-1), before = r.history.slice(0, -1);
    if (!now || now.d !== day || !before.length) continue;
    const name = `${r.product}: ${r.title || 'competitor'}`, old = lastPriced(before), last = before.at(-1)!;
    if (last.stock === true && now.stock === false) { out.push(`${name} is sold out now.`); continue; }
    if (last.stock === false && now.stock === true) out.push(`${name} is back in stock${now.price ? ` at ${rs(now.price)}` : ''}.`);
    if (now.price === null || old === null || now.price === old || now.stock === false) continue;
    const mine = rows.filter((x) => x.mine && x.product === r.product).map((x) => lastPriced(x.history)).filter((x): x is number => x !== null).sort((a, b) => a - b)[0];
    const under = mine !== undefined && now.price < mine && old >= mine;
    if (under || Math.abs(now.price - old) / old >= 0.05) out.push(`${name}: ${rs(old)} → ${rs(now.price)}${under ? `, now cheaper than yours (${rs(mine!)})` : ''}.`);
  }
  return out;
}
