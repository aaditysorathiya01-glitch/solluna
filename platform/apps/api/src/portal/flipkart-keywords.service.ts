import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { Page, Route } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { StorageService } from '../documents/storage.service';
import { PortalBotService } from './portal-bot.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import Anthropic from '@anthropic-ai/sdk';
import { writeXlsx } from '../reports/xlsx-writer';
import { AGENT_MODEL } from '../chat/manager-agent.service';

/**
 * Keyword research (owner, 12 Dec 2026). The owner gives a topic ("floor cleaner"); the bot opens Seller Hub → Growth →
 * NXT Insights → Search Trends, searches the topic, and also reads the matching vertical's Top Searched, Low Competition
 * and Trending lists (the same table the owner uses). Every keyword with weekly search volume ≥ 1,000 goes in the list,
 * sent to the owner chat with an Excel file. Read only.
 */
const TRENDS = 'https://seller.flipkart.com/index.html#dashboard/growth/seller-insights?businessVertical=ALL&section=search_trends';
const MIN_VOLUME = 1000;
const OP = 'Selection_getSearchResultsTableDataV2';

/**
 * Brand rule (owner, 12 Dec 2026): never list another brand's keyword. "stayfree xxl pads" becomes the generic
 * "xxl pads" plus "<our brand> xxl pads"; a keyword that is only a brand ("whisper") is dropped. Haiku marks the brands.
 */
export interface Debranded { query: string; volume: number | null; volumeChange: number | null; ctr: number | null; products: string; from: string; ours: string; inspiredBy: { query: string; volume: number }[] }
export async function splitBrands(queries: string[], ourBrand: string | null): Promise<Map<string, { brand: string | null; generic: string }>> {
  const out = new Map<string, { brand: string | null; generic: string }>();
  const ask = async (list: string[]) => { for (let i = 0; i < list.length; i += 150) {
    const chunk = list.slice(i, i + 150);
    const system = 'You clean Indian e-commerce search keywords. For each keyword, find any BRAND or company name in it (e.g. stayfree, whisper, nua, sofy, everteen, carmesi, paree, plush, azah, lizol, harpic, colin, dettol). '
      + 'Size words (xl, xxl, xxxl), product words, materials, colours, counts and generic adjectives are NOT brands. '
      + `Our own brand is ${ourBrand ? `"${ourBrand}"` : 'unknown'}; our own brand is not "another brand" (return brand null for it). `
      + 'Return only JSON: [{"q": keyword exactly as given, "brand": brand text or null, "generic": the keyword with the brand words removed, trimmed, lowercase, "" if nothing useful is left}].';
    const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 8000, system, messages: [{ role: 'user', content: JSON.stringify(chunk) }] });
    const text = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
    const arr = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1)) as { q: string; brand: string | null; generic: string }[];
    for (const a of arr) if (chunk.includes(a.q)) out.set(a.q, { brand: a.brand?.trim() || null, generic: String(a.generic ?? '').trim().toLowerCase() });
  } };
  await ask(queries);
  const missing = queries.filter((q) => !out.has(q));
  if (missing.length) await ask(missing).catch(() => undefined);
  // Still unchecked after a second try: treat as a brand keyword with nothing generic left, i.e. dropped (never listed unchecked).
  for (const q of queries) if (!out.has(q)) out.set(q, { brand: 'unchecked', generic: '' });
  return out;
}
export function debrand(keep: Kw[], marks: Map<string, { brand: string | null; generic: string }>, ourBrand: string | null) {
  const label = ourBrand ?? '[Your brand]';
  const byQ = new Map<string, Debranded>();
  const dropped: string[] = [];
  const mk = (q: string): Debranded => ({ query: q, volume: null, volumeChange: null, ctr: null, products: '', from: '', ours: `${label.toLowerCase()} ${q}`, inspiredBy: [] });
  for (const k of keep) {
    const m = marks.get(k.query)!;
    if (!m.brand) {
      const d = byQ.get(k.query) ?? mk(k.query);
      Object.assign(d, { volume: k.volume, volumeChange: k.volumeChange, ctr: k.ctr, products: k.products, from: [...k.from].join(', ') });
      byQ.set(k.query, d);
    } else if (m.generic.replace(/[^a-z0-9]/g, '').length < 2) dropped.push(k.query);
    else {
      const d = byQ.get(m.generic) ?? mk(m.generic);
      d.inspiredBy.push({ query: k.query, volume: k.volume });
      byQ.set(m.generic, d);
    }
  }
  const rank = (d: Debranded) => d.volume ?? Math.max(...d.inspiredBy.map((x) => x.volume));
  return { list: [...byQ.values()].sort((a, b) => rank(b) - rank(a)), dropped };
}

export interface Kw { query: string; volume: number; volumeChange: number | null; ctr: number | null; units: string; products: string; from: Set<string> }
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/s$/, '');
/** Flipkart vertical names are CamelCase ("SanitaryPad", "BathroomFloorCleaner"); Shopsy copies are skipped. */
export function matchVerticals(topic: string, suggestions: string[]) {
  const t = norm(topic);
  const words = topic.toLowerCase().split(/\s+/).map((w) => w.replace(/[^a-z0-9]/g, '').replace(/s$/, '')).filter((w) => w.length > 2);
  return [...new Set(suggestions)].filter((v) => !/^shopsy/i.test(v)).filter((v) => {
    const n = norm(v);
    return n.includes(t) || (words.length > 0 && words.every((w) => n.includes(w)));
  });
}

@Injectable()
export class FlipkartKeywordsService implements OnModuleInit {
  private readonly log = new Logger('FlipkartKeywords');
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly storage: StorageService,
    private readonly bot: PortalBotService, private readonly agent: ManagerAgentService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('flipkart_keywords', async (orgId, input) => {
      const topic = String((input as { topic?: string })?.topic ?? '').trim().slice(0, 60);
      if (topic.length < 2) return 'Give a topic, e.g. "floor cleaner".';
      if (!this.bot.configured) return 'Portal bot is not configured.';
      void this.run(orgId, topic).catch((e) => this.log.warn(`keywords ${orgId}: ${(e as Error).message}`));
      return `Started: Flipkart Search Trends for "${topic}". The keyword list (weekly searches ≥ 1,000) and an Excel file will come in this chat in 2–5 minutes.`;
    });
  }

  /** `detail` (optional) is filled with the full kept list and the dropped brand-only keywords (ads plan, 25 Dec 2026). */
  async run(orgId: string, topic: string, post = true, detail?: { keep?: Debranded[]; dropped?: string[] }): Promise<string[]> {
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: 'FLIPKART_KEYWORDS', status: 'RUNNING', input: { topic } } });
    const opened = await this.bot.openPage('ops-flipkart', orgId, 'KEYWORDS');
    const page = opened.holder.page;
    try {
      await this.bot.flipkartLogin(page, orgId);
      const { list, verticals } = await this.read(page, topic);
      const raw = [...list.values()].filter((k) => k.volume >= MIN_VOLUME).sort((a, b) => b.volume - a.volume);
      const org = await this.db.organization.findUnique({ where: { id: orgId }, select: { brandName: true } });
      const ourBrand = org?.brandName?.trim() || null;
      const marks = raw.length ? await splitBrands(raw.map((x) => x.query), ourBrand) : new Map();
      const { list: keep, dropped } = debrand(raw, marks, ourBrand);
      if (detail) { detail.keep = keep; detail.dropped = dropped; }
      const pct = (n: number | null) => (n === null ? '' : `${n > 0 ? '+' : ''}${n}%`);
      const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K` : String(n));
      const insp = (d: Debranded) => d.inspiredBy.map((x) => `${x.query} (${k(x.volume)})`).join(', ');
      const rows = keep.map((d) => [d.query, d.ours, d.volume ?? '', pct(d.volumeChange), d.ctr === null ? '' : `${(d.ctr * 100).toFixed(2)}%`, d.products, insp(d), d.from]);
      const xls = writeXlsx([{ name: 'Keywords', rows: [['Keyword (no other brand)', 'With our brand', 'Own weekly searches', 'Change vs last week', 'Click rate', 'No. of products shown', 'Inspired by (other brand, weekly searches)', 'Found in'], ...rows], widths: [30, 36, 18, 18, 12, 20, 50, 34], boldRows: [0] },
        { name: 'Brand-only (dropped)', rows: [['Keyword'], ...dropped.map((q) => [q])], widths: [34], boldRows: [0] }]);
      const safe = topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
      const doc = await this.db.$transaction(async (tx) => tx.document.create({ data: { organizationId: orgId, kind: 'REPORT', title: `Flipkart keywords: ${topic} (${day})`, fileName: `flipkart-keywords-${safe}-${day}.xlsx`, visibility: 'INTERNAL', fileKey: await this.storage.put(xls, tx), sha256: createHash('sha256').update(xls).digest('hex'), mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', sizeBytes: xls.length, uploadedById: 'portal-bot' } }));
      const line = (x: Debranded, i: number) => `${i + 1}. ${x.query}` + (x.volume !== null
        ? ` · ${k(x.volume)}/week${x.volumeChange !== null ? ` (${pct(x.volumeChange)})` : ''} · click ${x.ctr === null ? '-' : `${(x.ctr * 100).toFixed(1)}%`} · products ${x.products}`
        : ' · own searches not in list')
        + (x.inspiredBy.length ? ` · from ${insp(x)}` : '');
      const body = keep.length
        ? [`Flipkart keywords for "${topic}" (last 7 days, weekly searches ≥ 1,000): ${keep.length} keywords, no other brand's name.`,
          `Other-brand keywords were turned into generic ones${ourBrand ? ` (use with "${ourBrand}", e.g. "${keep[0].ours}")` : ' (add your brand name in front; set Brand name in the profile to fill it in)'}. ${dropped.length} brand-only keywords dropped.`,
          verticals.length ? `Verticals read: ${verticals.join(', ')} (Top Searched, Low Competition, Trending) + keyword search.` : 'No matching vertical found; keyword search only.',
          '', ...keep.slice(0, 40).map(line),
          keep.length > 40 ? `…and ${keep.length - 40} more in the Excel file.` : ''].filter((l) => l !== null).join('\n')
        : `No Flipkart keyword for "${topic}" has 1,000+ weekly searches (found ${list.size} below that). Try a broader topic.`;
      const att = [{ id: doc.id, fileName: doc.fileName, mimeType: doc.mimeType }];
      if (post) await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', body, attachments: att as unknown as Prisma.InputJsonValue } });
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'DONE', listingRef: doc.id, input: { topic, verticals, found: list.size, kept: keep.length, dropped: dropped.length } } });
      await this.audit.log({ action: 'owner_chat.skill', entity: 'Document', entityId: doc.id, organizationId: orgId, after: { skill: 'flipkart_keywords', topic, kept: keep.length } });
      return keep.map((d) => d.query);
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 500);
      const png = await page.screenshot({ type: 'png' }).catch(() => null);
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: msg, shots: png ? ([{ step: 'Stopped here', png: png.toString('base64') }] as unknown as Prisma.InputJsonValue) : undefined } }).catch(() => undefined);
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Keyword research for "${topic}" failed: ${msg}` } });
      return [];
    } finally { await opened.close(); }
  }

  /** Search Trends: the topic search plus each matching vertical's three tabs, 200 rows per request. */
  private async read(page: Page, topic: string) {
    const list = new Map<string, Kw>();
    const suggestions: string[] = [];
    let pending: { filterBy: string; pill: string } | null = null;
    let label = `search "${topic}"`;
    let got = 0;
    await page.route('**/napi/graphql**', async (route: Route) => {
      const req = route.request();
      const body = req.postData() ?? '';
      if (req.method() === 'POST' && body.includes(`"${OP}"`)) {
        try {
          const j = JSON.parse(body);
          j.variables.pageSize = 200;
          j.variables.pageNo = 1;
          if (pending) { j.variables.filterBy = pending.filterBy; j.variables.filterOn = 'top_vertical'; j.variables.searchBy = ''; }
          return route.continue({ postData: JSON.stringify(j) });
        } catch { /* as is */ }
      }
      return route.continue();
    });
    page.on('response', (r) => {
      if (!r.url().includes('/napi/graphql')) return;
      const body = r.request().postData() ?? '';
      if (!body.includes('getSearchResultsTableData')) return;
      void r.json().then((j) => {
        const data = (j?.data?.getSearchResultsTableDataV2?.globalData ?? []) as Record<string, unknown>[];
        if (body.includes('"autoSuggestion":1')) { for (const d of data) if (typeof d.query === 'string') suggestions.push(d.query); return; }
        if (!body.includes(`"${OP}"`)) return;
        got++;
        for (const d of data) {
          const q = String(d.query ?? '').trim().toLowerCase();
          if (!q || typeof d.volume !== 'number') continue;
          const cur = list.get(q) ?? { query: q, volume: d.volume, volumeChange: typeof d.volumeChange === 'number' ? d.volumeChange : null, ctr: typeof d.ctr === 'number' ? d.ctr : null, units: String(d.units ?? ''), products: String(d.avgNumberOfProducts ?? ''), from: new Set<string>() };
          cur.volume = Math.max(cur.volume, d.volume);
          cur.from.add(label);
          list.set(q, cur);
        }
      }, () => undefined);
    });
    const waitGot = async (n: number, ms = 20_000) => { for (let i = 0; i < ms / 500 && got < n; i++) await page.waitForTimeout(500); };

    await page.goto(TRENDS, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const box = page.locator('input[placeholder*="Search keywords"]').first();
    await box.waitFor({ timeout: 60_000 });
    await page.waitForTimeout(2000);
    await this.bot.dismissPopups(page);
    await box.click();
    await box.pressSequentially(topic, { delay: 80 });
    await page.waitForTimeout(3000);
    const before = got;
    await box.press('Enter');
    await waitGot(before + 1);
    if (got === before) throw new Error('Flipkart Search Trends did not return results for the topic');

    // Each matching vertical: reload the page with it selected; the request is pointed at that vertical, three tabs.
    const verticals = matchVerticals(topic, suggestions).slice(0, 4);
    for (const v of verticals) {
      const snake = v.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      for (const [pill, tab] of [['Top Searched', null], ['Low Competition', 'Low Competition'], ['Trending', 'Trending']] as const) {
        pending = { filterBy: v, pill };
        label = `${v} · ${pill}`;
        const n = got;
        if (!tab) {
          await page.goto(`${TRENDS}&selectedVertical=${snake}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }); // hash change alone may not refetch
        } else {
          await page.getByText(tab, { exact: true }).first().click({ timeout: 10_000 }).catch(() => undefined);
        }
        await waitGot(n + 1);
      }
    }
    pending = null;
    return { list, verticals };
  }
}
