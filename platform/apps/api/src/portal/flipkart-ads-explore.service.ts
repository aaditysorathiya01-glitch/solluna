import { pace } from '../common/pace';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Page } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { EntitlementsService } from '../features/entitlements.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { PortalBotService, isBlocked } from './portal-bot.service';
import { FLIPKART_PAGES } from './flipkart-map';

/**
 * Learn the Flipkart Ads section (owner, 25 Dec 2026: "khud Ads section mein jao aur sab seekh lo ... sirf aakhri Create
 * campaign wala button mat dabana"). The bot opens every allowed Ads page, clicks every tab on it, opens the create-campaign
 * form from the campaign list, records each step's fields, options, buttons and the page's own requests, tries each campaign
 * type option, and presses Next at most twice with the form EMPTY (to see what is required). It never presses a final or
 * changing button: create / launch / submit / save / publish / confirm / pay / wallet / delete / pause / edit / apply...
 * (BLOCK), except the one button that OPENS the form on the campaign list page. The wallet page stays blocked (payments).
 * Result: a PortalRun (kind FLIPKART_ADS_EXPLORE, screenshots), a summary in the owner's private chat, and the learned text
 * in the server log (prefix [ads-explore]) so the daily run can write the campaign skill from it. Read only by design.
 */
export const EXPLORE_KIND = 'FLIPKART_ADS_EXPLORE';
/** Raised when the learning steps change, so that the new steps are tried the same day. */
const LEARN_VERSION = 2;
// Owner, 25 Dec 2026: the bot never adds money to the ads wallet and never turns on Pay Later. Every ads bot uses this list.
export const ADS_MONEY = /pay[\s-]*later|pay[\s-]*after|\bcredit\b|wallet|recharge|top[\s-]*up|add\s+(money|funds|balance)/i;
const BLOCK = /\b(create|creating|launch|launching|submit|publish|save|confirm|pay|payment|add money|recharge|top ?-?up|wallet|delete|remove|pause|resume|stop|start|activate|deactivate|archive|discard|apply|buy|place|send|accept|redeem|withdraw|update|edit|duplicate|copy|clone|enable|disable|opt[ -]?in|opt[ -]?out|go live|finish|done|agree|request|download|upload|logout|log out|yes|ok|okay|proceed|claim|avail|subscribe|book|register|allow)\b/i;
const OPEN_FORM = /^\s*(\+\s*)?(create|new|add)\s+(a\s+)?(new\s+)?campaigns?\s*$/i; // Flipkart's button reads "Create Campaigns" (learned 25 Dec 2026)
const NEXT = /^\s*(next|continue)\s*(→|>)?\s*$/i;
/** IST minutes of the day between the daily runs (profile check, labels, stock, SPF). */
const QUIET: [number, number][] = [[7 * 60, 8 * 60 + 2], [9 * 60 + 15, 9 * 60 + 45], [11 * 60 + 50, 12 * 60 + 40], [14 * 60, 15 * 60 + 40], [16 * 60 + 25, 17 * 60 + 40]];
const quietNow = () => { const d = new Date(Date.now() + 330 * 60_000), m = d.getUTCHours() * 60 + d.getUTCMinutes(); return QUIET.some(([a, b]) => m >= a && m <= b); };
/** A request that would save something on Flipkart Ads (a GraphQL mutation). The learning bot never lets one leave the browser. */
export const isAdsWrite = (url: string, body: string | null) => /\/fed-ads\//i.test(url) && /"query"\s*:\s*"\s*mutation\b|\bmutation\s+\w+\s*[({]/i.test(body ?? '');

interface Field { tag: string; type: string; name: string; label: string; placeholder: string; required: boolean; options: string[] }
interface Seen { step: string; url: string; text: string; clickables: string[]; fields?: Field[] }

@Injectable()
export class FlipkartAdsExploreService implements OnModuleInit {
  private readonly log = new Logger('AdsExplore');
  private running = false;
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly ent: EntitlementsService, private readonly bot: PortalBotService, private readonly agent: ManagerAgentService) {}

  onModuleInit() {
    this.agent.ownerActions.set('explore_flipkart_ads', async (orgId) => {
      if (this.running) return 'The Ads learning run is already going.';
      void this.explore(orgId, 'owner chat').catch((e) => this.log.warn(`explore: ${(e as Error).message}`));
      return 'Started: the bot is learning the Flipkart Ads section (all pages, tabs and the create-campaign form, no final button pressed). The summary comes in this chat in about 10-15 minutes.';
    });
    if (process.env.ADS_EXPLORE === 'off') return;
    // Between the daily bot runs, until the whole form is learned: a minute after a start, and later the same day (1 Jan 2027).
    const auto = () => this.auto().catch((e) => this.log.warn(`explore auto: ${(e as Error).message}`));
    setTimeout(() => { void auto(); }, 60_000).unref();
    pace.every(20 * 60_000, auto);
  }

  private async auto() {
    if (this.running || !this.bot.configured || !quietNow()) return;
    // Learned = a run in the last 30 days that reached the last step of the PLA form. Otherwise one try a day with the same learning code.
    const recent = await this.db.portalRun.findMany({ where: { kind: EXPLORE_KIND, createdAt: { gt: new Date(Date.now() - 30 * 86_400_000) } }, orderBy: { createdAt: 'desc' }, take: 20, select: { status: true, createdAt: true, input: true } });
    if (recent.some((r) => r.createdAt.getTime() > Date.now() - ((r.input as { v?: number } | null)?.v === LEARN_VERSION ? 20 * 3_600_000 : 30 * 60_000) || (r.status === 'DONE' && ((r.input as { pages?: Seen[] } | null)?.pages ?? []).some((x) => x.step.startsWith('PLA review'))))) return;
    const orgs = await this.db.organization.findMany({ where: { subscriptions: { some: { status: { in: ['ACTIVE', 'GRACE_PERIOD'] } } }, marketplaceAccounts: { some: { marketplace: 'FLIPKART' } } }, select: { id: true } });
    for (const o of orgs) if (this.ent.check(await this.ent.context(o.id), 'ADS_MANAGEMENT').allowed) return this.explore(o.id, 'auto after deploy');
  }

  async explore(orgId: string, by: string) {
    if (this.running) return;
    this.running = true;
    try { await this.learn(orgId, by); } finally { this.running = false; }
  }

  private async learn(orgId: string, by: string) {
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: EXPLORE_KIND, status: 'RUNNING', input: { by, v: LEARN_VERSION } } });
    const seen: Seen[] = [];
    const shots: { step: string; png: string }[] = [];
    const reqs = new Map<string, string>();
    const opened = await this.bot.openPage('ops-flipkart', orgId, 'ADS').catch(async (e: Error) => {
      const error = `browser did not open: ${e.message.split('\n')[0].slice(0, 300)}`;
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error } }).catch(() => undefined);
      this.log.warn(`[ads-explore] ${run.id} FAILED: ${error}`);
      return null;
    });
    if (!opened) return;
    const page = opened.holder.page;
    page.on('request', (q) => {
      const u = q.url();
      if (!/seller\.flipkart\.com\/(napi|fed-ads|ads|api)/i.test(u) || /\.(js|css|png|svg|woff2?)(\?|$)/.test(u)) return;
      const k = `${q.method()} ${u.replace(/^https:\/\/seller\.flipkart\.com/, '').slice(0, 160)}${/"operationName":"(\w+)"/.exec(q.postData() ?? '')?.[1] ? ` ${/"operationName":"(\w+)"/.exec(q.postData() ?? '')![1]}` : ''}`;
      if (reqs.size < 150 && !reqs.has(k)) reqs.set(k, (q.postData() ?? '').slice(0, 1500));
    });
    const snap = async (step: string, withFields = false, shot = false): Promise<Seen> => {
      await this.bot.dismissPopups(page).catch(() => undefined);
      const text = (await page.locator('body').innerText({ timeout: 15_000 }).catch(() => '')).replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim().slice(0, withFields ? 7000 : 3500);
      // Also plain elements that act as buttons (pointer cursor, short text of their own).
      const clickables = await page.evaluate(() => [...new Set(Array.from(document.querySelectorAll('button, [role=tab], [role=button], a[href*="#dashboard/ads"], [role=radio], label, div, span, p'))
        .filter((e) => !['DIV', 'SPAN', 'P'].includes(e.tagName) || (e.children.length === 0 && getComputedStyle(e).cursor === 'pointer'))
        .filter((e) => (e as HTMLElement).offsetParent !== null).map((e) => ((e as HTMLElement).innerText || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()).filter((t) => t && t.length < 60))].slice(0, 80)).catch(() => [] as string[]);
      const s: Seen = { step, url: page.url().replace(/^https:\/\/seller\.flipkart\.com\/index\.html/, ''), text, clickables };
      if (withFields) s.fields = await page.evaluate(() => Array.from(document.querySelectorAll('input, select, textarea')).filter((e) => (e as HTMLElement).offsetParent !== null && (e as HTMLInputElement).type !== 'hidden').slice(0, 60).map((e) => {
        const el = e as HTMLInputElement;
        const id = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
        const near = (id?.textContent || el.closest('label')?.textContent || el.getAttribute('aria-label') || el.parentElement?.parentElement?.querySelector('label, span, p')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        return { tag: el.tagName.toLowerCase(), type: el.type || '', name: el.name || '', label: near, placeholder: el.placeholder || '', required: el.required || el.getAttribute('aria-required') === 'true', options: el.tagName === 'SELECT' ? Array.from((el as unknown as HTMLSelectElement).options).map((o) => o.text.trim()).slice(0, 20) : [] };
      })).catch(() => [] as Field[]);
      seen.push(s);
      if (shot && shots.length < 24) { const png = await page.screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); }
      return s;
    };
    /** Clicks a visible element with exactly this text, only if the text is not a blocked (changing / final) word. */
    const safeClick = async (t: string, allowOpenForm = false) => {
      if (ADS_MONEY.test(t)) return false;
      if (!allowOpenForm && BLOCK.test(t)) return false;
      if (allowOpenForm && !OPEN_FORM.test(t)) return false;
      const el = page.locator('button, [role=tab], [role=button], [role=radio], label, a').filter({ hasText: new RegExp(`^\\s*${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) }).first();
      const plain = page.getByText(t, { exact: true }).first();
      const hit = (await el.isVisible().catch(() => false)) ? el : !allowOpenForm && (await plain.isVisible().catch(() => false)) ? plain : null;
      if (!hit) return false;
      await hit.click({ timeout: 8000 }).catch(() => undefined);
      await page.waitForTimeout(2500);
      if (isBlocked(page.url())) throw new Error(`a click led to a blocked page (${page.url().slice(0, 80)}); stopped`);
      return true;
    };
    try {
      await this.bot.flipkartLogin(page, orgId);
      // Nothing can be created: every saving request is noted and stopped before it leaves the browser.
      await page.route(/\/fed-ads\//, (route) => {
        const q = route.request(), body = q.postData();
        if (!isAdsWrite(q.url(), body)) return route.fallback();
        const k = `STOPPED ${/"operationName":"(\w+)"/.exec(body ?? '')?.[1] ?? q.url().slice(-60)}`;
        if (!reqs.has(k)) reqs.set(k, (body ?? '').slice(0, 4000));
        return route.abort();
      });
      // The other Ads pages are read once; later runs go straight to the create form.
      const known = await this.db.portalRun.count({ where: { kind: EXPLORE_KIND, status: 'DONE' } });
      const adsPages = FLIPKART_PAGES.filter((p) => p.menu === 'Ads' && p.open && !isBlocked(p.url) && (!known || p.key === 'ads_campaigns'));
      for (const p of adsPages) {
        await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await page.waitForTimeout(8000);
        const s = await snap(`${p.name}`, false, true);
        // Tabs on this page (read only): each visible tab once.
        const tabs = (await page.locator('[role=tab]').allInnerTexts().catch(() => [] as string[])).map((t) => t.replace(/\s+/g, ' ').trim()).filter((t) => t && t.length < 40 && !BLOCK.test(t)).slice(0, 8);
        for (const t of tabs) if (await safeClick(t)) await snap(`${p.name} → tab "${t}"`);
        if (p.key === 'ads_campaigns') {
          const entry = s.clickables.find((c) => OPEN_FORM.test(c));
          if (entry && await safeClick(entry, true)) {
            await snap(`Create-campaign form (opened with "${entry}")`, true, true);
            // PLA only: PCA and PCA Spotlight answered "Unable to fetch Campaign details" on 25 Dec 2026.
            await this.plaSteps(page, entry, p.url, safeClick, snap);
          }
        }
      }
      const learned = { pages: seen, requests: [...reqs.entries()].map(([k, body]) => (body ? `${k} BODY ${body}` : k)) };
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'DONE', input: { by, v: LEARN_VERSION, ...learned } as unknown as Prisma.InputJsonValue, shots: shots as unknown as Prisma.InputJsonValue } });
      await this.audit.log({ action: 'ads_explore.done', entity: 'PortalRun', entityId: run.id, organizationId: orgId, after: { steps: seen.length, requests: reqs.size } }).catch(() => undefined);
      // For the daily run that writes the skill: the learned text in the server log, in pieces.
      const base = new Set((seen[0]?.text ?? '').split('\n')), baseClicks = new Set(seen[0]?.clickables ?? []);
      let last = '';
      const dump = JSON.stringify({ ...learned, pages: seen.map((x, n) => {
        if (!n) return x;
        const text = x.text.split('\n').filter((l) => !base.has(l)).join('\n'), same = text === last; last = text;
        return { ...x, text: same ? '(same as before)' : text, clickables: x.clickables.filter((c) => !baseClicks.has(c)), fields: x.fields?.map((f) => Object.fromEntries(Object.entries(f).filter(([, v]) => (Array.isArray(v) ? v.length : v)))) };
      }) });
      for (let i = 0; i < dump.length && i < 240_000; i += 3000) this.log.log(`[ads-explore] ${run.id} ${i / 3000 + 1}/${Math.ceil(Math.min(dump.length, 240_000) / 3000)} ${dump.slice(i, i + 3000)}`);
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Flipkart Ads learning run done (no final button pressed): ${seen.length} screens read (${seen.map((x) => x.step).slice(0, 25).join(' · ')}), ${reqs.size} page requests noted. Screenshots: admin portal runs, kind ${EXPLORE_KIND}. The campaign skill is written from this next.` } }).catch(() => undefined);
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 400);
      const png = await page.screenshot({ type: 'png' }).catch(() => null);
      if (png) shots.push({ step: 'Stopped here', png: png.toString('base64') });
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: msg, input: { by, v: LEARN_VERSION, pages: seen } as unknown as Prisma.InputJsonValue, shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
      this.log.warn(`[ads-explore] ${run.id} FAILED: ${msg}`);
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Flipkart Ads learning run stopped: ${msg}. ${seen.length} screens were read before that. Nothing was created or changed.` } }).catch(() => undefined);
    } finally { await opened.close(); }
  }

  /**
   * The PLA form, step by step (Campaign Details → Adgroup Details → Review; step 1 learned 25 Dec 2026). Step 1 is filled with
   * throw-away values (₹300, one product in stock) only to open steps 2 and 3; saving requests are stopped in the browser and
   * the button of the last step is never pressed. The form is left by closing the browser.
   */
  private async plaSteps(page: Page, entry: string, listUrl: string, safeClick: (t: string, open?: boolean) => Promise<boolean>, snap: (step: string, withFields?: boolean, shot?: boolean) => Promise<Seen>) {
    if (!(await safeClick('Product Listing Ads'))) throw new Error('the PLA card could not be opened');
    await page.waitForURL(/seller-pla\/create/, { timeout: 30_000 });
    await page.locator('input[name=campaignName]').waitFor({ timeout: 30_000 });
    await page.waitForTimeout(5000);
    await snap('PLA step 1', true, true);
    const model = (label: string) => page.locator('label').filter({ hasText: new RegExp(`^\\s*${label}`, 'i') }).first();
    // Smart ROI is only looked at; the campaign the plan needs (keywords) is CPC.
    await model('SmartROI').click({ timeout: 8000 }).catch(() => undefined); await page.waitForTimeout(2000); await snap('PLA step 1: SmartROI chosen', true);
    await model('CPC').click({ timeout: 8000 }).catch(() => undefined); await page.waitForTimeout(1500);
    await safeClick('Daily Budget Limit'); await snap('PLA step 1: Daily Budget Limit chosen', true);
    await page.locator('input[name=campaignName]').fill('draft not to be launched');
    // The box names its own minimum: ₹300 for a daily limit, ₹1,000 for a total limit (1 Jan 2027).
    const box = page.locator('input[name=campaignBudget]').first();
    await box.fill(/min\s*₹\s*([\d,]+)/i.exec((await box.getAttribute('placeholder').catch(() => '')) ?? '')?.[1].replace(/,/g, '') ?? '1000');
    const ends = page.locator('input[name=budgetEnds]').first();
    if (!(await ends.isChecked().catch(() => false)) && !(await safeClick('No End Date'))) await safeClick('Till Budget Ends');
    // The first product that is not out of stock, on any of the list's pages (1 Jan 2027: the first 40 were all out of stock).
    const pick = () => page.evaluate(() => {
      for (const box of Array.from(document.querySelectorAll<HTMLInputElement>('input[type=checkbox][name^="LST"]'))) {
        let row: HTMLElement | null = box;
        while (row?.parentElement && row.parentElement.querySelectorAll('input[type=checkbox][name^="LST"]').length === 1) row = row.parentElement;
        if (row && !/no stock/i.test(row.innerText)) { (box.closest('label') ?? box).click(); return true; }
      }
      return false;
    });
    let picked = await pick();
    for (let n = 2; !picked && n <= 10; n++) {
      const next = page.getByText(String(n), { exact: true }).last(); // the page numbers stand under the list; the form's own "2" stands above it
      if (!(await next.isVisible().catch(() => false))) break;
      await next.click({ timeout: 8000 }).catch(() => undefined);
      await page.waitForTimeout(4000);
      picked = await pick();
    }
    await page.waitForTimeout(2000);
    await snap(`PLA step 1 filled${picked ? '' : ' (no product in stock found)'}`, true, true);
    if (!picked) return;
    const onStep1 = () => page.locator('input[name=campaignName]').isVisible().catch(() => false);
    const tried = new Set<string>();
    for (const n of [2, 3]) {
      if (!(await safeClick('Continue'))) return;
      await page.waitForTimeout(6000);
      if (await onStep1()) {
        // Flipkart kept us on step 1: keep what it complains about, which stands outside the long product list.
        const why = await page.evaluate(() => [...new Set((document.body.innerText || '').split('\n').map((l) => l.trim()).filter((l) => l.length < 160 && /required|please|must|minimum|at least|invalid|error|failed|select (a|at|one)|unable/i.test(l)))].slice(0, 12)).catch(() => [] as string[]);
        const s = await snap(`PLA step 1 not accepted: ${why.join(' | ').slice(0, 300) || 'no reason shown'}`, true, true);
        s.text = `${why.join('\n')}\n${s.text}`.slice(0, 7000);
        return;
      }
      const now = await snap(n === 2 ? 'PLA step 2' : 'PLA review (its last button is not pressed)', true, true);
      if (n === 3) return;
      const skip = /^(campaigns?|close|back|cancel|discard.*|previous|fix stock|rate card|fsn|lid|new customer|profit and loss report|key listings.*|gmv .*|\d+)$/i;
      for (const o of now.clickables.filter((c) => !BLOCK.test(c) && !ADS_MONEY.test(c) && !NEXT.test(c) && !skip.test(c)).slice(0, 14)) {
        if (tried.has(o) || !page.url().includes('/create')) continue;
        tried.add(o);
        if (await safeClick(o)) await snap(`PLA step 2: "${o}"`, true, true);
      }
      if (!page.url().includes('/create')) return;
    }
  }
}
