/**
 * Offers check (27 Dec 2026): what a Flipkart offer would do to the profit of each item. Pure functions; no browser, no database.
 * Room = profit before ads per 100 rupees of order value (P&L). An extra discount the seller pays that is bigger than the room
 * turns the item into a loss. Calculated only when the page says it is an extra discount on the selling price; an offer such as
 * "minimum 50% off MRP" may already be met by today's price, so nothing is calculated for it.
 */
export interface OfferRow { id?: string; name: string; discount: string; percent: number | null; basis: 'EXTRA' | 'MRP' | 'UNCLEAR'; sellerShare: number | null; starts: string; ends: string; joinBy: string; products: string; status: string }
export interface RoomRow { item: string; room: number | null; loss: boolean; estimated: boolean }
export interface OfferCheck { cost: number; assumed: boolean; keeps: { item: string; left: number }[]; loses: string[]; unknown: string[]; estimated: boolean }

const flat = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const round1 = (n: number) => Math.round(n * 10) / 10;
const day = (ms: unknown) => (typeof ms === 'number' && ms > 1e12 ? new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '');

/** The list inside Flipkart's answer; null when it is not one. */
export function offerRows(answer: unknown): unknown[] | null {
  const list = (answer as { result?: { promotionDataList?: unknown } } | null)?.result?.promotionDataList;
  return Array.isArray(list) ? list : null;
}

/**
 * Flipkart's own offer list (get-fk-promotions) as rows, each offer once. Calculated as an extra discount only for a plain percentage
 * on the listing with no condition. burnShare is who pays: 100 = all of it, 50 = half. Flipkart does not say whose part another
 * number is, so then the whole discount is counted as the seller's: the careful side.
 */
export function offersFromFlipkart(raw: unknown[]): OfferRow[] {
  const out = new Map<string, OfferRow>();
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[<>]/g, ' ').replace(/[_\s]+/g, ' ').trim().slice(0, max) : '');
  for (const x of raw as Record<string, unknown>[]) {
    const id = text(x?.offerId, 60), name = text(x?.sellerOfferTitle, 140) || text(x?.offerDescription, 140);
    if (!id || !name) continue;
    const v = x.valueToBuyer as { tiers?: { hurdle?: unknown; giveAway?: { giveAwayDataType?: string; percentage?: unknown; maxDiscount?: unknown } }[] } | null;
    const tiers = Array.isArray(v?.tiers) ? v!.tiers : [], g = tiers[0]?.giveAway;
    const percent = g?.giveAwayDataType === 'PERCENTAGE_DISCOUNT' && typeof g.percentage === 'number' && g.percentage > 0 && g.percentage <= 100 ? g.percentage : null;
    const plain = percent !== null && tiers.length === 1 && !tiers[0].hurdle && x.discountType === 'LISTING_DISCOUNT';
    const basis = /\bmrp\b/i.test(name) ? 'MRP' : plain && !/\b(min(imum)?|up ?to|at ?least|flat)\b/i.test(name) ? 'EXTRA' : 'UNCLEAR';
    const cap = typeof g?.maxDiscount === 'number' && g.maxDiscount > 0 ? `, at most ₹${g.maxDiscount}` : '';
    out.set(id, {
      id, name, percent, basis, discount: percent === null ? '' : `${percent}% off${tiers.length > 1 || tiers[0]?.hurdle ? ' with a condition' : ''}${cap}`,
      sellerShare: x.burnShare === 100 || x.burnShare === 50 ? x.burnShare : null, starts: day(x.startDate), ends: day(x.endDate), joinBy: '', products: '',
      status: x.participationStatus === 'NOT_OPTED' ? 'Not joined' : text(x.participationStatus, 40).toLowerCase(),
    });
  }
  return [...out.values()].slice(0, 200);
}
/** What the client says yes to; when one of these changes, the yes no longer counts. */
export const offerTerms = (o: OfferRow) => [o.name, o.discount, o.sellerShare ?? '?', o.starts, o.ends].join('|').slice(0, 400);
export const offerKey = (o: OfferRow) => o.id ?? `${flat(o.name)}|${flat(o.discount)}|${flat(o.ends)}`;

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
