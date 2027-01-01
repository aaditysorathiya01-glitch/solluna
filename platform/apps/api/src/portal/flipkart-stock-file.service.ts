import { BadRequestException, Body, Controller, HttpCode, Injectable, Logger, OnModuleInit, Post } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';
import { z } from 'zod';
import { CurrentUser, CustomerOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { AuditService } from '../common/audit.service';
import { PrismaService } from '../common/prisma.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { PipelineService } from '../chat/pipeline.service';
import { StorageService } from '../documents/storage.service';
import { EntitlementsService } from '../features/entitlements.service';
import { skuKey } from '../reports/flipkart-orders-pl';
import { packsFrom } from '../stock/stock-days';
import { FlipkartListingFileService } from './flipkart-listing-file.service';
import { FlipkartStockZeroService, listingsOf, type Listing } from './flipkart-stock-zero.service';
import { PortalBotService, nextWaitMs } from './portal-bot.service';
import { setStock } from './xls-cells';

/**
 * Stock of many listings at once with Flipkart's listing file (taught by the owner, 1 Jan 2027):
 * Listings → Active → Downloads → Download Listing File → recent downloads → download it → change only the stock cells →
 * the same page → upload the listing file. The file keeps its name and stays .xls, as Flipkart gave it.
 * The owner starts it from the private chat with the number for every SKU; the owner's message is the approval. The client starts
 * it from the dashboard for the items selected there (1 Jan 2027), never above the units in hand, packs as many as those units
 * make; that confirmation is the approval. Done is said only after
 * Flipkart's own stock counts show it. The file is uploaded once, never a second time for the same request.
 */
export const FILE_KIND = 'FLIPKART_STOCK_FILE';
const LISTINGS = 'https://seller.flipkart.com/index.html#dashboard/listings-management?listingState=ACTIVE';
const MENU = '[data-testid="trigger-menu-download-menu-btn"] button';
const GIVE_UP_MS = 3 * 3_600_000;
type Shot = { step: string; png: string };
/** onlyEmpty: only SKUs at 0 are filled. kept: what stays on Flipkart for those items. skip: items whose Flipkart total is not known from this run. */
interface Input { items: { item: string; units: number; onlyEmpty?: boolean }[]; kept?: Record<string, { units: number; skus: number }>; skip?: string[]; from?: 'OWNER' | 'CLIENT'; packs?: boolean; onceId?: string; askedAt?: number; uploadingAt?: number; uploadedAt?: number; checks?: number; fileName?: string; want?: (Listing & { item: string; units: number })[]; before?: Record<string, number>; left?: Record<string, string> }

@Injectable()
export class FlipkartStockFileService implements OnModuleInit {
  private readonly log = new Logger('StockFile');
  private readonly busy = new Set<string>();
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly storage: StorageService, private readonly bot: PortalBotService,
    private readonly agent: ManagerAgentService, private readonly files: FlipkartListingFileService, private readonly stock: FlipkartStockZeroService,
    private readonly pipelines: PipelineService, private readonly ent: EntitlementsService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('flipkart_stock_file', (orgId, input) => this.start(orgId, (input as { items?: Input['items'] }).items ?? []));
    this.stock.withFile = (orgId, item, units, o) => this.start(orgId, [{ item, units, ...(o.onlyEmpty ? { onlyEmpty: true } : {}) }], { from: o.from === 'CLIENT' ? 'CLIENT' : undefined, packs: true, by: o.by ?? undefined, join: true });
    setTimeout(() => void this.resume().catch((e) => this.log.warn(`resume: ${(e as Error).message}`)), 45_000).unref();
  }
  private async resume() {
    for (const r of await this.db.portalRun.findMany({ where: { kind: FILE_KIND, status: 'RUNNING', createdAt: { gt: new Date(Date.now() - 6 * 3_600_000) } }, select: { id: true, organizationId: true } })) this.later(r.id, r.organizationId, 5000);
    // One request given by the owner outside the chat: {"id","org","items":[{"item","units"}]}; each id runs once.
    const once = JSON.parse(process.env.STOCK_FILE_ONCE || 'null') as { id: string; org: string; items: Input['items'] } | null;
    if (!once || await this.db.portalRun.findFirst({ where: { kind: FILE_KIND, organizationId: once.org, input: { path: ['onceId'], equals: once.id } }, select: { id: true } })) return;
    this.log.log(`once ${once.id}: ${await this.start(once.org, once.items, { onceId: once.id })}`);
  }

  /** Dashboard: the selected items at once, each with the stock the client wants Flipkart to show. */
  async fromDashboard(user: AuthUser, body: unknown) {
    const d = z.object({ items: z.array(z.object({ id: z.string().min(1).max(60), units: z.number().int().min(0).max(100_000) })).min(1).max(200) }).safeParse(body);
    if (!d.success) throw new BadRequestException('Select at least one item, each with a whole number.');
    const orgId = user.organizationId!, want = new Map(d.data.items.map((i) => [i.id, i.units]));
    const rows = await this.db.stockItem.findMany({ where: { organizationId: orgId, id: { in: [...want.keys()] } } });
    if (rows.length !== d.data.items.length) throw new BadRequestException('An item was not found. Please reload the page.');
    if (!(await this.ent.check(await this.ent.context(orgId), 'LOW_STOCK_ALERTS')).allowed) throw new BadRequestException('Stock services are part of the Growth and Premium plans.');
    const over = rows.find((i) => want.get(i.id)! > 0 && (!i.openingSetAt || want.get(i.id)! > i.balance));
    if (over) throw new BadRequestException(over.openingSetAt ? `${over.item}: only ${Math.max(0, over.balance)} in hand. Enter that number or less, or add the new stock in the Stock tab first.` : `${over.item}: enter its opening stock in the Stock tab first.`);
    const said = await this.start(orgId, rows.map((i) => ({ item: i.item, units: want.get(i.id)! })), { from: 'CLIENT', packs: true, by: user.id });
    if (!said.startsWith('Started')) throw new BadRequestException(/already running/.test(said) ? 'An update is already running. Please wait until it is finished, usually a few minutes.' : 'This could not be started. Please tell your manager in chat.');
    // Set to 0 on purpose: the dashboard does not ask to fill it again until new stock comes.
    for (const i of rows) await this.db.stockItem.update({ where: { id: i.id }, data: { keepZeroBalance: want.get(i.id) ? null : i.balance } });
    return { ok: true };
  }

  async start(orgId: string, items: Input['items'], opts: { onceId?: string; from?: 'CLIENT'; packs?: boolean; by?: string; join?: boolean } = {}): Promise<string> {
    if (!this.bot.configured) return 'Not started: the portal bot is not set up on this server.';
    if (!items.length || items.length > 200 || items.some((i) => !String(i.item ?? '').trim() || !Number.isInteger(i.units) || i.units < 0 || i.units > 100_000)) return 'Not started: give every item with a whole number from 0 to 100000.';
    const known = await this.stock.items(orgId), unknown = items.filter((i) => !known.includes(skuKey(i.item))).map((i) => i.item);
    if (unknown.length) return `Not started: no item is called exactly ${unknown.join(', ')}. Known items: ${known.slice(0, 40).join(', ')}.`;
    if (new Set(items.map((i) => skuKey(i.item))).size !== items.length) return 'Not started: an item is given twice.';
    const input: Input = { items: items.map((i) => ({ ...i, item: skuKey(i.item) })), from: opts.from ?? 'OWNER', packs: Boolean(opts.packs), ...(opts.onceId ? { onceId: opts.onceId } : {}) };
    const going = (await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: FILE_KIND, status: 'RUNNING' }, orderBy: { createdAt: 'asc' }, select: { id: true, input: true } })).map((r) => ({ id: r.id, input: r.input as unknown as Input }));
    if (going.length && !opts.join) return 'Not started: a listing file update is already running for this client; its result will be posted here.';
    const twice = input.items.find((i) => going.some((g) => g.input.items.some((x) => x.item === i.item)));
    if (twice) return `Already running for ${twice.item}; the result will be posted when it is done.`;
    // Buttons pressed one after the other share one file, as long as the bot has not begun with it.
    const open = this.busy.has(orgId) ? undefined : going.find((g) => !g.input.askedAt && g.input.from === input.from && g.input.packs === input.packs && !g.input.onceId);
    if (open) {
      await this.db.portalRun.update({ where: { id: open.id }, data: { input: { ...open.input, items: [...open.input.items, ...input.items] } as unknown as Prisma.InputJsonValue } });
      await this.audit.log({ action: 'stock_file.requested', entity: 'PortalRun', entityId: open.id, organizationId: orgId, after: { items: input.items, from: input.from, by: opts.by ?? null } as unknown as Prisma.InputJsonValue });
      return `Started: ${input.items.map((i) => i.item).join(', ')} goes with the update that is about to begin. It is NOT done yet: the result is posted here when Flipkart shows the new stock.`;
    }
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: FILE_KIND, status: 'RUNNING', input: input as unknown as Prisma.InputJsonValue } });
    await this.audit.log({ action: 'stock_file.requested', entity: 'PortalRun', entityId: run.id, organizationId: orgId, after: { items: input.items, from: input.from, by: opts.by ?? null } as unknown as Prisma.InputJsonValue });
    this.later(run.id, orgId, opts.join ? 20_000 : 0);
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
    // The file holds the stock of every listing: one at a time, and not while the other bot is setting SKUs to 0, or this file would undo that.
    if (!(run.input as unknown as Input).askedAt) {
      const before = await this.db.portalRun.findFirst({ where: { organizationId: orgId, status: 'RUNNING', createdAt: { gt: new Date(Date.now() - 6 * 3_600_000) }, OR: [{ kind: 'FLIPKART_STOCK_ZERO' }, { kind: FILE_KIND, createdAt: { lt: run.createdAt, gt: new Date(Date.now() - 6 * 3_600_000) } }] }, select: { id: true } });
      if (before) return this.later(runId, orgId, 30_000);
    }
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
      if (!want.length) {
        const why = Object.entries(input.left ?? {}).map(([s, w]) => `${s} (${w})`).join(', '), kept = Object.keys(input.kept ?? {});
        await save({ status: 'DONE' });
        return await this.tell(orgId, input, `Nothing was uploaded: no listing of ${input.items.map((i) => i.item).join(', ')} needed or could take a change.${kept.length ? ` Already on sale: ${kept.join(', ')}.` : ''}${why ? ` Left: ${why}.` : ''}`, !kept.length);
      }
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
      await this.tell(orgId, input, `Flipkart listing file update stopped: ${msg}. ${input.uploadingAt ? 'The upload had begun; please look at the stock on Flipkart.' : 'Nothing was uploaded, no stock was changed.'}`, true);
    } finally { await opened?.close(); }
  }

  /** The active listings of the asked items. FBF stock and stock kept at several places cannot be set with one number. */
  private async wanted(page: Page, asks: ReturnType<FlipkartStockZeroService['listen']>, orgId: string, input: Input) {
    const all = await this.stock.active(page, asks), saved = await this.stock.savedItems(orgId);
    input.left = {}; input.before = {}; input.kept = {}; input.skip = [];
    const want: NonNullable<Input['want']> = [], skip = (item: string) => { if (!input.skip!.includes(item)) input.skip!.push(item); };
    for (const i of input.items) for (const l of listingsOf(i.item, all, (sku) => this.stock.entry(saved, sku).item)) {
      if (l.profile && l.profile !== 'NON_FBF') { input.left[l.sku] = 'stock is in a Flipkart warehouse (FBF)'; skip(i.item); } else want.push({ ...l, item: i.item, units: input.packs ? packsFrom(i.units, this.stock.entry(saved, l.sku).packQty) : i.units });
    }
    const counts = await this.stock.counts(page, asks, want);
    return want.filter((w) => {
      const c = counts.get(w.listingId), onlyEmpty = input.items.find((i) => i.item === w.item)?.onlyEmpty;
      if (c && c.places > 1) { input.left![w.sku] = 'stock is kept at more than one location'; skip(w.item); return false; }
      if (onlyEmpty && !c) { input.left![w.sku] = 'Flipkart did not show its stock'; skip(w.item); return false; }
      if (onlyEmpty && c && c.units > 0) { const k = (input.kept![w.item] ??= { units: 0, skus: 0 }); k.units += c.units; k.skus++; return false; }
      if (onlyEmpty && !w.units) { input.left![w.sku] = 'the pack is bigger than the units in hand'; return false; }
      if (c) input.before![w.sku] = c.units;
      return true;
    });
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
      const kept = input.kept?.[i.item] ?? { units: 0, skus: 0 };
      if (mine.length && !input.skip?.includes(i.item) && c.every((u) => u !== undefined)) await this.db.stockItem.updateMany({ where: { organizationId: orgId, item: i.item }, data: { fkUnits: c.reduce<number>((a, u) => a + u!, kept.units), fkSkus: c.filter((u) => u! > 0).length + kept.skus, fkAt: new Date(), ...(i.units ? { keepZeroBalance: null } : {}) } });
    }
    const left = { ...input.left, ...Object.fromEntries(open.map((w) => [w.sku, `Flipkart shows ${now.get(w.listingId)?.units ?? 'no number'}`])) };
    await snap('Finished');
    await save({ status: open.length === want.length ? 'FAILED' : 'DONE', error: Object.keys(left).length ? Object.entries(left).map(([s, w]) => `${s}: ${w}`).join('; ').slice(0, 1000) : null });
    await this.audit.log({ action: 'stock_file.done', entity: 'PortalRun', entityId: runId, organizationId: orgId, after: { items: input.items, set: want.length - open.length, left, before: input.before } as unknown as Prisma.InputJsonValue });
    const text = `Flipkart stock with the listing file (${input.fileName})${input.packs ? ', packs as many as the units make' : ''}: ${input.items.map((i) => `${i.item} → ${i.units}${i.onlyEmpty ? ' (only SKUs at 0)' : ''}`).join(', ')}. ${want.length - open.length} of ${want.length} SKUs show the new stock on Flipkart.${Object.keys(left).length ? ` Not changed: ${Object.entries(left).map(([s, w]) => `${s} (${w})`).join(', ')}.` : ''}`;
    this.log.log(`finished: ${text.slice(0, 1500)}`);
    await this.tell(orgId, input, text, open.length > 0);
  }

  private async keep(orgId: string, name: string, buf: Buffer, when: 'before' | 'after') {
    await this.db.$transaction(async (tx) => {
      const fileKey = await this.storage.put(buf, tx);
      await tx.document.create({ data: { organizationId: orgId, kind: 'REPORT', title: `Flipkart listing file, ${when} the stock update`, fileName: name, visibility: 'INTERNAL', fileKey, sha256: createHash('sha256').update(buf).digest('hex'), mimeType: 'application/vnd.ms-excel', sizeBytes: buf.length, uploadedById: 'portal-bot' } });
    });
  }
  private async tell(orgId: string, input: Input, body: string, alert = false) {
    const mine = input.from === 'CLIENT';
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', ...(alert ? { kind: 'alert' } : {}), body: `${mine ? 'The client asked on the dashboard. ' : ''}${body}`.slice(0, 6000) } }).catch(() => undefined);
    if (!mine) return;
    const info = `${body.slice(0, 3000)} ${alert ? 'Tell the client in one or two short lines which items are updated on Flipkart and which are not yet; the SOLLUNA team already has the alert. No technical reasons.' : 'Tell the client in one or two short lines that the Flipkart stock of these items is updated. Do not list every SKU, do not mention a file.'}`;
    for (const l of this.pipelines.clientTurnListeners) await l(orgId, info).catch(() => undefined);
  }
}

@Controller('stock/flipkart-bulk')
@CustomerOnly()
export class FlipkartStockFileController {
  constructor(private readonly s: FlipkartStockFileService) {}
  @Post() @HttpCode(200) bulk(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.s.fromDashboard(u, b); }
}
