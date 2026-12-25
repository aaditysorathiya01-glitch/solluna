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
// Owner, 25 Dec 2026: the bot never adds money to the ads wallet and never turns on Pay Later. Every ads bot uses this list.
export const ADS_MONEY = /pay[\s-]*later|pay[\s-]*after|\bcredit\b|wallet|recharge|top[\s-]*up|add\s+(money|funds|balance)/i;
const BLOCK = /\b(create|creating|launch|launching|submit|publish|save|confirm|pay|payment|add money|recharge|top ?-?up|wallet|delete|remove|pause|resume|stop|start|activate|deactivate|archive|apply|buy|place|send|accept|redeem|withdraw|update|edit|duplicate|copy|clone|enable|disable|opt[ -]?in|opt[ -]?out|go live|finish|done|agree|request|download|upload|logout|log out|yes|ok|okay|proceed|claim|avail|subscribe|book|register|allow)\b/i;
const OPEN_FORM = /^\s*(\+\s*)?(create|new|add)\s+(a\s+)?(new\s+)?campaigns?\s*$/i; // Flipkart's button reads "Create Campaigns" (learned 25 Dec 2026)
const NEXT = /^\s*(next|continue)\s*(→|>)?\s*$/i;
const istHour = () => new Date(Date.now() + 330 * 60_000).getUTCHours();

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
    // Once after a deploy, only in the quiet afternoon slot (no label run), and only if not learned in the last 7 days.
    setTimeout(() => { this.auto().catch((e) => this.log.warn(`explore auto: ${(e as Error).message}`)); }, 60_000).unref();
  }

  private async auto() {
    // Owner, 25 Dec 2026: learn now, without waiting for the afternoon slot (that day only).
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10) === '2026-12-25';
    if (!this.bot.configured || (!today && (istHour() < 14 || istHour() >= 16))) return;
    // Learned = a run in the last 7 days that got inside the PLA form; a run in the last 30 minutes is not repeated either.
    const recent = await this.db.portalRun.findMany({ where: { kind: EXPLORE_KIND, createdAt: { gt: new Date(Date.now() - 7 * 86_400_000) } }, select: { status: true, createdAt: true, input: true } });
    if (recent.some((r) => r.createdAt.getTime() > Date.now() - 30 * 60_000 || (r.status === 'DONE' && ((r.input as { pages?: Seen[] } | null)?.pages ?? []).some((x) => x.step.startsWith('PLA form'))))) return;
    const orgs = await this.db.organization.findMany({ where: { subscriptions: { some: { status: { in: ['ACTIVE', 'GRACE_PERIOD'] } } }, marketplaceAccounts: { some: { marketplace: 'FLIPKART' } } }, select: { id: true } });
    for (const o of orgs) if (this.ent.check(await this.ent.context(o.id), 'ADS_MANAGEMENT').allowed) return this.explore(o.id, 'auto after deploy');
  }

  async explore(orgId: string, by: string) {
    if (this.running) return;
    this.running = true;
    try { await this.learn(orgId, by); } finally { this.running = false; }
  }

  private async learn(orgId: string, by: string) {
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: EXPLORE_KIND, status: 'RUNNING', input: { by } } });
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
            // The type cards are not buttons (learned 25 Dec 2026): PLA, PCA and PCA Spotlight, each opened on its own.
            for (const [type, card] of [['PLA', 'Product Listing Ads'], ['PCA', 'PCA'], ['PCA Spotlight', 'PCA Spotlight']] as const) await this.typeForm(page, type, card, entry, p.url, safeClick, snap);
          }
        }
      }
      const learned = { pages: seen, requests: [...reqs.entries()].map(([k, body]) => (body ? `${k} BODY ${body}` : k)) };
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'DONE', input: { by, ...learned } as unknown as Prisma.InputJsonValue, shots: shots as unknown as Prisma.InputJsonValue } });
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
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: msg, input: { by, pages: seen } as unknown as Prisma.InputJsonValue, shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
      this.log.warn(`[ads-explore] ${run.id} FAILED: ${msg}`);
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Flipkart Ads learning run stopped: ${msg}. ${seen.length} screens were read before that. Nothing was created or changed.` } }).catch(() => undefined);
    } finally { await opened.close(); }
  }

  /**
   * One campaign type: opens the create drawer again, clicks the type's card, reads the form, tries the form's own options
   * (choosing is not saving) and presses Next at most twice with nothing filled, to see what each step requires.
   */
  private async typeForm(page: Page, type: string, card: string, entry: string, listUrl: string, safeClick: (t: string, open?: boolean) => Promise<boolean>, snap: (step: string, withFields?: boolean, shot?: boolean) => Promise<Seen>) {
    await page.goto('about:blank').catch(() => undefined);
    await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(6000);
    if (!(await safeClick(entry, true))) return;
    const drawer = await snap(`${type}: type choice`);
    if (!(await safeClick(card))) { this.log.warn(`[ads-explore] ${type}: card "${card}" not clickable`); return; }
    await page.waitForTimeout(5000);
    const form = await snap(`${type} form`, true, true);
    if (form.text === drawer.text) { form.step = `${type}: card did not open`; return; }
    const skip = new Set([...drawer.clickables, 'Close', 'Fix Stock', 'Back', 'Cancel']);
    const at = page.url();
    const tried = new Set<string>();
    const options = async (from: Seen, where: string, max: number) => {
      for (const o of from.clickables.filter((c) => !BLOCK.test(c) && !ADS_MONEY.test(c) && !NEXT.test(c) && !skip.has(c) && !tried.has(c)).slice(0, max)) {
        if (!page.url().includes('#dashboard/ads')) return; // an option led out of the Ads section
        tried.add(o);
        if (await safeClick(o)) await snap(`${where}: option "${o}"`, true);
      }
    };
    if (type === 'PCA Spotlight') return; // guaranteed-slot brand ads: the first screen is enough for now
    await options(form, `${type} form`, 10);
    if (page.url() !== at) return;
    for (let i = 1; i <= 2; i++) {
      const before = await snap(`${type} form before Next ${i}`, true);
      const next = before.clickables.find((c) => NEXT.test(c));
      if (!next || !(await safeClick(next))) return;
      const after = await snap(`${type} form after Next ${i} (nothing filled)`, true, true);
      if (after.text !== before.text) await options(after, `${type} step after Next ${i}`, 6);
    }
  }
}
