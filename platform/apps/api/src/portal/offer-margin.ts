/**
 * Offers check (27 Dec 2026): what a Flipkart offer would do to the profit of each item. Pure functions; no browser, no database.
 * Room = profit before ads per 100 rupees of order value (P&L). An extra discount the seller pays that is bigger than the room
 * turns the item into a loss. Calculated only when the page says it is an extra discount on the selling price; an offer such as
 * "minimum 50% off MRP" may already be met by today's price, so nothing is calculated for it.
 */
export interface OfferRow { name: string; discount: string; percent: number | null; basis: 'EXTRA' | 'MRP' | 'UNCLEAR'; sellerShare: number | null; starts: string; ends: string; joinBy: string; products: string; status: string }
export interface RoomRow { item: string; room: number | null; loss: boolean; estimated: boolean }
export interface OfferCheck { cost: number; assumed: boolean; keeps: { item: string; left: number }[]; loses: string[]; unknown: string[]; estimated: boolean }

const flat = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const round1 = (n: number) => Math.round(n * 10) / 10;
/** "12%", "12 %" and "12.0%" in the text; 2% is not found inside 12%. */
const hasPercent = (text: string, n: number) => [...text.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)\s*(?:%|percent|per cent)/gi)].some((m) => Number(m[1]) === n);

/**
 * The seller's part of the discount, only when the page says so in this offer's own block (from its name to the next offer's).
 * Otherwise null, and the check counts the whole discount as the seller's cost: the careful side.
 */
function shareOf(n: unknown, block: string): number | null {
  if (typeof n !== 'number' || !(n > 0 && n <= 100)) return null;
  const p = `(?<![\\d.])${String(n).replace('.', '\\.')}(?:\\.0+)?\\s*%`, who = '\\b(?:seller|you|your)\\b';
  return new RegExp(`${who}[^.%\\n]{0,40}${p}|${p}[^.%\\n]{0,30}${who}`, 'i').test(block) ? n : null;
}

/** Keeps an offer only when its name stands on the page; a value the page does not show is emptied, never guessed. */
export function checkedOffers(raw: unknown, pageText: string): OfferRow[] {
  const text = flat(pageText), lower = pageText.toLowerCase(), out = new Map<string, OfferRow>();
  const rows = (Array.isArray(raw) ? raw : []) as Record<string, unknown>[];
  const starts = rows.map((x) => (typeof x?.name === 'string' && x.name.trim() ? lower.indexOf(x.name.trim().toLowerCase()) : -1)).filter((i) => i >= 0);
  const blockOf = (name: string) => { const i = lower.indexOf(name.toLowerCase()); return i < 0 ? '' : pageText.slice(i, Math.min(i + 600, ...starts.filter((s) => s > i))); };
  for (const x of rows) {
    const s = (v: unknown, max: number) => { const t = typeof v === 'string' ? v.replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim() : ''; return t && text.includes(flat(t)) ? t.slice(0, max) : ''; };
    const name = s(x?.name, 140);
    if (!name) continue;
    const discount = s(x.discount, 120);
    const percent = discount && typeof x.percent === 'number' && x.percent > 0 && x.percent <= 100 && hasPercent(discount, x.percent) ? x.percent : null;
    // The wording itself decides, not the model: MRP anywhere in the discount, or "extra" / "additional" in it.
    const basis = /\bmrp\b/i.test(discount) ? 'MRP' : percent !== null && !/\b(min(imum)?|up ?to|at ?least|flat)\b/i.test(discount) && /\b(extra|additional)\b/i.test(discount) ? 'EXTRA' : 'UNCLEAR';
    const row: OfferRow = { name, discount, percent, basis, sellerShare: shareOf(x.sellerShare, blockOf(name)), starts: s(x.starts, 40), ends: s(x.ends, 40), joinBy: s(x.joinBy, 40), products: s(x.products, 60), status: s(x.status, 40) };
    const key = offerKey(row);
    if (!out.has(key)) out.set(key, row);
  }
  return [...out.values()].slice(0, 40);
}
export const offerKey = (o: OfferRow) => `${flat(o.name)}|${flat(o.discount)}|${flat(o.ends)}`;

/** Which items keep a profit with this offer. null = the page does not make the extra discount clear. */
export function offerCheck(o: OfferRow, rooms: RoomRow[]): OfferCheck | null {
  if (o.basis !== 'EXTRA' || o.percent === null || !rooms.length) return null;
  const cost = round1((o.percent * (o.sellerShare ?? 100)) / 100);
  const keeps: { item: string; left: number }[] = [], loses: string[] = [], unknown: string[] = [];
  let estimated = false;
  for (const r of rooms) {
    if (r.loss) loses.push(r.item);
    else if (r.room === null) { unknown.push(r.item); continue; }
    else if (r.room - cost > 0) keeps.push({ item: r.item, left: round1(r.room - cost) });
    else loses.push(r.item);
    estimated ||= r.estimated;
  }
  return { cost, assumed: o.sellerShare === null, keeps: keeps.sort((a, b) => b.left - a.left), loses, unknown, estimated };
}

export function offerLine(o: OfferRow, c: OfferCheck | null): string {
  const head = `${o.name}${o.discount && !flat(o.name).includes(flat(o.discount)) ? `: ${o.discount}` : ''}${o.sellerShare === null ? '' : `, you pay ${o.sellerShare}% of the discount`}${o.starts || o.ends ? ` (${[o.starts, o.ends].filter(Boolean).join(' to ')})` : ''}${o.joinBy ? `, join by ${o.joinBy}` : ''}${o.products ? `, ${o.products}` : ''}`;
  if (!c) return `${head}. Profit effect not known from this page: open the offer to see the final price.`;
  return `${head}. Costs you ${c.cost}% of the price${c.assumed ? ' if you pay all of it' : ''}. Keeps a profit: ${c.keeps.length ? c.keeps.map((k) => `${k.item} (${k.left}% left)`).join(', ') : 'none'}. Loses money: ${c.loses.join(', ') || 'none'}.${c.unknown.length ? ` Not known (purchase cost missing): ${c.unknown.join(', ')}.` : ''}${c.estimated ? ' Estimated: some purchase costs are not confirmed.' : ''}`;
}
