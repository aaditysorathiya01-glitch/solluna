import type { OrderRow, SettlementFile, SettlementSums } from './flipkart-orders-pl';

/**
 * Amazon month P&L by ORDER (owner, 8 Dec 2026), same method and screen as Flipkart:
 *   1. Order reports → All Orders, Event Date = the month (tab-separated .txt): one row per order item.
 *   2. Payments → Reports Repository → Transaction, All (Unified), custom dates = the month + next month to the 20th (.csv).
 * An order item is keyed "order id | SKU" (the transaction report has no order-item id). Order-level lines without a SKU
 * (Easy Ship weight handling fee, order cancellation charge) are shared evenly by that order's items. Amounts are made to
 * match Flipkart's columns: sale = product sales + GST collected (Inc GST, like Flipkart's Sale Amount), taxes = TCS + TDS,
 * fee = selling + FBA + other transaction fees, refund = what a Refund line gives back to the buyer. Pure, no I/O.
 */

const ZERO = (): SettlementSums => ({ sale: 0, offer: 0, myShare: 0, addons: 0, fee: 0, taxes: 0, offerAdj: 0, spf: 0, refund: 0, bank: 0, lines: 0 });
const num = (v: string | undefined) => { const x = Number((v ?? '').replace(/,/g, '').trim()); return Number.isFinite(x) ? x : 0; };
export const amazonKey = (orderId: string, sku: string) => `${orderId.trim()}|${sku.trim()}`;

/** RFC 4180-ish CSV (quoted fields, commas inside quotes, "" escapes). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
    if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}

/** UTC instant → IST calendar date (Amazon writes UTC; the month is India's). */
const istDate = (d: Date) => new Date(d.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);

interface AmazonOrder { orderId: string; sku: string; date: string; status: string; qty: number }

/** All Orders report (tab-separated). */
export function parseAmazonOrders(text: string): AmazonOrder[] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  const head = (lines[0] ?? '').split('\t').map((h) => h.trim().toLowerCase());
  const col = (k: string) => head.indexOf(k);
  const c = { id: col('amazon-order-id'), date: col('purchase-date'), st: col('order-status'), sku: col('sku'), q: col('quantity') };
  if (Object.values(c).some((i) => i < 0)) throw new Error('This is not an Amazon All Orders report (amazon-order-id, purchase-date, order-status, sku, quantity)');
  const out: AmazonOrder[] = [];
  for (const l of lines.slice(1)) {
    const r = l.split('\t');
    const id = (r[c.id] ?? '').trim();
    const when = new Date((r[c.date] ?? '').trim());
    if (!id || Number.isNaN(when.getTime())) continue;
    out.push({ orderId: id, sku: (r[c.sku] ?? '').trim(), date: istDate(when), status: (r[c.st] ?? '').trim(), qty: num(r[c.q]) });
  }
  if (!out.length) throw new Error('The Amazon All Orders report has no order rows');
  return out;
}

export interface AmazonTransactions extends SettlementFile { byOrder: Record<string, SettlementSums>; refunds: Set<string>; unassigned: { type: string; description: string; total: number }[]; charges: { oid: string; total: number }[] }

/** Payments → Reports Repository → Transaction (All, Unified) .csv. */
export function parseAmazonTransactions(text: string): AmazonTransactions {
  const rows = parseCsv(text.replace(/^﻿/, ''));
  const at = rows.findIndex((r) => r.some((x) => x.trim().toLowerCase() === 'date/time') && r.some((x) => x.trim().toLowerCase() === 'order id'));
  if (at < 0) throw new Error('This is not an Amazon Transaction report (Payments → Reports Repository, columns date/time, type, order id, total)');
  const h = rows[at].map((x) => x.trim().toLowerCase());
  const col = (w: string) => h.findIndex((x) => x.startsWith(w));
  const c = {
    date: col('date/time'), type: col('type'), oid: col('order id'), sku: col('sku'), desc: col('description'),
    sales: col('product sales'), ship: col('shipping credits'), gift: col('gift wrap credits'), promo: col('promotional rebates'), tax: col('total sales tax liable'),
    cgst: col('tcs-cgst'), sgst: col('tcs-sgst'), igst: col('tcs-igst'), tds: col('tds'), sell: col('selling fees'), fba: col('fba fees'), oth: col('other transaction fees'), other: h.indexOf('other'), total: h.indexOf('total'),
  };
  for (const k of ['date', 'type', 'oid', 'sku', 'sales', 'tax', 'sell', 'total'] as const) if (c[k] < 0) throw new Error(`Amazon Transaction report column missing: ${k}`);
  const byItem: Record<string, SettlementSums> = {}, byOrder: Record<string, SettlementSums> = {};
  const refunds = new Set<string>();
  const unassigned: AmazonTransactions['unassigned'] = [];
  const charges: AmazonTransactions['charges'] = [];
  let from: string | null = null, to: string | null = null, count = 0;
  for (const r of rows.slice(at + 1)) {
    if (r.length < h.length - 2) continue;
    const when = new Date((r[c.date] ?? '').replace(/(\d)(am|pm)/i, '$1 $2'));
    const type = (r[c.type] ?? '').trim(), oid = (r[c.oid] ?? '').trim(), sku = (r[c.sku] ?? '').trim();
    const v = (i: number) => (i < 0 ? 0 : num(r[i]));
    const total = v(c.total);
    if (!Number.isNaN(when.getTime())) { const d = istDate(when); if (!from || d < from) from = d; if (!to || d > to) to = d; }
    count++;
    if (!oid) { if (total && !/transfer/i.test(type)) unassigned.push({ type, description: (r[c.desc] ?? '').trim(), total }); continue; }
    const t = ((sku ? byItem : byOrder)[sku ? amazonKey(oid, sku) : oid] ??= ZERO());
    const buyer = v(c.sales) + v(c.tax);
    const extras = v(c.ship) + v(c.gift);
    const taxes = v(c.cgst) + v(c.sgst) + v(c.igst) + v(c.tds);
    const fee = v(c.sell) + v(c.fba) + v(c.oth);
    if (/refund/i.test(type)) { refunds.add(oid); t.refund += buyer + extras + v(c.promo); }
    else { t.sale += buyer; t.addons += extras; t.offer += v(c.promo); }
    t.taxes += taxes; t.fee += fee; t.addons += v(c.other);
    t.bank += total; t.lines++;
    if (total < 0 && !buyer && !extras) charges.push({ oid, total });
  }
  // Order-level lines (no SKU) are shared by the order's items later; the file's date range is its first and last posting.
  return { from, to, byItem, byOrder, refunds, unassigned, charges, rows: count };
}

/** Amazon status → the Flipkart statuses the P&L buckets use. */
function status(o: AmazonOrder, settled: boolean, refunded: boolean): { st: string; delivered: boolean } {
  const s = o.status.toLowerCase();
  if (s.startsWith('cancel')) return { st: 'CANCELLED', delivered: false };
  if (/pending|unshipped/.test(s)) return { st: 'READY_TO_SHIP', delivered: false };
  if (/returning to seller/.test(s)) return { st: 'RETURN_REQUESTED', delivered: false };
  if (/returned to seller|rejected|undeliverable|lost/.test(s)) return { st: 'RETURNED', delivered: false };
  if (refunded) return { st: 'RETURNED', delivered: true };
  // Merchant-fulfilled orders often stay "Shipped - Picked Up": a settled sale without a refund is a kept order.
  if (/delivered/.test(s) || settled) return { st: 'DELIVERED', delivered: true };
  return { st: 'DELIVERED', delivered: false };
}

/** Orders + transactions → the inputs of the shared order-wise P&L (storeLines). */
export function amazonToFlipkartShape(orders: AmazonOrder[], tx: AmazonTransactions): { orders: OrderRow[]; settle: Record<string, SettlementSums> } {
  const settle: Record<string, SettlementSums> = {};
  for (const [k, v] of Object.entries(tx.byItem)) settle[k] = { ...v };
  const byOrder: Record<string, SettlementSums> = {};
  for (const [k, v] of Object.entries(tx.byOrder)) byOrder[k] = { ...v };
  // A credit without an order ID that exactly reverses one charge of one order of this month (owner, 9 Dec 2026:
  // e.g. "Adjustment - Other" +140.89 after a -140.89 cancellation charge) goes back to that order.
  const reversed: AmazonTransactions['unassigned'] = [];
  const thisMonth = new Set(orders.map((o) => o.orderId));
  for (const u of tx.unassigned) {
    const hits = [...new Set(tx.charges.filter((c) => thisMonth.has(c.oid) && Math.round((c.total + u.total) * 100) === 0).map((c) => c.oid))];
    if (u.total <= 0 || hits.length !== 1) continue;
    const t = (byOrder[hits[0]] ??= ZERO());
    t.fee += u.total; t.bank += u.total; t.lines++;
    reversed.push(u);
  }
  tx.unassigned = tx.unassigned.filter((u) => !reversed.includes(u));
  const keysOf = new Map<string, string[]>();
  for (const o of orders) { const k = amazonKey(o.orderId, o.sku); const ks = keysOf.get(o.orderId) ?? []; if (!ks.includes(k)) ks.push(k); keysOf.set(o.orderId, ks); }
  for (const [oid, v] of Object.entries(byOrder)) {
    const ks = keysOf.get(oid);
    if (!ks?.length) continue; // an order of another month
    for (const k of ks) {
      const t = (settle[k] ??= ZERO());
      for (const f of Object.keys(t) as (keyof SettlementSums)[]) if (f !== 'lines') t[f] += v[f] / ks.length;
      t.lines += v.lines;
    }
  }
  const rows: OrderRow[] = orders.map((o) => {
    const key = amazonKey(o.orderId, o.sku);
    const t = tx.byItem[key];
    const { st, delivered } = status(o, Boolean(t && t.sale > 0), tx.refunds.has(o.orderId));
    return { orderItemId: key, orderId: o.orderId, orderDate: o.date, status: st, sku: o.sku, qty: o.qty || 1, delivered };
  });
  return { orders: rows, settle };
}

const MON: Record<string, string> = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
/** Amazon names the file after the dates asked ("2026Oct1-2026Nov20CustomUnifiedTransaction.csv"); that beats first/last posting. */
export function rangeFromName(name: string): { from?: string; to?: string } {
  const m = /(\d{4})([A-Z][a-z]{2})(\d{1,2})-(\d{4})([A-Z][a-z]{2})(\d{1,2})/.exec(name);
  if (!m || !MON[m[2]] || !MON[m[5]]) return {};
  return { from: `${m[1]}-${MON[m[2]]}-${m[3].padStart(2, '0')}`, to: `${m[4]}-${MON[m[5]]}-${m[6].padStart(2, '0')}` };
}

/** Several transaction files (e.g. the month and the next 20 days separately); periods must not overlap. */
export function mergeAmazonTransactions(files: AmazonTransactions[]): AmazonTransactions {
  const sorted = [...files].sort((a, b) => (a.from ?? '').localeCompare(b.from ?? ''));
  for (let i = 1; i < sorted.length; i++) if (sorted[i - 1].to && sorted[i].from && sorted[i].from! <= sorted[i - 1].to!) throw new Error(`Amazon Transaction reports overlap (${sorted[i - 1].from}–${sorted[i - 1].to} and ${sorted[i].from}–${sorted[i].to})`);
  const out: AmazonTransactions = { from: sorted[0]?.from ?? null, to: sorted.at(-1)?.to ?? null, byItem: {}, byOrder: {}, refunds: new Set(), unassigned: [], charges: [], rows: 0 };
  for (const f of files) {
    for (const [src, dst] of [[f.byItem, out.byItem], [f.byOrder, out.byOrder]] as const) for (const [k, v] of Object.entries(src)) {
      const t = (dst[k] ??= ZERO());
      for (const x of Object.keys(t) as (keyof SettlementSums)[]) t[x] += v[x];
    }
    f.refunds.forEach((r) => out.refunds.add(r)); out.unassigned.push(...f.unassigned); out.charges.push(...(f.charges ?? [])); out.rows += f.rows;
  }
  return out;
}
