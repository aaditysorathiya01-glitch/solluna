import Anthropic from '@anthropic-ai/sdk';
import type { FkRow, FkTab } from './fk-listing-form';
import { AGENT_MODEL } from '../chat/manager-agent.service';

/**
 * What goes into each field of Flipkart's product details page (owner, 29 Nov 2026):
 * 1. the client's own form (selling info, package, tax, manufacturing, and the optional General fields) — by Flipkart label;
 * 2. the client's answers to "Information needed" (a previous run's questions);
 * 3. the rest from the product name + description, chosen with Haiku: only what the text supports or what is
 *    plainly true for this kind of product, and only Flipkart's own options for dropdowns;
 * 4. what the text does not cover, or is risky to guess (colour, licence / registration numbers, barcodes, dates,
 *    weights, maker addresses…), becomes a question for the client (only for mandatory fields; optional ones stay blank).
 */
export interface Planned { value: string; unit?: string; source: 'client' | 'answer' | 'description' | 'fixed' | 'na'; why?: string }
export interface Question { key: string; tab: FkTab; label: string; kind: FkRow['kind']; options?: string[]; unitOptions?: string[]; unit?: string; help?: string; why: string; required: boolean }
export const rowKey = (r: { tab: FkTab; label: string }) => `${r.tab}:${r.label}`;

const n = (s: string) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Flipkart label (normalised, start of label) → client form key, per tab. Units are the client form's units. */
const CLIENT: { tab?: FkTab; re: RegExp; key: string; unit?: string }[] = [
  { tab: 'tab_selling_info', re: /^seller sku/, key: 'sellerSku' },
  { tab: 'tab_selling_info', re: /^listing status/, key: 'listingStatus' },
  { tab: 'tab_selling_info', re: /^mrp/, key: 'mrp' },
  { tab: 'tab_selling_info', re: /selling price/, key: 'sellingPrice' },
  { tab: 'tab_selling_info', re: /^minimum order quantity/, key: 'minOrderQty' },
  { tab: 'tab_selling_info', re: /^ful+fil+ment by/, key: 'fulfilmentBy' },
  { tab: 'tab_selling_info', re: /^procurement type/, key: 'procurementType' },
  { tab: 'tab_selling_info', re: /^procurement sla/, key: 'procurementSlaDays' },
  { tab: 'tab_selling_info', re: /^stock/, key: 'stock' },
  { tab: 'tab_selling_info', re: /^shipping provider/, key: 'shippingProvider' },
  { tab: 'tab_selling_info', re: /^local/, key: 'localHandlingFee' },
  { tab: 'tab_selling_info', re: /^zonal/, key: 'zonalHandlingFee' },
  { tab: 'tab_selling_info', re: /^national/, key: 'nationalHandlingFee' },
  { tab: 'tab_selling_info', re: /^length/, key: 'lengthCm' },
  { tab: 'tab_selling_info', re: /^breadth/, key: 'breadthCm' },
  { tab: 'tab_selling_info', re: /^height/, key: 'heightCm' },
  { tab: 'tab_selling_info', re: /^weight/, key: 'weightKg' },
  { tab: 'tab_selling_info', re: /^hsn/, key: 'hsn' },
  { tab: 'tab_selling_info', re: /^luxury cess/, key: 'luxuryCessPct' },
  { tab: 'tab_selling_info', re: /^tax code/, key: 'taxCode' },
  { tab: 'tab_selling_info', re: /^country of origin/, key: 'countryOfOrigin' },
  { tab: 'tab_selling_info', re: /^manufacturer details/, key: 'manufacturerDetails' },
  { tab: 'tab_selling_info', re: /^packer details/, key: 'packerDetails' },
  { tab: 'tab_selling_info', re: /^importer details/, key: 'importerDetails' },
  { tab: 'tab_selling_info', re: /^manufacturing date/, key: 'manufacturingDate' },
  { tab: 'tab_selling_info', re: /^shelf life/, key: 'shelfLifeMonths' },
  { re: /^ean ?upc|^ean\b/, key: 'eanUpc' },
  { re: /^key features/, key: 'keyFeatures' },
  { re: /^search keywords/, key: 'searchKeywords' },
  { re: /^maximum shelf life/, key: 'maxShelfLifeMonths', unit: 'Months' },
  { re: /^manufacturing process/, key: 'manufacturingProcess' },
  { tab: 'tab_optional_product_info', re: /^height/, key: 'productHeightCm', unit: 'cm' },
  { tab: 'tab_optional_product_info', re: /^width/, key: 'productWidthCm', unit: 'cm' },
  { tab: 'tab_optional_product_info', re: /^depth/, key: 'productDepthCm', unit: 'cm' },
  { re: /^other dimensions/, key: 'otherDimensions' },
  { re: /^items included|^in the box/, key: 'itemsIncluded' },
  { re: /^other features/, key: 'otherFeatures' },
];
const FIXED: Record<string, string> = { fulfilmentBy: 'Seller', shippingProvider: 'Flipkart' };

/** Flipkart option that means the same as the client's value ("GST_18" → "GST_18", "18%" → "GST_18", "seller" → "Seller"). */
export function matchOption(options: string[] | undefined, v: string): string | null {
  if (!options?.length) return v;
  const w = n(v);
  return options.find((o) => n(o) === w) ?? options.find((o) => n(o).replace(/ /g, '') === w.replace(/ /g, ''))
    ?? (w.length >= 3 ? options.find((o) => n(o).startsWith(w)) : undefined)
    ?? (/^\d+$/.test(w) ? options.find((o) => n(o) === `gst ${w}` || n(o).endsWith(` ${w}`)) : undefined) ?? null;
}

/** "NA" in the form Flipkart accepts for this field, or null when it cannot take one. */
export function naValue(r: FkRow): string | null {
  if (/ean|upc|barcode|gtin|url/i.test(r.label)) return null;
  if (r.kind === 'text' || r.kind === 'textarea' || r.kind === 'tags') return 'NA';
  if (r.kind === 'single' || r.kind === 'multi') return r.options?.find((o) => /^(na|n\/a|not applicable)$/i.test(o.trim())) ?? null;
  return null;
}

/** Steps 1 + 2: values from the client's form and answers. Values Flipkart cannot take become questions. */
export function fromClient(rows: FkRow[], data: Record<string, unknown>, answers: Record<string, { value: string; unit?: string }>) {
  const plan = new Map<string, Planned>();
  const problems: { row: FkRow; why: string }[] = [];
  for (const r of rows) {
    const k = rowKey(r);
    const a = answers[k];
    if (a?.value?.trim()) { plan.set(k, { value: a.value.trim(), unit: a.unit, source: 'answer' }); continue; }
    // Owner, 30 Nov 2026: an optional field the client left blank (and the description could not fill) gets "NA", not a
    // blank. Not where Flipkart cannot take it: numbers, dates, a dropdown without an NA option, or EAN/UPC (Flipkart:
    // "if not applicable, leave it blank"). Mandatory fields are never given NA: they stay with the client.
    if (a && !a.value?.trim() && !r.required && !r.value) { const na = naValue(r); if (na) plan.set(k, { value: na, source: 'na' }); continue; }
    const m = CLIENT.find((c) => (!c.tab || c.tab === r.tab) && c.re.test(n(r.label)));
    if (!m) continue;
    const raw = data[m.key] ?? FIXED[m.key];
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    let value = String(raw).trim();
    if (r.kind === 'single' || r.kind === 'multi') {
      const vals = r.kind === 'multi' ? value.split(/\s*,\s*/) : [value];
      const got = vals.map((v) => matchOption(r.options, v));
      if (got.some((g) => !g)) { problems.push({ row: r, why: `Flipkart does not offer “${value}” here` }); continue; }
      value = got.join(', ');
    }
    let unit: string | undefined;
    if (m.unit && r.unitOptions?.length) unit = matchOption(r.unitOptions, m.unit) ?? undefined;
    plan.set(k, { value, unit, source: FIXED[m.key] && !data[m.key] ? 'fixed' : 'client' });
  }
  return { plan, problems };
}

/** Labels never guessed from the text (owner: colour, licence no. … are asked). */
const NEVER_GUESS = /colou?r|shade|licen[cs]e|registration|certif|fssai|bis\b|isi\b|ean|upc|barcode|gtin|batch|expiry|manufactur(ing|ed) date|best before|model number|manufacturer|packer|importer|warranty|weight|net quantity|quantity|volume|capacity|dimension|length|width|height|depth|breadth|size/i;

/** Step 3: Haiku fills from the product name + description; returns values + questions (+ token use for the cost log). */
export async function fromDescription(rows: FkRow[], product: { vertical: string; brand: string; title: string; description: string; general: Record<string, unknown>; usedModelNames?: string[] }) {
  if (!rows.length) return { fill: new Map<string, Planned>(), ask: [] as { key: string; why: string }[], usage: { input_tokens: 0, output_tokens: 0 } };
  const list = rows.map((r, i) => {
    const opts = r.options?.length ? ` options=[${r.options.slice(0, 80).join(' | ')}]` : '';
    const units = r.unitOptions?.length ? ` units=[${r.unitOptions.join(' | ')}]` : r.unit ? ` unit=${r.unit}` : '';
    return `${i + 1}. ${r.label}${r.required ? ' (MANDATORY)' : ' (optional)'} type=${r.kind}${opts}${units}${r.help ? ` help="${r.help.slice(0, 120)}"` : ''}`;
  }).join('\n');
  const system = [
    'You fill a Flipkart product listing form for a seller, using ONLY the seller\'s product name, description and details below.',
    'Rules:',
    '- Fill a field only when the text states it, or when it is plainly true for every product of this kind (e.g. a floor cleaner is "Suitable For: Floor"). Never invent facts, numbers, codes or claims.',
    '- For type single, the value must be exactly one of the options. For type multi, a comma-separated list of options. For tags, values separated by " ; ".',
    '- Do NOT guess: colour/shade, licence, registration or certification numbers, barcodes (EAN/UPC), batch, dates, net quantity, volume, weight, sizes or dimensions, model numbers, manufacturer/packer/importer details, warranty — unless the text states them exactly.',
    '- A value from the seller that looks physically wrong for this product (e.g. a sanitary pad 100 mm thick, a 1 L bottle weighing 50 kg): do not fill it; put it in "ask" quoting the value and why it looks wrong, so the seller confirms it.',
    '- Model Name: the product name without the brand, short (e.g. "Cera Clean Floor Cleaner"). Owner rule (14 Dec 2026): every listing gets its own model name, the same name made slightly different, e.g. by adding the size, variant, pack or a use ("Cera Clean Floor Cleaner Lavender 1L"). It must not equal any model name already used by this seller (listed below).',
    '- Description fields: rewrite the seller\'s description in clean, factual English (no claims they did not make, no prices, no other brands).',
    '- Key features / highlights: short points taken from the description.',
    '- A MANDATORY field you cannot fill safely goes to "ask" with a short reason the seller will understand (e.g. "Colour is not mentioned in your description").',
    '- An optional field you cannot fill safely: leave it out.',
    '- Never write placeholders such as NA, N/A, none, unknown or "-" for a MANDATORY field: put it in "ask" instead.',
    'Reply with JSON only: {"fill":[{"n":<field number>,"value":"...","unit":"<one of units, if any>","why":"<short source, e.g. description says 1 L>"}],"ask":[{"n":<field number>,"why":"..."}]}',
  ].join('\n');
  const general = Object.entries(product.general).filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '').map(([k, v]) => `${k}: ${String(v).slice(0, 300)}`).join('\n');
  const user = `Category: ${product.vertical}\nBrand: ${product.brand}\nProduct name: ${product.title}\nDescription:\n${product.description.slice(0, 5000)}\n${general ? `\nOther details from the seller:\n${general}\n` : ''}${product.usedModelNames?.length ? `\nModel names this seller already used (never repeat one):\n${product.usedModelNames.slice(0, 60).join('\n')}\n` : ''}\nForm fields:\n${list}`;
  const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 8000, output_config: { effort: 'low' }, system, messages: [{ role: 'user', content: user }] });
  const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('');
  const json = /\{[\s\S]*\}/.exec(text)?.[0] ?? '{}';
  let parsed: { fill?: { n: number; value: string; unit?: string; why?: string }[]; ask?: { n: number; why: string }[] } = {};
  try { parsed = JSON.parse(json); } catch { parsed = {}; }
  const fill = new Map<string, Planned>();
  const ask: { key: string; why: string }[] = [];
  for (const f of parsed.fill ?? []) {
    const r = rows[Number(f.n) - 1];
    if (!r || f.value === undefined || f.value === null || String(f.value).trim() === '') continue;
    let value = String(f.value).trim();
    // A placeholder is not an answer: mandatory → ask the client; optional → leave for the NA rule after the client.
    if (/^(n\/?a|none|unknown|not (stated|mentioned|specified|applicable)|-+)$/i.test(value)) { if (r.required) ask.push({ key: rowKey(r), why: `${r.label} is not in your description` }); continue; }
    // Safety net: risky fields are never taken from a guess unless the description itself contains the value.
    if (NEVER_GUESS.test(r.label) && !`${product.title} ${product.description}`.toLowerCase().includes(value.toLowerCase().split(/[ ,;]/)[0]) && !/^model name/i.test(r.label)) {
      if (r.required) ask.push({ key: rowKey(r), why: `${r.label} is not stated in your description` });
      continue;
    }
    if (r.kind === 'single' || r.kind === 'multi') {
      const got = (r.kind === 'multi' ? value.split(/\s*,\s*/) : [value]).map((v) => matchOption(r.options, v)).filter((x): x is string => Boolean(x));
      if (!got.length) { if (r.required) ask.push({ key: rowKey(r), why: `Please choose ${r.label}` }); continue; }
      value = (r.kind === 'multi' ? [...new Set(got)] : got.slice(0, 1)).join(', ');
    }
    if (r.kind === 'number' && !Number.isFinite(Number(value))) { if (r.required) ask.push({ key: rowKey(r), why: `${r.label} must be a number` }); continue; }
    const unit = f.unit && r.unitOptions?.length ? matchOption(r.unitOptions, f.unit) ?? undefined : undefined;
    fill.set(rowKey(r), { value, unit, source: 'description', why: f.why?.slice(0, 160) });
  }
  for (const a of parsed.ask ?? []) { const r = rows[Number(a.n) - 1]; if (r && !fill.has(rowKey(r))) ask.push({ key: rowKey(r), why: String(a.why ?? '').slice(0, 200) || `${r.label} is needed` }); }
  return { fill, ask, usage: res.usage };
}

export function question(r: FkRow, why: string): Question {
  return { key: rowKey(r), tab: r.tab, label: r.label, kind: r.kind, options: r.options?.slice(0, 200), unitOptions: r.unitOptions, unit: r.unit, help: r.help || undefined, why, required: r.required };
}

/** Owner, 14 Dec 2026: every new listing gets its own model name, the same name made slightly different. */
export function uniqueModelName(name: string, used: string[], sku: string) {
  // Never cut inside a word (22 Dec 2026: a 72-character name went out ending in "Maxi Cottony, Le").
  const full = name.replace(/\s+/g, ' ').trim();
  const clean = full.length <= 100 ? full : full.slice(0, 101).replace(/\s+\S*$/, '').replace(/[\s,;|-]+$/, '');
  const taken = new Set(used.map((u) => u.toLowerCase().trim()));
  if (!taken.has(clean.toLowerCase())) return clean;
  const tag = sku.replace(/[^a-z0-9]/gi, '').slice(-4).toUpperCase();
  for (const c of [tag && `${clean} ${tag}`, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${clean} V${n}`)].filter(Boolean) as string[]) if (!taken.has(c.toLowerCase())) return c;
  return `${clean} ${Date.now().toString(36).slice(-4).toUpperCase()}`;
}

/** Owner, 14 Dec 2026: Haiku makes each copy's model name: the same name, slightly different, never one already used. */
/** Owner, 15 Dec 2026: keep only keywords a buyer of THIS product would search (Search Trends lists the whole category). */
export async function relevantKeywords(product: { title: string; description: string; vertical: string }, keywords: string[]): Promise<string[]> {
  if (!keywords.length) return keywords;
  const system = 'You check marketplace search keywords for one product. Keep a keyword only if a shopper typing it would want THIS product (same kind of product and use). Drop keywords for other products (bike/car polish for a floor cleaner, food, colours alone, other sizes only like "5 litre" when the product is 1 L, machines). Order "keep" best match first (the keyword that names exactly this product first). Reply with JSON only: {"keep":["..."]} using the keywords exactly as given.';
  const user = `Product: ${product.title}\nCategory: ${product.vertical}\nDescription: ${product.description.slice(0, 800)}\n\nKeywords:\n${keywords.join('\n')}`;
  const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 6000, output_config: { effort: 'low' }, system, messages: [{ role: 'user', content: user }] });
  const text = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
  const m = /\{[\s\S]*\}/.exec(text);
  const given = new Set(keywords.map((k) => k.toLowerCase().trim()));
  const keep = [...new Set((((m ? JSON.parse(m[0]) : {}) as { keep?: string[] }).keep ?? []).map((k) => k.toLowerCase().trim()))].filter((k) => given.has(k));
  if (!keep.length) throw new Error('keyword check returned nothing');
  return keep;
}

/** Owner, 15 Dec 2026: the brand names a buyer may type: main brand, sub-brand and product line ("pidilite", "roff", "roff cera clean"). */
export async function brandTerms(product: { title: string; brand: string; description: string }): Promise<string[]> {
  const system = 'From a product title, list the brand names a shopper might type: the main brand, any sub-brand and the product line name, lower case, most specific last. Example: title "Roff Cera Clean Tile Cleaner 1 L", brand "Pidilite" → ["pidilite","roff","roff cera clean"]. Never include generic words (cleaner, liquid, sizes). Reply with JSON only: {"brands":[...]}';
  const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 2000, output_config: { effort: 'low' }, system, messages: [{ role: 'user', content: `Brand: ${product.brand}\nTitle: ${product.title}\nDescription: ${product.description.slice(0, 300)}` }] });
  const text = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
  const m = /\{[\s\S]*\}/.exec(text);
  const list = ((m ? JSON.parse(m[0]) : {}) as { brands?: string[] }).brands ?? [];
  return [...new Set([product.brand, ...list].map((x) => String(x ?? '').toLowerCase().replace(/\s+/g, ' ').trim()).filter((x) => x.length >= 2))].slice(0, 4);
}

/** Owner, 15 Dec 2026: SKU base when the client leaves Seller SKU blank: the seller's own pattern if one fits, else BRAND SIZE QTYxPACKS. */
export async function skuBase(product: { title: string; brand: string; details: string }, known: string[]) {
  const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 1500, output_config: { effort: 'low' },
    system: 'You choose the SKU base for a new marketplace listing. If the seller\'s existing SKUs show a pattern for this same kind of product (for example "1L", "1L X 2", "KOTONS XXL 40X1"), reuse that pattern for this product\'s size and pack. Otherwise build BRAND SIZE QTYxPACKS in capitals, e.g. "KOTONS XXL 40X1" (40 pads, 1 pack) or "ROFF 1L 1X1". Use only facts in the product details. Never add the trailing " - N" number. Reply with the base only.',
    messages: [{ role: 'user', content: `Brand: ${product.brand}\nProduct: ${product.title}\nDetails: ${product.details.slice(0, 1500)}\nSeller's existing SKUs:\n${known.slice(0, 150).join('\n') || '-'}` }] });
  const base = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('').split('\n')[0].replace(/^["']|["']$/g, '').replace(/\s*-\s*\d+\s*$/, '').trim();
  return { base, usage: res.usage };
}

/** Owner, 15 Dec 2026: every copy gets its own description wording; the facts stay exactly the same. */
export async function variantDescription(text: string, used: string[]) {
  const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 5000, output_config: { effort: 'low' },
    system: 'Rewrite this Flipkart product description so it reads a little differently: reorder sentences, use other plain words, keep every fact, number, size, count, feature and claim exactly as given. Add nothing new, remove nothing important, no brand names that are not already in it, no markdown. Keep about the same length. Reply with the description only.',
    messages: [{ role: 'user', content: `Description:\n${text.slice(0, 4000)}\n\nOther wordings already used (be different from these):\n${used.slice(0, 5).map((u) => u.slice(0, 600)).join('\n---\n') || '-'}` }] });
  return { text: res.content.map((c) => (c.type === 'text' ? c.text : '')).join('').trim(), usage: res.usage };
}

/** Haiku thinks before it answers and that counts in max_tokens: every call here leaves room for it (a 60-token cap gave empty names, 22 Dec 2026). */
export async function variantModelName(base: string, used: string[], product: string, details = '', brands: string[] = []) {
  // Owner, 15 Dec 2026: names read like the owner's examples for KOTONS XXL pads ("Maxi Cottony Leak Lock Gel Sanitary
  // Pads for Women XXL 320mm", "Extra Long 320mm Sanitary Pads with Leak Lock Gel Technology", "Leak Lock Gel Sanitary
  // Pads for Women, Maxi Cottony XXL"): the product type plus its real features, size and count, worded differently each time.
  const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 2000, output_config: { effort: 'low' },
    system: 'You write one Flipkart "Model Name" for a seller. Write it like these examples (for XXL sanitary pads): "Maxi Cottony Leak Lock Gel Sanitary Pads for Women XXL 320mm"; "Leak Lock Gel Maxi Cottony Extra Long Pads for Women 320mm"; "XXL 320mm Maxi Cottony Sanitary Pads with Leak Lock Gel"; "Extra Long 320mm Sanitary Pads with Leak Lock Gel Technology"; "Maxi Cottony Soft Sanitary Pads for Women XXL 40 Count". That is: the product type plus 2 to 4 true details taken only from the product name, description or key features (size, length, count, technology, material, softness, use), worded and ordered differently from every used name. Never invent a detail. Never use a brand, sub-brand or company name. Never equal or nearly copy a name in the used list. 35 to 65 characters. Reply with the name only.',
    messages: [{ role: 'user', content: `Earlier model name: ${base}\nProduct: ${product}\n${brands.length ? `Brand words to leave out: ${brands.join(', ')}\n` : ''}${details ? `Description and key features (details you may use):\n${details.slice(0, 2500)}\n` : ''}Already used (never repeat):\n${used.slice(0, 80).join('\n') || '-'}` }] });
  let name = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('').split('\n')[0].replace(/^["']|["']$/g, '').trim();
  for (const b of brands) if (b.trim().length > 2) name = name.replace(new RegExp(`\\b${b.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'ig'), '').replace(/\s{2,}/g, ' ').trim();
  return { name: name || base, usage: res.usage };
}
