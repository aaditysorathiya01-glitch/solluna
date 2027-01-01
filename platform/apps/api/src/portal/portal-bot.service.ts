import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomUUID } from 'crypto';
import { chromium, type Browser, type Page } from 'playwright-core';
import { z } from 'zod';
import { AuditService } from '../common/audit.service';
import { accessDenied } from '../../../../packages/permissions/src/marketplace-access';
import { pace } from '../common/pace';
import { PrismaService } from '../common/prisma.service';
import { sumBotTime, type BotTask } from './bot-time';
import { config } from '../common/config';
import { parse } from '../common/zod';
import { OpsMailService } from '../ops-mail/ops-mail.service';
import type { AuthUser } from '../auth/auth.types';

/**
 * SOLLUNA portal bot, stage 1 (owner, 21 Nov 2026): a remote browser on Browserbase (no Chromium on our server), driven
 * with Playwright. The "probe" runs a short list of steps and returns a screenshot and the clickable elements after each
 * one, so the real Seller Hub / Seller Central flows can be learned safely before the mapping bot runs on its own.
 * Safeguards (CLAUDE.md rule 6): super admin only; secrets are referenced by name and filled by the server, never
 * returned; bank / payment / settlement / user-settings pages are blocked; captchas are NOT solved; every run is audited.
 */
const BB = 'https://api.browserbase.com/v1';
/** RFC 6238 code (30 s, 6 digits) from a base32 authenticator secret. */
export function totp(secret: string, now = Date.now()) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.replace(/\s+/g, '').toUpperCase().replace(/=+$/, '')) { const i = A.indexOf(c); if (i < 0) throw new Error('Bad authenticator secret'); bits += i.toString(2).padStart(5, '0'); }
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const h = createHmac('sha1', key).update(ctr).digest(); const o = h[19] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000)).padStart(6, '0');
}
const BLOCKED = /(bank|payment|settlement|payout|manage-?users|user-?permissions|account-?settings\/(users|password))/i;
/** Seller Hub Reports Centre is allowed even though its links name "Payment Reports" (owner, 25 Nov 2026: the bot downloads the Orders and Settled Transactions reports there). */
const REPORTS_CENTRE = /^https:\/\/seller\.flipkart\.com\/index\.html#dashboard\/metrics\/report-centre(\?|$)/;
/** Amazon Payments → Reports Repository only (owner, 8 Dec 2026: the bot requests and downloads the Transaction report for the P&L). */
const AMAZON_REPORTS_REPOSITORY = /^https:\/\/sellercentral\.amazon\.in\/payments\/reports-repository\/?([?#]|$)/;
/** Payments → Seller Protection Fund only (owner, 22 Dec 2026: the bot raises the client's SPF claims there and reads their status). */
const FLIPKART_SPF = /^https:\/\/seller\.flipkart\.com\/index\.html#dashboard\/payments\/spf(\/|\?|$)/;
export const isBlocked = (url: string) => !REPORTS_CENTRE.test(url) && !FLIPKART_SPF.test(url) && !AMAZON_REPORTS_REPOSITORY.test(url) && BLOCKED.test(url);
const SECRETS: Record<string, () => string | undefined> = {
  OPS_EMAIL: () => config.opsUser.email,
  OPS_FLIPKART_PASSWORD: () => process.env.OPS_FLIPKART_PASSWORD,
  OPS_AMAZON_PASSWORD: () => process.env.OPS_AMAZON_PASSWORD,
};

const Step = z.union([
  z.object({ login: z.enum(['FLIPKART', 'AMAZON']), seller: z.string().max(100).optional() }),
  z.object({ clickAt: z.object({ x: z.number().min(0).max(2000), y: z.number().min(0).max(2000) }) }),
  z.object({ inspect: z.string().min(1).max(100) }),
  z.object({ capture: z.string().min(1).max(100) }), // from here on, log requests whose URL matches: method, post body, response (no headers)
  z.object({ jsClick: z.string().min(1).max(200) }), // element.click() in the page (web components Playwright calls hidden)
  z.object({ html: z.string().min(1).max(200) }), // outerHTML of the first match (svg bodies cut), to learn markup
  z.object({ frames: z.literal(true) }), // every frame: url + its form controls (pages that render inside iframes)
  z.object({ frameFill: z.string().min(1).max(200), value: z.string().max(4000) }), // fill a control in any frame
  z.object({ frameClick: z.string().min(1).max(200) }), // click a selector in any frame
  z.object({ links: z.string().max(100) }), // every link whose text or URL matches (case-insensitive): "text => href"
  z.object({ hover: z.string().min(1).max(300) }),
  z.object({ fields: z.literal(true) }),
  z.object({ deepFields: z.literal(true) }),
  z.object({ formRows: z.literal(true) }),
  z.object({ rowOf: z.string().min(1).max(100) }),
  z.object({ download: z.string().min(1).max(300) }),
  z.object({ scroll: z.number().int().min(-20000).max(20000) }),
  z.object({ type: z.string().min(1).max(300), value: z.string().max(300) }),
  // OTP first: a union picks the first matching shape, and the plain fill would swallow it.
  z.object({ otp: z.enum(['FLIPKART', 'AMAZON']), fill: z.string().min(1).max(300) }),
  z.object({ goto: z.string().url() }),
  z.object({ click: z.string().min(1).max(300) }),
  z.object({ fill: z.string().min(1).max(300), value: z.string().max(300).optional(), secret: z.enum(['OPS_EMAIL', 'OPS_FLIPKART_PASSWORD', 'OPS_AMAZON_PASSWORD']).optional() }),
  z.object({ press: z.string().max(30) }),
  z.object({ wait: z.number().int().min(100).max(20_000) }),
]);
const ProbeSchema = z.object({ steps: z.array(Step).min(1).max(15), profile: z.enum(['ops-flipkart', 'ops-amazon']).default('ops-flipkart') });

interface Shot { step: string; url: string; title: string; png: string; elements: string[]; error?: string; html?: string }
interface Job { id: string; status: 'RUNNING' | 'DONE' | 'FAILED'; shots: Shot[]; error?: string; startedAt: Date }

@Injectable()
export class PortalBotService {
  private readonly log = new Logger('PortalBot');
  private readonly jobs = new Map<string, Job>();
  constructor(private readonly audit: AuditService, private readonly mail: OpsMailService, private readonly db: PrismaService) {}

  /** Steel Cloud (owner, 29 Nov 2026; Browserbase free minutes ran out) first, Browserbase as the fallback. */
  get configured() { return Boolean(process.env.STEEL_API_KEY || (process.env.BROWSERBASE_API_KEY && process.env.BROWSERBASE_PROJECT_ID)); }
  private get useSteel() { return Boolean(process.env.STEEL_API_KEY); }

  private async steel<T>(path: string, body?: unknown): Promise<T> {
    const r = await fetch(`https://api.steel.dev${path}`, { method: 'POST', headers: { 'steel-api-key': process.env.STEEL_API_KEY!, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(30_000) });
    const text = await r.text();
    if (!r.ok) throw new ServiceUnavailableException(`Steel ${r.status}: ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  /**
   * One remote browser session. Steel: region from STEEL_REGION (free plan: us-east only), 15-minute cap (free plan), persistent profile per ops login (its
   * id kept in BotProfile, so the saved login survives restarts), no captcha solving, no recording. Always call release().
   */
  private async startSession(profile: string): Promise<{ connectUrl: string; release: () => Promise<void> }> {
    if (this.useSteel) {
      const key = `steel:${profile}`;
      const saved = await this.db.botProfile.findUnique({ where: { key } }).catch(() => null);
      const body = { timeout: 900_000, ...(process.env.STEEL_REGION ? { region: process.env.STEEL_REGION } : {}), solveCaptcha: false, recording: false, blockAds: true, persistProfile: true, dimensions: { width: 1366, height: 860 }, ...(saved ? { profileId: saved.value } : {}) };
      let s: { id: string; profileId?: string };
      try { s = await this.steel('/v1/sessions', body); }
      catch (e) { if (!saved) throw e; s = await this.steel('/v1/sessions', { ...body, profileId: undefined }); } // stale profile: start a fresh one
      if (s.profileId && s.profileId !== saved?.value) await this.db.botProfile.upsert({ where: { key }, create: { key, value: s.profileId }, update: { value: s.profileId } }).catch(() => undefined);
      return {
        connectUrl: `wss://connect.steel.dev?apiKey=${encodeURIComponent(process.env.STEEL_API_KEY!)}&sessionId=${encodeURIComponent(s.id)}`,
        release: async () => { await this.steel(`/v1/sessions/${encodeURIComponent(s.id)}/release`).catch(() => undefined); },
      };
    }
    const contextId = await this.contextFor(profile);
    const session = await this.bb<{ id: string; connectUrl: string }>('/sessions', {
      projectId: process.env.BROWSERBASE_PROJECT_ID, region: 'ap-southeast-1',
      browserSettings: { context: { id: contextId, persist: true }, solveCaptchas: false, recordSession: false, viewport: { width: 1366, height: 860 } },
    });
    return { connectUrl: session.connectUrl, release: async () => { await this.bb(`/sessions/${session.id}`, { projectId: process.env.BROWSERBASE_PROJECT_ID, status: 'REQUEST_RELEASE' }).catch(() => undefined); } };
  }

  private async bb<T>(path: string, body?: unknown): Promise<T> {
    const r = await fetch(`${BB}${path}`, { method: body ? 'POST' : 'GET', headers: { 'x-bb-api-key': process.env.BROWSERBASE_API_KEY!, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
    const text = await r.text();
    if (!r.ok) throw new ServiceUnavailableException(`Browserbase ${r.status}: ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** One persistent Browserbase context per ops login (cookies kept, fewer OTPs). */
  private contexts = new Map<string, string>();
  private async contextFor(profile: string) {
    const env = process.env[`BROWSERBASE_CONTEXT_${profile.replace('-', '_').toUpperCase()}`];
    if (env) return env;
    if (!this.contexts.has(profile)) this.contexts.set(profile, (await this.bb<{ id: string }>('/contexts', { projectId: process.env.BROWSERBASE_PROJECT_ID })).id);
    return this.contexts.get(profile)!;
  }

  /**
   * A remote browser page with blocked pages closed at once. Always call close().
   * Multi-client (owner, 10 Dec 2026): every client has its OWN browser profile per marketplace (own cookies, signed in
   * on its own seller account, so no switching between clients), its jobs run one at a time (a per-client queue), and
   * different clients run in parallel up to BOT_MAX_SESSIONS browsers at once. No orgId (admin probes): the shared ops profile.
   */
  async openPage(profile: 'ops-flipkart' | 'ops-amazon' | 'public', orgId: string | undefined, task: BotTask, opts: { keepAssets?: boolean } = {}) {
    if (!this.configured) throw new BadRequestException('Add STEEL_API_KEY (or BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID) in the server environment.');
    const key = orgId ? `${profile}:${orgId}` : profile;
    const releaseLocks = await this.acquire(key);
    if (pace.frozen) { releaseLocks(); throw new BadRequestException('SOLLUNA is being updated. Please try again in a few minutes.'); }
    const startedAt = new Date();
    let session: { connectUrl: string; release: () => Promise<void> };
    try { session = await this.startSession(key); } catch (e) { releaseLocks(); throw e; }
    const browser = await chromium.connectOverCDP(session.connectUrl, { timeout: 30_000 }).catch(async (e) => { await session.release(); releaseLocks(); throw e; });
    // Bot time (Admin → Bot time): never allowed to stop a job, so errors are ignored.
    const timed = this.db.botSession.create({ data: { organizationId: orgId ?? null, task, startedAt }, select: { id: true } }).catch(() => null);
    pace.bots++;
    const ctx = browser.contexts()[0];
    // Speed (owner, 21 Dec 2026): pictures, fonts and videos are not loaded; the bot reads text and clicks buttons.
    // Login / captcha hosts always load in full. BOT_BLOCK_ASSETS=off turns it off; jobs that look at images opt out.
    if (!opts.keepAssets && process.env.BOT_BLOCK_ASSETS !== 'off') {
      await ctx.route('**/*', (route) => {
        const req = route.request();
        const t = req.resourceType();
        if ((t === 'image' || t === 'font' || t === 'media') && !/recaptcha|gstatic\.com|google\.com|accounts\.flipkart|login/i.test(req.url())) return route.abort().catch(() => undefined);
        return route.continue().catch(() => undefined);
      }).catch(() => undefined);
    }
    const holder = { page: ctx.pages()[0] ?? await ctx.newPage() };
    const guard = (p: Page) => p.on('framenavigated', (f) => { if (f === p.mainFrame() && isBlocked(f.url())) void p.close().catch(() => undefined); });
    guard(holder.page);
    ctx.on('page', (p) => { guard(p); holder.page = p; });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      if (orgId && profile === 'ops-amazon') await this.noteAccess(orgId, holder.page);
      pace.bots--;
      pace.touch();
      await browser.close().catch(() => undefined);
      await session.release();
      releaseLocks();
      const t = await timed, endedAt = new Date();
      if (t) await this.db.botSession.update({ where: { id: t.id }, data: { endedAt, seconds: Math.round((endedAt.getTime() - startedAt.getTime()) / 1000) } }).catch(() => undefined);
    };
    return { holder, close };
  }

  /** Amazon refused the page the job ended on: tell the owner which page, once a day per client. Never stops a job. */
  private async noteAccess(orgId: string, page: Page) {
    try {
      const text = await page.locator('body').innerText({ timeout: 2000 });
      if (!accessDenied(text)) return;
      const path = new URL(page.url()).pathname;
      const start = 'Amazon: SOLLUNA does not have permission';
      if (await this.db.ownerMessage.findFirst({ where: { organizationId: orgId, kind: 'alert', body: { startsWith: start }, createdAt: { gte: new Date(Date.now() - 86_400_000) } }, select: { id: true } })) return;
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `${start} for a page this work needs (${path}). The client sets it in Seller Central → Settings → Manage permissions → SOLLUNA → Manage. The areas for their plan are on their Seller accounts page.` } });
    } catch { /* page already closed, or no text */ }
  }

  /** Bot browser time of one IST month per client and task (OPEN_DISCUSSIONS §9.3). */
  async botTime(month?: string) {
    const m = month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7);
    const [y, mo] = m.split('-').map(Number);
    const at = (k: number) => new Date(Date.UTC(y, k, 1) - 330 * 60_000);
    const range = { gte: at(mo - 1), lt: at(mo) };
    const [rows, cut, first] = await Promise.all([
      this.db.botSession.groupBy({ by: ['organizationId', 'task'], where: { startedAt: range, endedAt: { not: null } }, _sum: { seconds: true }, _max: { seconds: true }, _count: { _all: true } }),
      // Never closed: the server restarted while the browser was open. Its minutes are not known, so they are only counted.
      this.db.botSession.count({ where: { startedAt: { ...range, lt: new Date(Math.min(range.lt.getTime(), Date.now() - 30 * 60_000)) }, endedAt: null } }),
      this.db.botSession.findFirst({ orderBy: { startedAt: 'asc' }, select: { startedAt: true } }),
    ]);
    const ids = [...new Set(rows.flatMap((r) => (r.organizationId ? [r.organizationId] : [])))];
    const orgs = new Map((await this.db.organization.findMany({ where: { id: { in: ids } }, select: { id: true, legalName: true, brandName: true } })).map((o) => [o.id, o.brandName ?? o.legalName]));
    return { month: m, since: first?.startedAt ?? null, ...sumBotTime(rows.map((r) => ({ organizationId: r.organizationId, task: r.task, seconds: r._sum.seconds ?? 0, longest: r._max.seconds ?? 0, sessions: r._count._all })), (id) => orgs.get(id) ?? id), cutShort: cut };
  }

  // Per-client queue + global browser cap. A job waits for the same client's previous job, then for a free browser slot.
  private readonly tails = new Map<string, Promise<void>>();
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  private async acquire(key: string): Promise<() => void> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let done!: () => void;
    const mine = new Promise<void>((res) => { done = res; });
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    await prev;
    const max = Math.max(1, Number(process.env.BOT_MAX_SESSIONS ?? 2));
    if (this.running >= max) await new Promise<void>((res) => this.waiting.push(res));
    this.running++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running--;
      this.waiting.shift()?.();
      done();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    };
  }

  /** Per-client bot memory (small learned facts, e.g. which Flipkart seller row is this client's). */
  async remember(orgId: string, fact: string, value: string) {
    const key = `mem:${orgId}:${fact}`;
    await this.db.botProfile.upsert({ where: { key }, create: { key, value }, update: { value } }).catch(() => undefined);
  }
  async recall(orgId: string, fact: string): Promise<string | undefined> {
    return (await this.db.botProfile.findUnique({ where: { key: `mem:${orgId}:${fact}` } }).catch(() => null))?.value ?? undefined;
  }

  async startProbe(user: AuthUser, input: unknown) {
    if (!this.configured) throw new BadRequestException('Add STEEL_API_KEY (or BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID) in the server environment.');
    const d = parse(ProbeSchema, input);
    for (const s of d.steps) if ('goto' in s && isBlocked(s.goto)) throw new BadRequestException('That page is blocked for the bot (bank / payment / user settings).');
    const job: Job = { id: randomUUID(), status: 'RUNNING', shots: [], startedAt: new Date() };
    this.jobs.set(job.id, job);
    await this.audit.log({ actor: user, action: 'portal_bot.probe', entity: 'PortalBot', entityId: job.id, after: { profile: d.profile, steps: d.steps.map((s) => Object.keys(s)[0]) } });
    void this.runProbe(job, d).catch((e) => { job.status = 'FAILED'; job.error = (e as Error).message; });
    return { id: job.id, status: job.status };
  }

  getProbe(id: string) {
    const j = this.jobs.get(id);
    if (!j) throw new NotFoundException('Probe not found (server restarted?)');
    return j;
  }

  private async runProbe(job: Job, d: z.infer<typeof ProbeSchema>) {
    const session = await this.startSession(d.profile);
    let browser: Browser | undefined;
    try {
      browser = await chromium.connectOverCDP(session.connectUrl, { timeout: 30_000 });
      const ctx = browser.contexts()[0];
      let page = ctx.pages()[0] ?? await ctx.newPage();
      // Links that open a new tab: follow the newest tab (blocked pages are closed at once).
      const guard = (p: Page) => p.on('framenavigated', (f) => { if (f === p.mainFrame() && isBlocked(f.url())) void p.close().catch(() => undefined); });
      guard(page);
      ctx.on('page', (p) => { guard(p); page = p; });
      const started = new Date();
      const captured: string[] = [];
      for (const s of d.steps) {
        if ('capture' in s) {
          const re = new RegExp(s.capture, 'i');
          const cap = (u: string) => (/napi\/(createProductV2|listing)\//.test(u) ? 40_000 : 1500); // listing drafts are long; everything else stays short
          ctx.on('request', (q) => { if (re.test(q.url())) captured.push(`> ${q.method()} ${q.url().slice(0, 300)} ${(q.postData() ?? '').slice(0, cap(q.url()))}`); });
          ctx.on('response', (r) => { if (re.test(r.url())) void r.text().then((t) => captured.push(`< ${r.status()} ${r.url().slice(0, 200)} ${t.slice(0, cap(r.url()))}`), () => captured.push(`< ${r.status()} ${r.url().slice(0, 200)} (no body)`)); });
          continue;
        }
        const label = JSON.stringify('fill' in s && ('secret' in s || 'otp' in s) ? { ...s, value: undefined } : s).slice(0, 200);
        let error: string | undefined;
        let inspected: string | undefined;
        await this.dismissPopups(page);
        const act = async () => {
          if ('login' in s) await (s.login === 'AMAZON' ? this.amazonLogin(page) : this.flipkartLogin(page, undefined, s.seller));
          else if ('clickAt' in s) await page.mouse.click(s.clickAt.x, s.clickAt.y);
          else if ('frames' in s) inspected = (await Promise.all(page.frames().map(async (f) => `FRAME ${f.url().slice(0, 150)}\n` + (await f.evaluate(() => Array.from(document.querySelectorAll('input,textarea,select,button,kat-textarea,kat-input,kat-button')).slice(0, 60).map((e) => `${e.tagName.toLowerCase()} name=${e.getAttribute('name') ?? ''} id=${e.id} ph=${(e.getAttribute('placeholder') ?? '').slice(0, 40)} label=${(e.getAttribute('label') ?? e.textContent ?? '').trim().slice(0, 40)}`).join('\n')).catch((er: Error) => `err ${er.message.slice(0, 80)}`))))).join('\n').slice(0, 6000);
          else if ('frameFill' in s) { const fr = page.frames().find((f) => f !== page.mainFrame() && f.url() !== 'about:blank') ?? page.mainFrame(); let done = false; for (const f of page.frames()) { const l = f.locator(s.frameFill).first(); if (await l.count()) { await l.fill(s.value); done = true; break; } } if (!done) await fr.locator(s.frameFill).first().fill(s.value, { timeout: 10_000 }); }
          else if ('frameClick' in s) { let done = false; for (const f of page.frames()) { const l = f.locator(s.frameClick).first(); if (await l.count()) { await l.click({ timeout: 15_000 }); done = true; break; } } if (!done) throw new Error(`frameClick: ${s.frameClick} not found in any frame`); }
          else if ('fields' in s) inspected = await page.evaluate(() => {
            // Every form control with its visible label, name, type, required flag and the options of selects.
            const rows: string[] = [];
            for (const el of Array.from(document.querySelectorAll("input, select, textarea")) as any[]) {
              const r = el.getBoundingClientRect(); if (r.width < 2 && r.height < 2 && el.type !== 'hidden') continue;
              if (el.type === 'hidden') continue;
              const row = el.closest('div[class*="row"], div[class*="Row"], tr, li, .form-group') ?? el.parentElement?.parentElement;
              const label = (row?.querySelector('label')?.textContent ?? row?.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 70);
              const opts = el.tagName === 'SELECT' ? ` options=[${Array.from(el.options).map((o: any) => o.text.trim()).slice(0, 12).join(' | ')}]` : '';
              rows.push(`${label} => ${el.tagName.toLowerCase()}${el.type ? `[${el.type}]` : ''}${el.name ? ` name=${el.name}` : ''}${el.id ? ` #${el.id}` : ''}${opts}`);
            }
            return rows.join('\n');
          });
          else if ('download' in s) {
            // Learning how Reports Centre hands out a file: the download event, and every response seen meanwhile.
            const seen: string[] = [];
            const onResp = (r: import('playwright-core').Response) => { const ct = r.headers()['content-type'] ?? ''; if (!/image|font|css|javascript/.test(ct)) seen.push(`${r.status()} ${ct.slice(0, 60)} ${r.headers()['content-disposition'] ?? ''} ${r.url().slice(0, 160)}`); };
            page.on('response', onResp);
            const dl = page.waitForEvent('download', { timeout: 25_000 }).catch((e) => e as Error);
            await this.target(page, s.download).click({ timeout: 15_000 });
            const got = await dl;
            await page.waitForTimeout(3000);
            page.off('response', onResp);
            let info = 'no download event';
            if (!(got instanceof Error)) {
              const stream = await got.createReadStream().catch(() => null);
              let size = -1;
              if (stream) { size = 0; for await (const c of stream) size += (c as Buffer).length; }
              info = `download: ${got.suggestedFilename()} url=${got.url().slice(0, 200)} size=${size}`;
            } else info += `: ${got.message.slice(0, 120)}`;
            inspected = [info, ...seen.slice(-25)].join('\n');
          }
          else if ('scroll' in s) await page.mouse.wheel(0, s.scroll);
          else if ('deepFields' in s) inspected = await page.evaluate(() => {
            // Amazon's Katal components (kat-input, kat-radiobutton…) live in shadow roots: walk them all.
            const rows: string[] = [];
            const walk = (root: any) => {
              for (const el of Array.from(root.querySelectorAll('*')) as any[]) {
                if (el.shadowRoot) walk(el.shadowRoot);
                const tag = el.tagName.toLowerCase();
                if (!/^(input|select|textarea|kat-input|kat-dropdown|kat-radiobutton|kat-checkbox|kat-toggle|kat-textarea|kat-predictive-input|kat-button)$/.test(tag)) continue;
                if (tag === 'input' && el.getRootNode() !== document && /kat-/.test(el.getRootNode()?.host?.tagName?.toLowerCase() ?? '')) continue; // inner input of a kat- component
                const a = (n: string) => el.getAttribute?.(n) ?? '';
                const r = el.getBoundingClientRect();
                rows.push(`${tag} name=${a('name')} id=${el.id} label=${(a('label') || a('aria-label')).slice(0, 60)} value=${String(el.value ?? a('value')).slice(0, 40)} type=${a('type')} y=${Math.round(r.top + window.scrollY)}${a('data-testid') ? ` testid=${a('data-testid')}` : ''}`);
              }
            };
            walk(document);
            return rows.join('\n');
          });
          else if ('formRows' in s) inspected = await page.evaluate(() => {
            // Seller Hub "Add a Single Listing" tab: every control with the label of its row, the required star and,
            // for the first rows, the row's HTML (to learn the markup).
            const out: string[] = [];
            const ctrls = Array.from(document.querySelectorAll('input, textarea, select, [role="combobox"], [role="listbox"], [class*="elect"]')) as HTMLElement[];
            const seen = new Set<Element>();
            for (const el of ctrls) {
              const r = el.getBoundingClientRect(); if (r.width < 20 || r.height < 10) continue;
              if (el.closest('header, nav, [class*="setu"], [class*="Setu"]') || (el as HTMLInputElement).id === 'search-bar') continue;
              let row: HTMLElement | null = el.parentElement; let label = '';
              for (let i = 0; i < 7 && row; i++, row = row.parentElement) {
                const t = (row.innerText || '').split('\n').map((x) => x.trim()).filter((x) => x && x !== '*' && !/^select$/i.test(x));
                if (t.length) { label = t.slice(0, 3).join(' | '); break; }
              }
              if (!row || seen.has(row) && el.tagName !== 'INPUT') continue;
              const first = !seen.has(row); seen.add(row);
              const kind = el.tagName === 'INPUT' ? `input[${(el as HTMLInputElement).type}]` : el.tagName === 'TEXTAREA' ? 'textarea' : el.tagName === 'SELECT' ? 'select' : `custom(${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)})`;
              out.push(`${label.slice(0, 90)} => ${kind} ph=${el.getAttribute('placeholder') ?? ''} val=${((el as HTMLInputElement).value ?? '').slice(0, 30)} y=${Math.round(r.top)}`);
              if (first && out.length <= 3) out.push(`   ROW: ${row.outerHTML.replace(/\s+/g, ' ').slice(0, 1200)}`);
            }
            return out.join('\n');
          });
          else if ('rowOf' in s) inspected = await page.evaluate((t) => {
            // The smallest block around a label that also holds a form control (svg stripped), to learn the row markup.
            const hits = Array.from(document.querySelectorAll('body *')).filter((e) => e.children.length <= 2 && ((e as HTMLElement).innerText ?? '').trim().replace(/\s*\*$/, '') === t);
            return hits.slice(0, 2).map((e) => {
              let r: Element | null = e;
              for (let i = 0; i < 8 && r && !r.querySelector('input, textarea, [role="combobox"]'); i++) r = r.parentElement;
              return (r ?? e).outerHTML.replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/\s+/g, ' ').slice(0, 3000);
            }).join('\n---\n') || 'label not found';
          }, s.rowOf);
          else if ('hover' in s) await this.target(page, s.hover).hover({ timeout: 15_000 });
          else if ('type' in s) { const t = this.target(page, s.type); await t.click(); await t.fill(''); await t.pressSequentially(s.value, { delay: 60 }); }
          else if ('jsClick' in s) await page.locator(s.jsClick).first().evaluate((e) => (e as HTMLElement).click(), undefined, { timeout: 15_000 });
          else if ('html' in s) inspected = ((await page.locator(s.html).first().evaluate((e) => e.outerHTML).catch((e: Error) => `not found: ${e.message.split('\n')[0]}`)) as string).replace(/<path[^>]*>/g, '<path/>').slice(0, 6000);
          else if ('links' in s) inspected = await page.evaluate((f) => {
            const re = new RegExp(f || '.', 'i');
            return Array.from(document.querySelectorAll('a[href]')).map((a) => `${(a.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 60)} => ${(a as HTMLAnchorElement).href}`).filter((x) => re.test(x)).slice(0, 80).join('\n');
          }, s.links);
          else if ('inspect' in s) inspected = await page.evaluate((t) => {
            const all = Array.from(document.querySelectorAll('body *')).filter((e) => { const x = (e as HTMLElement).innerText?.trim(); return x === t || (x?.startsWith(t) && x.length <= t.length + 3); });
            return all.slice(0, 3).map((e) => (e.parentElement?.parentElement ?? e).outerHTML.slice(0, 1500)).join('\n---\n');
          }, s.inspect);
          else if ('goto' in s) await page.goto(s.goto, { waitUntil: 'domcontentloaded', timeout: 45_000 });
          else if ('otp' in s) {
            const code = await this.mail.waitForOtp(s.otp, started);
            if (!code) throw new Error('No OTP arrived in the ops mailbox within 2 minutes');
            // Flipkart shows one box per digit; a single field gets the whole code.
            const boxes = page.locator(s.fill);
            const n = await boxes.count();
            if (n >= code.length) for (let i = 0; i < code.length; i++) await boxes.nth(i).fill(code[i]);
            else await this.target(page, s.fill).fill(code);
          } else if ('fill' in s) {
            const v = s.secret ? SECRETS[s.secret]?.() : s.value;
            if (v == null) throw new Error(`${s.secret ?? 'value'} is not set`);
            await this.target(page, s.fill).fill(v);
          } else if ('click' in s) await this.target(page, s.click).click({ timeout: 15_000 });
          else if ('press' in s) await page.keyboard.press(s.press);
          else if ('wait' in s) await page.waitForTimeout(s.wait);
        };
        try {
          // A Seller Hub popup can open a moment after the check; close it and retry the step once.
          try { await act(); } catch (first) {
            if (!('type' in s || 'click' in s || 'hover' in s || 'fill' in s)) throw first;
            await page.waitForTimeout(1500); await this.dismissPopups(page); await act();
          }
          await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => undefined);
          await page.waitForTimeout(1200);
        } catch (e) { error = (e as Error).message.split('\n')[0].slice(0, 300); }
        if (captured.length) inspected = [inspected, 'CAPTURED:', ...captured.splice(0)].filter(Boolean).join('\n');
        job.shots.push({ step: label, url: page.url(), title: await page.title().catch(() => ''), png: (await page.screenshot({ type: 'png' }).catch(() => Buffer.alloc(0))).toString('base64'), elements: await this.elements(page), error, html: inspected });
        if (error) break;
      }
      job.status = 'DONE';
    } finally {
      await browser?.close().catch(() => undefined);
      await session.release();
    }
  }

  /**
   * Signs the ops user in to Flipkart Seller Hub if needed (learned 21 Nov 2026): Login → username → Next → password →
   * Enter → 6 one-digit OTP boxes, OTP read from the ops mailbox. A saved session skips straight to the dashboard.
   */
  /**
   * Signs the ops user in to Seller Hub ON THE CLIENT'S SELLER ACCOUNT (owner, 10 Dec 2026: the ops login now serves more
   * than one seller). After the password Flipkart shows "Choose Seller Account" (display name + legal name per row); the
   * bot picks the row that matches the client (store name, legal name or brand name) and stops if none or several match.
   * Already signed in on another seller: log out and sign in again on the right one. Never acts on an unverified seller.
   */
  async flipkartLogin(page: Page, orgId?: string, seller?: string) {
    const wanted = seller ? [seller] : await this.flipkartSellerNames(orgId);
    await page.goto('https://seller.flipkart.com/index.html#dashboard/home-page', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(4000);
    if (page.url().includes('#dashboard') && !page.url().includes('referral_url')) {
      const current = await this.currentFlipkartSeller(page);
      if (current && matchSeller(wanted, [current]) ) return;
      // Signed in on another seller: sign out, then pick the client's seller at sign-in.
      await page.locator('#trigger-single-select').first().click({ timeout: 10_000 });
      await page.getByText(/^log ?out$/i).first().click({ timeout: 10_000 });
      await page.waitForTimeout(5000);
      if (!/seller\.flipkart\.com\/?(#|$|\?)|sell-online|login/i.test(page.url())) await page.goto('https://seller.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    }
    const started = new Date();
    await page.locator('button:has-text("Login")').first().click({ timeout: 15_000 });
    // Flipkart shows one of two forms (22 Dec 2026): username + password, or the new "Mobile number or email" + Continue + OTP.
    const username = page.locator('input[name=username]').first();
    const emailBox = page.locator('xpath=(//button[normalize-space(.)="Continue"])[1]/preceding::input[not(@type="hidden")][1]').first();
    let otpForm = false;
    for (let k = 0; k < 20; k++) {
      if (await username.isVisible().catch(() => false)) break;
      if (await emailBox.isVisible().catch(() => false)) { otpForm = true; break; }
      await page.waitForTimeout(1000);
    }
    const boxes = page.locator('input[type=tel]');
    const picker = page.getByText(/choose seller account/i).first();
    if (otpForm) {
      await emailBox.fill(config.opsUser.email);
      await page.getByRole('button', { name: /^\s*continue\s*$/i }).first().click({ timeout: 15_000 });
      await this.flipkartOtpForm(page, started, picker);
    } else {
      await username.fill(config.opsUser.email);
      await page.locator('button:has-text("Next")').first().click();
      const pw = process.env.OPS_FLIPKART_PASSWORD;
      if (!pw) throw new Error('OPS_FLIPKART_PASSWORD is not set');
      await page.locator('input[name=password]').fill(pw, { timeout: 15_000 });
      await page.keyboard.press('Enter');
    }
    for (let k = 0; k < 15; k++) {
      if (await picker.isVisible().catch(() => false) || await boxes.first().isVisible().catch(() => false) || page.url().includes('#dashboard')) break;
      await page.waitForTimeout(1000);
    }
    let display = '';
    if (await picker.isVisible().catch(() => false)) {
      // Each row (.item-content): .displayName and .businessName (learned 10 Dec 2026).
      await page.locator('.item-content .displayName').first().waitFor({ timeout: 10_000 }).catch(() => undefined);
      const rows: { display: string; legal: string }[] = await page.locator('.item-content').evaluateAll((els) => els.map((e) => ({
        display: ((e.querySelector('.displayName') as HTMLElement | null)?.innerText ?? '').trim(),
        legal: ((e.querySelector('.businessName') as HTMLElement | null)?.innerText ?? '').trim(),
      })).filter((r) => r.display));
      const hits = rows.filter((r) => matchSeller(wanted, [r.display, r.legal]));
      if (hits.length !== 1) throw new Error(`Flipkart seller account for this client: ${hits.length ? 'more than one' : 'none'} of [${rows.map((r) => r.display).join(', ')}] matches ${wanted.join(' / ') || '(no store name)'}. Set the client's Flipkart store name.`);
      display = hits[0].display;
      const row = page.locator('.item-content').filter({ has: page.locator('.displayName', { hasText: new RegExp(`^\\s*${display.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) }) }).first();
      await row.click({ timeout: 10_000 }).catch(() => row.evaluate((e) => (e as HTMLElement).click()));
      // The chosen row opens its own 2-step login: Send OTP → code from the ops mailbox → Access (learned 10 Dec 2026).
      const sendOtp = page.getByRole('button', { name: /^\s*send otp\s*$/i }).first();
      // Signed in with an OTP already: Flipkart does not ask for a second one, only Access (22 Dec 2026).
      const second = await sendOtp.waitFor({ timeout: otpForm ? 5000 : 10_000 }).then(() => true, () => false);
      if (second) {
        const otpFrom = new Date();
        await sendOtp.click({ timeout: 10_000 });
        const code = await this.mail.waitForOtp('FLIPKART', otpFrom);
        if (!code) throw new Error('Flipkart sent no OTP to the ops mailbox in 2 minutes (seller picker)');
        for (let i = 0; i < code.length; i++) await boxes.nth(i).fill(code[i]);
      }
      await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some((b) => /^\s*access\s*$/i.test(b.innerText) && !b.disabled), undefined, { timeout: 15_000 });
      await page.getByRole('button', { name: /^\s*access\s*$/i }).first().click({ timeout: 10_000 });
      await page.waitForURL(/#dashboard/, { timeout: 45_000 });
    }
    const otpAsked = !display && !otpForm && await boxes.first().waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
    if (otpAsked) {
      const code = await this.mail.waitForOtp('FLIPKART', started);
      if (!code) throw new Error('Flipkart asked for an OTP but none reached the ops mailbox in 2 minutes');
      for (let i = 0; i < code.length; i++) await boxes.nth(i).fill(code[i]);
    }
    await page.waitForURL(/#dashboard/, { timeout: 30_000 });
    await page.waitForTimeout(3000);
    const now = await this.currentFlipkartSeller(page);
    if (!now || !(display ? now === display || matchSeller([display], [now]) : matchSeller(wanted, [now]))) throw new Error(`Signed in on Flipkart seller "${now || '?'}", not this client's (${display || wanted.join(' / ')}); stopped`);
    if (orgId) await this.remember(orgId, 'flipkart.seller', now);
  }

  /** New Flipkart sign-in form: the code goes in one box or in one box per digit; some versions submit by themselves. */
  private async flipkartOtpForm(page: Page, started: Date, picker: ReturnType<Page['locator']>) {
    // "Enter OTP sent to o*s@…" → one box per digit → "Continue to login" (seen 22 Dec 2026).
    const otp = page.locator('xpath=//*[contains(text(),"Enter OTP")]/following::input[1]').first();
    let seen = false;
    for (let k = 0; k < 25 && !seen; k++) {
      if (await picker.isVisible().catch(() => false) || page.url().includes('#dashboard')) return;
      seen = await otp.isVisible().catch(() => false);
      if (!seen) await page.waitForTimeout(1000);
    }
    if (!seen) throw new Error('Flipkart sign-in: no OTP box after Continue');
    let code = await this.mail.waitForOtp('FLIPKART', started, 60_000);
    if (!code) { // owner, 22 Dec 2026: no code in a minute → Resend OTP, once
      await page.getByText(/^\s*resend otp\s*$/i).first().click({ timeout: 10_000 }).catch(() => undefined);
      code = await this.mail.waitForOtp('FLIPKART', started, 120_000);
    }
    if (!code) throw new Error('Flipkart asked for an OTP but none reached the ops mailbox, also after Resend OTP');
    await otp.click({ timeout: 10_000 });
    await page.keyboard.type(code, { delay: 150 }); // the boxes move on by themselves
    const go = page.getByRole('button', { name: /^\s*continue to login\s*$/i }).first();
    for (let k = 0; k < 45; k++) {
      if (await picker.isVisible().catch(() => false) || page.url().includes('#dashboard')) return;
      if (k % 10 === 1 && await go.isEnabled({ timeout: 1000 }).catch(() => false)) await go.click({ timeout: 5000 }).catch(() => undefined);
      await page.waitForTimeout(1000);
    }
    throw new Error('Flipkart sign-in: the page did not open after the OTP');
  }

  /** Straight to one Seller Hub page: when already signed in as this client's seller the home page is skipped (saves about 8 s). */
  async flipkartAt(page: Page, orgId: string, url: string) {
    await page.goto(url, { waitUntil: 'commit', timeout: 45_000 });
    const seller = page.locator('#trigger-single-select').first();
    const login = page.locator('button:has-text("Login"), input[name=username]').first();
    await seller.or(login).first().waitFor({ timeout: 25_000 }).catch(() => undefined);
    if (page.url().includes('#dashboard') && !page.url().includes('referral_url') && await seller.isVisible().catch(() => false)) {
      let current = '';
      for (let i = 0; i < 20 && !current; i++) { current = (await seller.innerText({ timeout: 1000 }).catch(() => '')).trim(); if (!current) await page.waitForTimeout(200); }
      if (current && matchSeller(await this.flipkartSellerNames(orgId), [current])) return;
    }
    await this.flipkartLogin(page, orgId);
    await page.goto('about:blank').catch(() => undefined);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  }

  private async currentFlipkartSeller(page: Page) {
    return ((await page.locator('#trigger-single-select').first().innerText({ timeout: 15_000 }).catch(() => '')) ?? '').trim();
  }

  /** Names that identify the client's Flipkart seller: store name, legal name, brand name. No org (admin probe): the default seller. */
  private async flipkartSellerNames(orgId?: string): Promise<string[]> {
    if (!orgId) return [process.env.FLIPKART_DEFAULT_SELLER ?? 'InfiniteMultitrade'];
    // Learned at an earlier sign-in: the exact seller row of this client.
    const known = await this.recall(orgId, 'flipkart.seller');
    if (known) return [known];
    const [acct, org] = await Promise.all([
      this.db.marketplaceAccount.findUnique({ where: { organizationId_marketplace: { organizationId: orgId, marketplace: 'FLIPKART' } }, select: { storeName: true } }),
      this.db.organization.findUnique({ where: { id: orgId }, select: { legalName: true, brandName: true } }),
    ]);
    return [acct?.storeName, org?.legalName, org?.brandName].filter((x): x is string => Boolean(x?.trim()));
  }

  /**
   * Signs the ops user in to Seller Central India: email → password → 2-step code. The code comes from the authenticator
   * secret (OPS_AMAZON_TOTP_SECRET, set up when the ops user enabled 2-Step Verification) or, if Amazon e-mails it, from the
   * ops mailbox. Then the account picker: the client's seller account, marketplace India. A saved session skips all of it.
   */
  async amazonLogin(page: Page) {
    await page.goto('https://sellercentral.amazon.in/home', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(4000);
    if (!/\/ap\/|signin|\/login/i.test(page.url()) && !(await page.locator('#ap_email, #ap_password').count())) return;
    const started = new Date();
    const pw = process.env.OPS_AMAZON_PASSWORD;
    if (!pw) throw new Error('OPS_AMAZON_PASSWORD is not set');
    const pwBox = page.locator('#ap_password');
    if (await page.locator('#ap_email').isVisible().catch(() => false)) {
      await page.locator('#ap_email').click();
      await page.locator('#ap_email').fill('');
      await page.locator('#ap_email').pressSequentially(config.opsUser.email, { delay: 40 });
      await page.waitForTimeout(600);
      // The unified sign-in page ignores a too-early click on Continue: press Enter, then click, until the password box shows.
      for (const go of [() => page.keyboard.press('Enter'), () => page.locator('#continue').first().click({ timeout: 5000 })]) {
        await go().catch(() => undefined);
        if (await pwBox.waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false)) break;
      }
    }
    if (await page.locator('#auth-captcha-guess, #captchacharacters').count()) throw new Error('Amazon asked for a captcha: the team must sign in once by hand (captchas are never solved by the bot)');
    await pwBox.click({ timeout: 15_000 });
    await pwBox.pressSequentially(pw, { delay: 40 });
    await page.locator('#auth-remember-me, input[name=rememberMe]').first().check().catch(() => undefined);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(4000);
    if (await page.locator('#auth-captcha-guess, #captchacharacters').count()) throw new Error('Amazon asked for a captcha: the team must sign in once by hand (captchas are never solved by the bot)');
    const otpBox = page.locator('#auth-mfa-otpcode, input[name=otpCode], input[name=code]').first();
    if (await otpBox.isVisible({ timeout: 8000 }).catch(() => false)) {
      const secret = process.env.OPS_AMAZON_TOTP_SECRET;
      const code = secret ? totp(secret) : await this.mail.waitForOtp('AMAZON', started);
      if (!code) throw new Error('Amazon asked for a 2-step code: set OPS_AMAZON_TOTP_SECRET (authenticator) or no code reached the ops mailbox in 2 minutes');
      await otpBox.fill(code);
      await page.locator('#auth-mfa-remember-device').check().catch(() => undefined);
      await page.locator('#auth-signin-button, input[type=submit]').first().click();
      await page.waitForTimeout(5000);
    }
    // Account picker ("Select an account"): one seller today; pick India and confirm.
    if (/account-switcher|merchant-picker/i.test(page.url()) || await page.getByText(/select an account/i).count()) {
      await page.getByText(/^India$/).first().click({ timeout: 10_000 }).catch(() => undefined);
      await page.getByRole('button', { name: /select account/i }).click({ timeout: 10_000 }).catch(() => undefined);
      await page.waitForTimeout(5000);
    }
    if (/\/ap\/|signin/i.test(page.url())) throw new Error(`Amazon sign-in did not finish (${page.url().slice(0, 120)})`);
  }

  /** Known Seller Hub popups (notification prompt, tutorial video, "New Listings Page") are closed before each step. */
  async dismissPopups(page: Page) {
    const quick = { timeout: 600 };
    await page.locator('#moe-dontallow_button').click(quick).catch(() => undefined);
    // "New Listings Page! What are its benefits?" ignores Escape; its only button closes the tour (no setting changes).
    if (await page.getByText('What are its benefits?').isVisible().catch(() => false)) await page.getByRole('button', { name: 'View the new page' }).click(quick).catch(() => undefined);
    // "Learn To Do Single Listing" (a YouTube video card): its blue Close button, else the ×, else Escape.
    for (let i = 0; i < 3 && await page.getByText('Learn To Do Single Listing').first().isVisible().catch(() => false); i++) {
      const ok = await page.locator('button:has-text("Close")').last().click({ timeout: 2000, force: true }).then(() => true).catch(() => false)
        || await page.getByText('Learn To Do Single Listing').first().locator('xpath=ancestor::*[.//button][1]//button').first().click({ timeout: 2000, force: true }).then(() => true).catch(() => false);
      if (!ok) await page.keyboard.press('Escape').catch(() => undefined);
      await page.waitForTimeout(800);
    }
    // "A new way to add your variants!" (product details page): an info card with one Continue button.
    for (let i = 0; i < 3 && await page.getByText('A new way to add your variants').first().isVisible().catch(() => false); i++) {
      const ok = await page.locator('button:has-text("Continue")').last().click({ timeout: 2000, force: true }).then(() => true).catch(() => false);
      if (!ok) await page.keyboard.press('Escape').catch(() => undefined);
      await page.waitForTimeout(800);
    }
  }

  /** "text=Login", "role=button[name=Next]" or any Playwright selector; plain words match visible text. */
  private target(page: Page, sel: string) {
    if (/^(text=|role=|css=|xpath=|#|\.|\[|input|button|a\b|div|span)/.test(sel)) return page.locator(sel).first();
    return page.getByText(sel, { exact: false }).first();
  }

  /** Visible inputs, buttons and links (what a person could click), for learning the flow. */
  private async elements(page: Page) {
    return page.evaluate(() => {
      const out: string[] = [];
      const els = Array.from(document.querySelectorAll('input, button, a, select, textarea, [role=button]')) as HTMLElement[];
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        const tag = el.tagName.toLowerCase();
        const i = el as HTMLInputElement;
        const name = (el.getAttribute('aria-label') || i.placeholder || el.innerText || i.name || el.id || '').trim().replace(/\s+/g, ' ').slice(0, 60);
        out.push(`${tag}${i.type ? `[${i.type}]` : ''}${el.id ? `#${el.id}` : ''}${i.name ? `[name=${i.name}]` : ''} "${name}"`);
        if (out.length >= 60) break;
      }
      return out;
    }).catch(() => []);
  }
}

/** Seller names match when, ignoring case, spaces, dots and company suffixes, one is the other or contains it (5+ letters). */
/**
 * Owner's rule for every wait (11 Dec 2026): never keep a browser open while a marketplace prepares something.
 * Close it, then open a fresh one after 30 s, 1, 5, 10, 20 minutes, and every 20 minutes after that.
 */
export const WAIT_STEPS_MS = [30_000, 60_000, 5 * 60_000, 10 * 60_000, 20 * 60_000];
export const nextWaitMs = (checksDone: number) => WAIT_STEPS_MS[Math.min(Math.max(checksDone, 0), WAIT_STEPS_MS.length - 1)];

export function matchSeller(wanted: string[], seen: string[]): boolean {
  const norm = (x: string) => x.toLowerCase().replace(/\b(private|pvt|limited|ltd|llp|opc)\b/g, '').replace(/[^a-z0-9]/g, '');
  for (const w of wanted.map(norm)) for (const s of seen.map(norm)) {
    if (!w || !s) continue;
    if (w === s || (w.length >= 5 && s.includes(w)) || (s.length >= 5 && w.includes(s))) return true;
  }
  return false;
}
