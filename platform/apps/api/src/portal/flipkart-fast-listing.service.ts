import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Page, Request, Route } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import type { AuthUser } from '../auth/auth.types';
import { PortalBotService } from './portal-bot.service';
import { FlipkartListingService } from './flipkart-listing.service';
import { FK_TABS, fillRow, openTab, readRows } from './fk-listing-form';

/**
 * Fast Flipkart copies (owner, 22 Dec 2026). Seller Hub saves a whole listing draft in one request, so a copy is: open a new
 * draft, let the page make its own first save, and put the source listing's accepted details into that save with this copy's own
 * SKU, model name and description. Photos are Flipkart's own links from the source. The source can be any listing of the seller
 * that Flipkart already accepted, also one made by hand.
 */
type Attr = { value: string; qualifier: string | null };
export interface FkDraft {
  requestId: string; skuId: string; vertical: string; state: string;
  catalogRequestEntity: { fsn?: string | null; catalogAttributes: Record<string, Attr[]>; images: Record<string, string> };
  listingRequestEntity: { listingAttributes: Record<string, Attr[]>; packages?: Record<string, Attr>[] };
  errorDetails?: unknown;
}
const IN_PROGRESS = 'https://seller.flipkart.com/index.html#dashboard/listingsInProgress';

@Injectable()
export class FlipkartFastListingService {
  private readonly log = new Logger('FlipkartFastListing');
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly bot: PortalBotService, private readonly listing: FlipkartListingService) {}

  /** Every listing request of this seller (newest first): SKU, state and all details. Read only. */
  async drafts(page: Page): Promise<FkDraft[]> {
    const all = new Map<string, FkDraft>();
    let answered = false;
    const route = async (r: Route) => {
      try { const j = JSON.parse(r.request().postData() ?? ''); j.batchSize = 100; return r.continue({ postData: JSON.stringify(j) }); } catch { return r.continue(); }
    };
    await page.route('**/napi/listing/inProgressSingle**', route);
    try {
      await page.goto('about:blank').catch(() => undefined);
      const wait = page.waitForResponse((r) => r.url().includes('/napi/listing/inProgressSingle') && r.request().method() === 'POST', { timeout: 60_000 });
      await page.goto(IN_PROGRESS, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      const j = await (await wait).json() as { content?: { groups?: FkDraft[] }[] };
      answered = true;
      for (const g of (j.content ?? []).flatMap((c) => c.groups ?? [])) all.set(g.requestId, g);
    } finally { await page.unroute('**/napi/listing/inProgressSingle**', route).catch(() => undefined); }
    if (!answered) throw new Error('Flipkart did not load Listings in Progress');
    return [...all.values()];
  }

  /** The source's details as this copy's: only SKU, model name and description differ. */
  static copyOf(src: FkDraft, sku: string, modelName: string, description?: string) {
    const cat = structuredClone(src.catalogRequestEntity.catalogAttributes);
    cat.model_name = [{ value: modelName, qualifier: null }];
    if (description) cat.description = [{ value: description, qualifier: null }];
    const list = structuredClone(src.listingRequestEntity.listingAttributes);
    list.sku_id = [{ value: sku, qualifier: null }];
    const packages = structuredClone(src.listingRequestEntity.packages ?? []).map((p, i) => ({ ...p, id: { value: String(Date.now() + i), qualifier: null }, sku_id: { value: sku, qualifier: null } }));
    return { cat, list, packages, images: { ...src.catalogRequestEntity.images } };
  }

  /** Staff: one copy, never sent to QC. Records Flipkart's own requests so the steps can be checked. */
  async tryCopy(user: AuthUser, b: { organizationId?: string; sourceSku?: string; sku?: string; modelName?: string; description?: string; vertical?: string; draftUrl?: string }) {
    if (!b.organizationId || !b.sourceSku || !b.sku || !b.modelName) throw new BadRequestException('organizationId, sourceSku, sku and modelName are required');
    const run = await this.db.portalRun.create({ data: { organizationId: b.organizationId, kind: 'FLIPKART_FAST_LISTING', status: 'RUNNING', input: { ...b, tryOnly: true } as Prisma.InputJsonValue } });
    await this.audit.log({ actor: user, action: 'portal_bot.fast_listing_try', entity: 'PortalRun', entityId: run.id, organizationId: b.organizationId, after: { source: b.sourceSku, sku: b.sku } });
    void this.runTry(run.id, b as Required<typeof b>).catch((e) => this.log.error(e));
    return { id: run.id };
  }

  private async runTry(id: string, b: { organizationId: string; sourceSku: string; sku: string; modelName: string; description?: string; vertical?: string; draftUrl?: string }) {
    const shots: { step: string; png: string }[] = [];
    const net: string[] = [];
    const t0 = Date.now(); const times: Record<string, number> = {};
    const lap = (k: string) => { times[k] = Math.round((Date.now() - t0) / 1000); };
    const opened = await this.bot.openPage('ops-flipkart', b.organizationId, { keepAssets: true });
    const page = opened.holder.page;
    const snap = async (step: string) => { const png = await page.screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
    const isNapi = (u: string) => /\/napi\/(createProductV2|listing|catalog|brand)/.test(u);
    page.on('request', (q: Request) => { if (q.method() !== 'GET' && isNapi(q.url())) net.push(`> ${q.method()} ${q.url()} [${Object.keys(q.headers()).join(',')}] ${(q.postData() ?? '').slice(0, 30_000)}`); });
    page.on('response', (r) => { if (isNapi(r.url()) && !/inProgressSingle/.test(r.url())) void r.text().then((t) => net.push(`< ${r.status()} ${r.url()} ${t.slice(0, 12_000)}`), () => undefined); });
    let error: string | null = null; let draftUrl = b.draftUrl; let filled: { field: string; value: string }[] = [];
    try {
      await this.bot.flipkartLogin(page, b.organizationId); lap('login');
      const list = await this.drafts(page); lap('source read');
      const src = list.find((d) => d.skuId === b.sourceSku);
      if (!src) throw new Error(`"${b.sourceSku}" is not among this seller's ${list.length} listing requests: ${list.map((d) => d.skuId).slice(0, 20).join(', ')}`);
      if (list.some((d) => d.skuId === b.sku) && !draftUrl) throw new Error(`SKU ${b.sku} already exists on Flipkart`);
      filled.push({ field: 'Existing listings', value: list.map((d) => `${d.skuId} [${d.state}] ${d.catalogRequestEntity?.catalogAttributes?.model_name?.[0]?.value ?? ''}`).join('\n') });
      const brand = src.catalogRequestEntity.catalogAttributes.brand?.[0]?.value ?? '';
      if (!draftUrl) {
        const v = await this.listing.chooseVertical(page, { vertical: b.vertical ?? src.vertical.replace(/_/g, ' '), title: b.modelName, description: '', orgId: b.organizationId, brand }, id);
        filled.push({ field: 'Vertical', value: `${v.path} (source: ${src.vertical})` });
        const c = await this.listing.checkBrand(page, brand);
        if (c.status !== 'OK') throw new Error(`Brand ${brand}: ${c.message}`);
        await page.getByRole('button', { name: /create new listing/i }).first().click({ timeout: 15_000 });
      } else await page.goto(draftUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await page.locator('button[id$="tab_selling_info"]').first().waitFor({ timeout: 45_000 });
      await page.waitForTimeout(3000); await this.bot.dismissPopups(page);
      draftUrl = page.url(); lap('draft open');
      let skuRow: Awaited<ReturnType<typeof readRows>>[number] | undefined;
      for (let i = 0; i < 15 && !skuRow; i++) { // the fields load after the tabs
        await openTab(page, 'tab_selling_info').catch(() => undefined);
        skuRow = (await readRows(page, 'tab_selling_info').catch(() => [])).find((r) => /^seller sku/i.test(r.label));
        if (!skuRow) await page.waitForTimeout(2000);
      }
      if (!skuRow) throw new Error('No Seller SKU field on the draft');
      const c = FlipkartFastListingService.copyOf(src, b.sku, b.modelName, b.description);
      let swapped = 0;
      await page.route('**/napi/createProductV2/updatePartial**', async (r) => {
        const j = JSON.parse(r.request().postData() ?? '{}'); const m = j.model;
        if (!m?.catalogRequestEntity) return r.continue();
        net.push(`ORIGINAL SAVE ${JSON.stringify(j).slice(0, 12_000)}`);
        if (m.vertical !== src.vertical) return r.abort();
        m.skuId = b.sku;
        m.catalogRequestEntity.catalogAttributes = c.cat; m.catalogRequestEntity.images = c.images;
        m.listingRequestEntity = { ...(m.listingRequestEntity ?? {}), skuId: b.sku, listingAttributes: c.list, packages: c.packages };
        swapped++;
        return r.continue({ postData: JSON.stringify(j) });
      });
      const saved = page.waitForResponse((r) => r.url().includes('createProductV2/updatePartial'), { timeout: 45_000 }).catch(() => null);
      await fillRow(page, skuRow, b.sku);
      await openTab(page, 'tab_product_images').catch(() => undefined); // Flipkart saves when the tab changes
      const ans = await saved; lap('saved');
      if (!ans || !swapped) throw new Error('The page did not save the draft');
      await page.waitForTimeout(2500);
      await page.unroute('**/napi/createProductV2/updatePartial**').catch(() => undefined);
      await page.goto('about:blank'); await page.goto(draftUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await page.locator('button[id$="tab_selling_info"]').first().waitFor({ timeout: 45_000 });
      for (let i = 0; i < 15; i++) { await page.waitForTimeout(2000); if ((await readRows(page, 'tab_selling_info').catch(() => [])).length) break; await openTab(page, 'tab_selling_info').catch(() => undefined); }
      await this.bot.dismissPopups(page); lap('reopened');
      for (const tab of FK_TABS) { await openTab(page, tab); for (const r of await readRows(page, tab)) filled.push({ field: `${r.label}${r.required ? '*' : ''}`, value: r.value ?? '' }); await snap(tab); }
      await openTab(page, 'tab_product_images').catch(() => undefined); await page.waitForTimeout(2500); await snap('Images'); lap('read back');
      filled.push({ field: 'Send to QC', value: await page.getByRole('button', { name: /send to qc/i }).first().isDisabled().then((x) => (x ? 'grey' : 'ready'), () => 'not found') });
    } catch (e) { error = (e as Error).message.split('\n')[0].slice(0, 800); await snap('Where it stopped'); }
    finally {
      await opened.close();
      filled = [...filled, { field: 'Seconds', value: JSON.stringify(times) }];
      await this.db.portalRun.update({ where: { id }, data: { status: error ? 'FAILED' : 'PREVIEW', error, filled: filled as unknown as Prisma.InputJsonValue, shots: shots as unknown as Prisma.InputJsonValue, input: { ...b, tryOnly: true, draftUrl, net } as unknown as Prisma.InputJsonValue } });
    }
  }
}
