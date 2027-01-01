import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { StorageService } from '../documents/storage.service';
import { skuKey } from '../reports/flipkart-orders-pl';
import { FlipkartListingFileService } from './flipkart-listing-file.service';
import { FlipkartStockZeroService, listingsOf, type Listing } from './flipkart-stock-zero.service';
import { PortalBotService, nextWaitMs } from './portal-bot.service';
import { setStock } from './xls-cells';

/**
 * Stock of many listings at once with Flipkart's listing file (taught by the owner, 1 Jan 2027):
 * Listings → Active → Downloads → Download Listing File → recent downloads → download it → change only the stock cells →
 * the same page → upload the listing file. The file keeps its name and stays .xls, as Flipkart gave it.
 * Only the owner starts this, with the number for every SKU; the owner's message is the approval. Done is said only after
 * Flipkart's own stock counts show it. The file is uploaded once, never a second time for the same request.
 */
export const FILE_KIND = 'FLIPKART_STOCK_FILE';
const LISTINGS = 'https://seller.flipkart.com/index.html#dashboard/listings-management?listingState=ACTIVE';
const MENU = '[data-testid="trigger-menu-download-menu-btn"] button';
const GIVE_UP_MS = 3 * 3_600_000;
type Shot = { step: string; png: string };
interface Input { items: { item: string; units: number }[]; onceId?: string; askedAt?: number; uploadingAt?: number; uploadedAt?: number; checks?: number; fileName?: string; want?: (Listing & { item: string; units: number })[]; before?: Record<string, number>; left?: Record<string, string> }

@Injectable()
export class FlipkartStockFileService implements OnModuleInit {
  private readonly log = new Logger('StockFile');
  private readonly busy = new Set<string>();
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly storage: StorageService, private readonly bot: PortalBotService,
    private readonly agent: ManagerAgentService, private readonly files: FlipkartListingFileService, private readonly stock: FlipkartStockZeroService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('flipkart_stock_file', (orgId, input) => this.start(orgId, (input as { items?: Input['items'] }).items ?? []));
    setTimeout(() => void this.resume().catch((e) => this.log.warn(`resume: ${(e as Error).message}`)), 45_000).unref();
  }
  private async resume() {
    for (const r of await this.db.portalRun.findMany({ where: { kind: FILE_KIND, status: 'RUNNING', createdAt: { gt: new Date(Date.now() - 6 * 3_600_000) } }, select: { id: true, organizationId: true } })) this.later(r.id, r.organizationId, 5000);
    // One request given by the owner outside the chat: {"id","org","items":[{"item","units"}]}; each id runs once.
    const once = JSON.parse(process.env.STOCK_FILE_ONCE || 'null') as { id: string; org: string; items: Input['items'] } | null;
    if (!once || await this.db.portalRun.findFirst({ where: { kind: FILE_KIND, organizationId: once.org, input: { path: ['onceId'], equals: once.id } }, select: { id: true } })) return;
    this.log.log(`once ${once.id}: ${await this.start(once.org, once.items, once.id)}`);
  }

  async start(orgId: string, items: Input['items'], onceId?: string): Promise<string> {
    if (!this.bot.configured) return 'Not started: the portal bot is not set up on this server.';
    if (!items.length || items.length > 200 || items.some((i) => !String(i.item ?? '').trim() || !Number.isInteger(i.units) || i.units < 0 || i.units > 100_000)) return 'Not started: give every item with a whole number from 0 to 100000.';
    const known = await this.stock.items(orgId), unknown = items.filter((i) => !known.includes(skuKey(i.item))).map((i) => i.item);
    if (unknown.length) return `Not started: no item is called exactly ${unknown.join(', ')}. Known items: ${known.slice(0, 40).join(', ')}.`;
    if (new Set(items.map((i) => skuKey(i.item))).size !== items.length) return 'Not started: an item is given twice.';
    if (await this.db.portalRun.findFirst({ where: { organizationId: orgId, kind: FILE_KIND, status: 'RUNNING' }, select: { id: true } })) return 'Not started: a listing file update is already running for this client; its result will be posted here.';
    const input: Input = { items: items.map((i) => ({ item: skuKey(i.item), units: i.units })), ...(onceId ? { onceId } : {}) };
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: FILE_KIND, status: 'RUNNING', input: input as unknown as Prisma.InputJsonValue } });
    await this.audit.log({ action: 'stock_file.requested', entity: 'PortalRun', entityId: run.id, organizationId: orgId, after: { items: input.items, from: 'OWNER' } as unknown as Prisma.InputJsonValue });
    this.later(run.id, orgId, 0);
    return `Started: the bot downloads Flipkart's listing file, sets ${input.items.map((i) => `${i.item} to ${i.units}`).join(', ')} on every active SKU, and uploads the same file. It is NOT done yet: the result is posted here when Flipkart shows the new stock.`;
  }

  /** The browser is closed while Flipkart prepares the file or works on it (owner's waiting rule). */
  private later(runId: string, orgId: string, ms: number) {
    setTimeout(() => {
      if (this.busy.has(orgId)) return this.later(runId, orgId, 30_000);
      this.busy.add(orgId);
      void this.step(runId, orgId).catch((e) => this.log.warn((e as Error).message)).finally(() => this.busy.delete(orgId));
    }, ms).unref();
  }

  private async step(runId: string, orgId: string) {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id: runId } });
    if (run.status !== 'RUNNING') return;
    const input = run.input as unknown as Input, shots = (Array.isArray(run.shots) ? run.shots : []) as unknown as Shot[];
    const save = (data: Prisma.PortalRunUpdateInput = {}) => this.db.portalRun.update({ where: { id: runId }, data: { ...data, input: input as unknown as Prisma.InputJsonValue, shots: shots.slice(-8) as unknown as Prisma.InputJsonValue } });
    let opened: Awaited<ReturnType<PortalBotService['openPage']>> | null = null;
    const snap = async (step: string) => { const png = await opened?.holder.page.screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
    try {
      // The server stopped while the file was being sent: whether Flipkart has it is not known, so it is only checked.
      if (input.uploadingAt && !input.uploadedAt) { input.uploadedAt = input.uploadingAt; await save(); }
      opened = await this.bot.openPage('ops-flipkart', orgId, 'STOCK_UPDATE');
      const page = opened.holder.page, asks = this.stock.listen(page);
      await this.bot.flipkartAt(page, orgId, LISTINGS);
      await page.locator(MENU).first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(3000);
      await this.bot.dismissPopups(page);

      if (input.uploadedAt) return await this.check(page, asks, orgId, runId, input, save, snap);
      if (!input.askedAt) {
        await this.files.menu(page, this.files.OPT_LISTING);
        await page.waitForTimeout(4000);
        input.askedAt = Date.now(); input.checks = 0;
        await snap('Downloads → Download Listing File'); await save();
        this.log.log('listing file asked for');
        return this.later(runId, orgId, nextWaitMs(0));
      }
      const row = await this.files.ready(page, input.askedAt);
      if (!row) {
        if (Date.now() - input.askedAt > GIVE_UP_MS) throw new Error('Flipkart did not finish the listing file within 3 hours');
        input.checks = (input.checks ?? 0) + 1; await save();
        return this.later(runId, orgId, nextWaitMs(input.checks));
      }
      const got = await this.files.downloadNamed(page, row.i);
      // The name the browser would give the file, else the one in Downloads History.
      const name = [got.name, row.name].map((n) => (n ?? '').trim()).find((n) => /\.xls$/i.test(n));
      this.log.log(`downloaded "${got.name}" (history: "${row.name}"), ${got.buf.length} bytes`);
      if (!name) throw new Error(`the listing file is not .xls (${got.name ?? row.name})`);
      const want = await this.wanted(page, asks, orgId, input);
      if (!want.length) { await save({ status: 'DONE' }); return await this.tell(orgId, 'No active Flipkart listing of these items can be changed with the file, so nothing was uploaded.', true); }
      const made = setStock(got.buf, want);
      this.log.log(`${made.info}; ${want.length} stock cells changed`);
      // The column is the right one only when it says what Flipkart's own counts say (one or two may have sold meanwhile).
      const known = want.filter((w) => input.before![w.sku] !== undefined), same = known.filter((w) => made.before[w.sku] === input.before![w.sku]).length;
      this.log.log(`stock in the file equals Flipkart's count on ${same} of ${known.length}`);
      if (!known.length || same < known.length * 0.8) throw new Error(`the stock in the file is not Flipkart's stock (${same} of ${known.length} equal); ${made.info}`);
      input.fileName = name; input.want = want;
      await this.keep(orgId, name, got.buf, 'before'); await this.keep(orgId, name, made.file, 'after');
      await save();
      await this.upload(page, name, made.file, async () => { input.uploadingAt = Date.now(); await snap('Before Upload'); await save(); });
      input.uploadedAt = Date.now(); input.checks = 0;
      await snap('After Upload'); await save();
      await this.audit.log({ action: 'stock_file.uploaded', entity: 'PortalRun', entityId: runId, organizationId: orgId, after: { file: name, skus: want.map((w) => w.sku), units: input.items, before: input.before } as unknown as Prisma.InputJsonValue });
      this.later(runId, orgId, nextWaitMs(0));
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 900);
      this.log.warn(`stopped: ${msg}`);
      await snap('Stopped here');
      if (input.uploadedAt && Date.now() - input.uploadedAt < GIVE_UP_MS) { input.checks = (input.checks ?? 0) + 1; await save({ error: msg }); return this.later(runId, orgId, nextWaitMs(input.checks)); }
      await save({ status: 'FAILED', error: msg });
      await this.tell(orgId, `Flipkart listing file update stopped: ${msg}. ${input.uploadingAt ? 'The upload had begun; please look at the stock on Flipkart.' : 'Nothing was uploaded, no stock was changed.'}`, true);
    } finally { await opened?.close(); }
  }

  /** The active listings of the asked items. FBF stock and stock kept at several places cannot be set with one number. */
  private async wanted(page: Page, asks: ReturnType<FlipkartStockZeroService['listen']>, orgId: string, input: Input) {
    const all = await this.stock.active(page, asks), saved = await this.stock.savedItems(orgId);
    input.left = {}; input.before = {};
    const want: NonNullable<Input['want']> = [];
    for (const i of input.items) for (const l of listingsOf(i.item, all, (sku) => this.stock.entry(saved, sku).item)) {
      if (l.profile && l.profile !== 'NON_FBF') input.left[l.sku] = 'stock is in a Flipkart warehouse (FBF)'; else want.push({ ...l, item: i.item, units: i.units });
    }
    const counts = await this.stock.counts(page, asks, want);
    return want.filter((w) => { const c = counts.get(w.listingId); if (c) input.before![w.sku] = c.units; if (c && c.places > 1) { input.left![w.sku] = 'stock is kept at more than one location'; return false; } return true; });
  }

  /** Upload menu → listing file → choose the file → Upload. `before` runs just before the file can leave. */
  async upload(page: Page, name: string, file: Buffer, before: () => Promise<void>) {
    const seen = () => page.evaluate(() => Array.from(document.querySelectorAll('button, a, [role="button"], [role="menuitem"], [data-testid], input[type="file"]')).filter((e) => /upload/i.test(`${e.getAttribute('data-testid') ?? ''} ${(e.textContent ?? '').slice(0, 80)}`) || (e as HTMLInputElement).type === 'file').map((e) => `${e.tagName}${e.getAttribute('data-testid') ? `[${e.getAttribute('data-testid')}]` : ''} "${(e.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 50)}"${(e as HTMLInputElement).accept ? ` accept ${(e as HTMLInputElement).accept}` : ''}`).slice(0, 25).join('; '));
    this.log.log(`upload controls: ${await seen()}`);
    /** Marks the innermost visible control whose whole text is this. */
    const click = (re: string) => page.evaluate((src) => {
      const r = new RegExp(src, 'i');
      const hit = Array.from(document.querySelectorAll('button, a, [role="button"], [role="menuitem"], [role="option"], li, div, span')).filter((e) => r.test((e.textContent ?? '').replace(/\s+/g, ' ').trim()) && (e as HTMLElement).getClientRects().length && !(e as HTMLButtonElement).disabled);
      const e = hit.find((x) => x.tagName === 'BUTTON') ?? hit[hit.length - 1];
      if (e) (e as HTMLElement).click();
      return Boolean(e);
    }, re);
    const input = page.locator('input[type="file"]');
    const LISTING = '^(bulk )?upload( the)? listings?( file)?s?$';
    if (!(await input.count()) && !(await click(LISTING))) {
      const menu = page.locator('[data-testid="trigger-menu-upload-menu-btn"] button').first();
      if (await menu.count()) await menu.evaluate((e) => (e as HTMLElement).click()); else if (!(await click('^(bulk )?uploads?$'))) throw new Error(`no Upload button on the listings page; seen: ${await seen()}`);
      await page.waitForTimeout(2000);
      this.log.log(`upload menu: ${await seen()}`);
      if (!(await input.count()) && !(await click(LISTING))) throw new Error(`no "Upload Listing File" in the menu; seen: ${await seen()}`);
    }
    await input.first().waitFor({ state: 'attached', timeout: 15_000 }).catch(async () => { throw new Error(`no place to choose the file; seen: ${await seen()}`); });
    if (await input.count() > 1) throw new Error(`more than one place to choose a file; seen: ${await seen()}`);
    const sent: string[] = [], other = new Set<string>();
    let pressedAny = false;
    const note = (r: { url(): string; status(): number; request(): { method(): string; url(): string }; text(): Promise<string> }) => {
      if (r.request().method() === 'GET') return;
      if (!/upload|bulk|file|listing/i.test(r.url()) || /listingsDataForStates|listingsStockCount/.test(r.url())) { other.add(new URL(r.url()).pathname.slice(0, 60)); return; }
      const at = `${r.request().method()} ${new URL(r.url()).pathname} ${r.status()}`;
      sent.push(at); void r.text().then((t) => this.log.log(`upload answer: ${at} ${t.replace(/\s+/g, ' ').slice(0, 300)}`)).catch(() => undefined);
    };
    page.on('response', note);
    // Some pages send the file as soon as it is chosen, so this counts as the upload.
    await before();
    await input.first().setInputFiles({ name, mimeType: 'application/vnd.ms-excel', buffer: file });
    await page.waitForTimeout(3000);
    this.log.log(`file chosen: ${await seen()}`);
    if (!sent.length) {
      // The button of the box the file was chosen in, never the page's own Upload menu.
      // Flipkart (1 Jan 2027): the file becomes a "Draft" in the Uploads menu, the file input goes away, and the button is [data-testid="Upload"].
      const own = page.locator('[data-testid="menu-items-upload-menu-btn"] button[data-testid="Upload"], button[data-testid="Upload"]').first();
      let pressed = '';
      if (await own.count()) { pressed = 'Upload'; await own.click({ timeout: 8000 }).catch(() => own.evaluate((e) => (e as HTMLElement).click(), undefined, { timeout: 5000 })); } else pressed = await input.first().evaluate((el) => {
        for (let box = el.parentElement; box && box !== document.body; box = box.parentElement) {
          const b = Array.from(box.querySelectorAll('button')).find((x) => /^(upload( listings?)?( file)?|submit|proceed|confirm)$/i.test((x.textContent ?? '').replace(/\s+/g, ' ').trim()) && !x.disabled && !x.closest('[data-testid^="trigger-menu"]'));
          if (b) { b.click(); return (b.textContent ?? '').trim(); }
        }
        return '';
      }, undefined, { timeout: 5000 }).catch(() => '');
      pressedAny = Boolean(pressed);
      this.log.log(`pressed "${pressed}"`);
      for (let i = 0; i < 60 && !sent.length; i++) await page.waitForTimeout(500);
    }
    await page.waitForTimeout(5000);
    page.off('response', note);
    this.log.log(`after upload: ${sent.join(', ') || `no request seen (others: ${[...other].slice(0, 15).join(', ')})`}; page: ${(await page.evaluate(() => Array.from(document.querySelectorAll('[role="dialog"], [data-testid*="drawer"], [class*="oast"], [class*="nackbar"]')).map((e) => (e as HTMLElement).innerText).join(' / ')).catch(() => '')).replace(/\s+/g, ' ').slice(0, 500)}`);
    if (!sent.length && pressedAny) return; // pressed, answer not recognised: Flipkart's counts decide
    if (!sent.length) throw new Error('the file was chosen, but Flipkart did not take it');
    const bad = sent.filter((s) => !/ 2\d\d$/.test(s));
    if (bad.length === sent.length) throw new Error(`Flipkart refused the file (${bad.join(', ')})`);
  }

  /** Flipkart's own counts decide. */
  private async check(page: Page, asks: ReturnType<FlipkartStockZeroService['listen']>, orgId: string, runId: string, input: Input, save: (d?: Prisma.PortalRunUpdateInput) => Promise<unknown>, snap: (s: string) => Promise<void>) {
    const want = input.want ?? [];
    for (let i = 0; i < 40 && !asks.body; i++) await page.waitForTimeout(250);
    const now = await this.stock.counts(page, asks, want);
    // A few may already be sold again.
    const shows = (w: (typeof want)[number]) => { const u = now.get(w.listingId)?.units; return u !== undefined && (u === w.units || (u > 0 && u < w.units && u !== input.before?.[w.sku])); };
    const open = want.filter((w) => !shows(w));
    this.log.log(`check ${input.checks}: ${want.length - open.length} of ${want.length} show the new stock`);
    if (open.length) {
      const note = await this.files.history(page).catch(() => '');
      if (note) this.log.log(`history: ${note}`);
      if (Date.now() - input.uploadedAt! < GIVE_UP_MS) { input.checks = (input.checks ?? 0) + 1; await snap(`Check ${input.checks}`); await save(); return this.later(runId, orgId, nextWaitMs(input.checks)); }
    }
    for (const i of input.items) {
      const mine = want.filter((w) => w.item === i.item);
      const c = mine.map((w) => now.get(w.listingId)?.units);
      if (mine.length && !Object.keys(input.left ?? {}).length && c.every((u) => u !== undefined)) await this.db.stockItem.updateMany({ where: { organizationId: orgId, item: i.item }, data: { fkUnits: c.reduce<number>((a, u) => a + u!, 0), fkSkus: c.filter((u) => u! > 0).length, fkAt: new Date(), ...(i.units ? { keepZeroBalance: null } : {}) } });
    }
    const left = { ...input.left, ...Object.fromEntries(open.map((w) => [w.sku, `Flipkart shows ${now.get(w.listingId)?.units ?? 'no number'}`])) };
    await snap('Finished');
    await save({ status: open.length === want.length ? 'FAILED' : 'DONE', error: Object.keys(left).length ? Object.entries(left).map(([s, w]) => `${s}: ${w}`).join('; ').slice(0, 1000) : null });
    await this.audit.log({ action: 'stock_file.done', entity: 'PortalRun', entityId: runId, organizationId: orgId, after: { items: input.items, set: want.length - open.length, left, before: input.before } as unknown as Prisma.InputJsonValue });
    const text = `Flipkart stock with the listing file (${input.fileName}): ${input.items.map((i) => `${i.item} → ${i.units}`).join(', ')}. ${want.length - open.length} of ${want.length} SKUs show the new stock on Flipkart.${Object.keys(left).length ? ` Not changed: ${Object.entries(left).map(([s, w]) => `${s} (${w})`).join(', ')}.` : ''}`;
    this.log.log(`finished: ${text.slice(0, 1500)}`);
    await this.tell(orgId, text, open.length > 0);
  }

  private async keep(orgId: string, name: string, buf: Buffer, when: 'before' | 'after') {
    await this.db.$transaction(async (tx) => {
      const fileKey = await this.storage.put(buf, tx);
      await tx.document.create({ data: { organizationId: orgId, kind: 'REPORT', title: `Flipkart listing file, ${when} the stock update`, fileName: name, visibility: 'INTERNAL', fileKey, sha256: createHash('sha256').update(buf).digest('hex'), mimeType: 'application/vnd.ms-excel', sizeBytes: buf.length, uploadedById: 'portal-bot' } });
    });
  }
  private async tell(orgId: string, body: string, alert = false) { await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', ...(alert ? { kind: 'alert' } : {}), body: body.slice(0, 6000) } }).catch(() => undefined); }
}
