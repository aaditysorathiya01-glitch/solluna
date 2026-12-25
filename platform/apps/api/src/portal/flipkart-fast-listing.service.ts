import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { PortalRun, Prisma } from '@prisma/client';
import type { Page, Request, Route } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import type { AuthUser } from '../auth/auth.types';
import { CatalogService } from '../catalog/catalog.service';
import { PipelineService } from '../chat/pipeline.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { PortalBotService } from './portal-bot.service';
import { FlipkartListingService } from './flipkart-listing.service';
import { brandTerms, variantDescription, variantModelName } from './fk-listing-plan';
import { openTab } from './fk-listing-form';

/**
 * Fast Flipkart copies (owner, 22 Dec 2026: "1 listing in about a minute"). Seller Hub creates a draft with one request and saves
 * a whole listing with one more, so a copy is not typed box by box: the details Flipkart already accepted on a source listing are
 * saved into a new draft with this copy's own SKU, model name and description, read back, and sent to QC on the page.
 * The source is any listing this seller added on Flipkart (also by hand). Photos are Flipkart's own links from the source.
 * FAST_LISTING_DAILY_MAX limits copies per client per day.
 */
type Attr = { value: string; qualifier: string | null };
type Attrs = Record<string, Attr[]>;
export interface FkDraft {
  requestId: string; sellerId: string; skuId: string | null; vertical: string; state: string; version?: number; context?: string;
  catalogRequestEntity: { fsn?: string | null; catalogAttributes: Attrs; images: Record<string, string> } & Record<string, unknown>;
  listingRequestEntity: { listingAttributes: Attrs; packages?: Record<string, Attr>[] } & Record<string, unknown>;
  errorDetails?: unknown;
}
interface FastInput {
  mp: 'FLIPKART'; fast: true; batch: string; sku: string; title: string; values: { vertical: string; brand: string }; sourceRequestId: string; sourceSku: string;
  modelName?: string; descVariant?: string; fkRequestId?: string; draftUrl?: string; sentAt?: string; dry?: boolean; seconds?: number; net?: string[]; by: string;
}
const IN_PROGRESS = 'https://seller.flipkart.com/index.html#dashboard/listingsInProgress';
const DONE_STATE = 'LISTING_CREATION_COMPLETED';
const val = (a: Attrs | undefined, k: string) => a?.[k]?.[0]?.value ?? '';
const wordsOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const tidy = (s: string) => s.toUpperCase().replace(/\s+/g, '');
/** "KOTONS XXL 40X1 -2" and "KOTONS XXL 40X1 - 5" → base "KOTONS XXL 40X1", number 2 / 5. */
export const skuParts = (sku: string) => { const m = /^(.*?)\s*-\s*(\d+)$/.exec(sku.trim()); return m ? { base: m[1].replace(/\s+/g, ' ').trim().toUpperCase(), n: Number(m[2]) } : { base: sku.replace(/\s+/g, ' ').trim().toUpperCase(), n: 0 }; };
/** The source listing the owner means: the exact SKU, else the newest accepted one of that name; several different products → none. */
export function pickSource(list: FkDraft[], asked: string): FkDraft | null {
  const ok = list.filter((d) => d.state === DONE_STATE && d.skuId);
  const exact = ok.find((d) => tidy(d.skuId!) === tidy(asked));
  if (exact) return exact;
  const near = ok.filter((d) => tidy(skuParts(d.skuId!).base) === tidy(skuParts(asked).base));
  const loose = near.length ? near : ok.filter((d) => tidy(d.skuId!).startsWith(tidy(asked)));
  return new Set(loose.map((d) => skuParts(d.skuId!).base)).size === 1 ? loose[0] : null;
}
/** Every error text Flipkart put on a draft (attributes, images, whole listing). */
export function draftErrors(e: unknown, path = ''): string[] {
  if (e === null || e === undefined || typeof e === 'boolean') return [];
  if (typeof e !== 'object') return [`${path}: ${String(e)}`.slice(0, 200)];
  return Object.entries(e as object).flatMap(([k, v]) => draftErrors(v, /Errors$|^\d+$/.test(k) ? path : path ? `${path} ${k}` : k));
}
/** The source's details as this copy's: only the SKU, model name and description differ. */
export function copyOf(src: FkDraft, sku: string, modelName: string, description?: string) {
  const cat = structuredClone(src.catalogRequestEntity.catalogAttributes);
  cat.model_name = [{ value: modelName, qualifier: null }];
  if (description) cat.description = [{ value: description, qualifier: null }];
  const list = structuredClone(src.listingRequestEntity.listingAttributes);
  list.sku_id = [{ value: sku, qualifier: null }];
  const packages = structuredClone(src.listingRequestEntity.packages ?? []).map((p, i) => ({ ...p, id: { value: String(Date.now() + i), qualifier: null }, sku_id: { value: sku, qualifier: null } }));
  return { cat, list, packages, images: { ...src.catalogRequestEntity.images } };
}

@Injectable()
export class FlipkartFastListingService implements OnModuleInit {
  private readonly log = new Logger('FlipkartFastListing');
  private readonly busy = new Set<string>();
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly bot: PortalBotService, private readonly listing: FlipkartListingService,
    private readonly catalog: CatalogService, private readonly pipelines: PipelineService, private readonly agent: ManagerAgentService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('copy_flipkart_listing', async (orgId, input) => {
      const i = input as { source_sku?: string; count?: number };
      const owner = await this.db.ownerMessage.findFirst({ where: { organizationId: orgId, sender: 'OWNER', authorId: { not: null } }, orderBy: { createdAt: 'desc' }, select: { authorId: true } });
      if (!owner?.authorId) return 'Cannot tell which SOLLUNA staff member is asking.';
      const r = await this.start(owner.authorId, orgId, String(i.source_sku ?? ''), Number(i.count) || 1).catch((e: Error) => e.message);
      return typeof r === 'string' ? `Not started: ${r}` : `Started: ${r.count} cop${r.count === 1 ? 'y' : 'ies'} of "${i.source_sku}" on Flipkart, each with the next SKU number, its own model name and description, sent to QC one after another. The result with the SKUs is posted in this chat when done. Do not say they are sent or live yet.`;
    });
    this.listing.fastQc = (runs) => this.qc(runs);
    // A restart (deploy) in the middle: go on with the copies that were not finished.
    setTimeout(() => { void this.resume().catch((e) => this.log.warn(`resume: ${(e as Error).message}`)); }, 25_000).unref();
  }

  /** dry: the drafts are made and checked but not sent to QC (a later real batch uses the same drafts). */
  async startAsStaff(user: AuthUser, b: { organizationId?: string; sourceSku?: string; count?: number; dry?: boolean }) {
    if (!b.organizationId) throw new BadRequestException('organizationId is required');
    return this.start(user.id, b.organizationId, String(b.sourceSku ?? ''), Number(b.count) || 1, b.dry === true);
  }

  private async start(staffId: string, orgId: string, sourceSku: string, count: number, dry = false) {
    if (!this.bot.configured) throw new BadRequestException('The portal bot is not set up on this server');
    if (!sourceSku.trim()) throw new BadRequestException('Give the SKU of the Flipkart listing to copy');
    if (this.busy.has(orgId)) throw new BadRequestException('Copies are already being made for this client; wait for the result');
    const n = Math.max(1, Math.min(50, Math.floor(count)));
    const max = Number(process.env.FAST_LISTING_DAILY_MAX ?? 50);
    const today = await this.db.portalRun.count({ where: { organizationId: orgId, kind: 'FLIPKART_NEW_LISTING', input: { path: ['fast'], equals: true }, status: { in: ['SUBMITTED', 'LIVE'] }, createdAt: { gte: new Date(Date.now() - 86_400_000) } } });
    if (today + n > max) throw new BadRequestException(`Daily limit: ${max} copies in 24 hours, ${today} already sent`);
    const staff = await this.db.user.findUnique({ where: { id: staffId } });
    if (!staff || staff.type === 'CUSTOMER') throw new BadRequestException('Only SOLLUNA staff can start copies');
    const batch = await this.db.portalRun.create({ data: { organizationId: orgId, kind: 'FLIPKART_FAST_BATCH', status: 'RUNNING', input: { sourceSku: sourceSku.trim(), count: n, by: staffId, dry } } });
    await this.audit.log({ actor: { id: staff.id, type: staff.type, staffRole: staff.staffRole, organizationId: orgId, email: staff.email, name: staff.name }, action: 'portal_bot.fast_copies_requested', entity: 'PortalRun', entityId: batch.id, organizationId: orgId, after: { sourceSku, count: n } });
    void this.work(orgId).catch((e) => this.log.error(e));
    return { id: batch.id, count: n };
  }

  private async resume() {
    if (!this.bot.configured) return;
    for (const b of await this.db.portalRun.findMany({ where: { kind: 'FLIPKART_FAST_BATCH', status: 'RUNNING' }, distinct: ['organizationId'], select: { organizationId: true } })) void this.work(b.organizationId).catch((e) => this.log.error(e));
  }

  // ───────── One client's batches ─────────

  private async work(orgId: string) {
    if (this.busy.has(orgId)) return;
    this.busy.add(orgId);
    try {
      for (;;) {
        const batch = await this.db.portalRun.findFirst({ where: { organizationId: orgId, kind: 'FLIPKART_FAST_BATCH', status: 'RUNNING' }, orderBy: { createdAt: 'asc' } });
        if (!batch) return;
        let error: string | null = null;
        for (let session = 0; session < 12; session++) { // a cloud browser lives 15 minutes: a new one every 10
          const r = await this.session(batch).catch((e: Error) => ({ more: false, error: e.message.split('\n')[0].slice(0, 500) }));
          error = r.error;
          if (!r.more) break;
        }
        await this.finish(batch, error);
      }
    } finally { this.busy.delete(orgId); }
  }

  private runsOf(batchId: string) { return this.db.portalRun.findMany({ where: { kind: 'FLIPKART_NEW_LISTING', input: { path: ['batch'], equals: batchId } }, orderBy: { createdAt: 'asc' } }); }

  private async session(batch: PortalRun): Promise<{ more: boolean; error: string | null }> {
    const orgId = batch.organizationId;
    const b = batch.input as { sourceSku: string; count: number; by: string; dry?: boolean };
    const opened = await this.bot.openPage('ops-flipkart', orgId, 'FAST_COPY', { keepAssets: true });
    const page = opened.holder.page;
    const started = Date.now();
    try {
      await this.bot.flipkartLogin(page, orgId);
      const { list, csrf } = await this.drafts(page);
      const src = pickSource(list, b.sourceSku);
      if (!src) throw new Error(`"${b.sourceSku}" is not clear among this seller's Flipkart listings. SKUs: ${list.filter((d) => d.state === DONE_STATE).map((d) => d.skuId).slice(0, 40).join(', ') || 'none'}`);
      let runs = await this.runsOf(batch.id);
      if (!runs.length) { runs = await this.createRuns(batch, src, list, b); }
      const names = [...new Set([...list.map((d) => val(d.catalogRequestEntity?.catalogAttributes, 'model_name')), ...(await this.usedNames(orgId))].filter(Boolean))];
      const brand = val(src.catalogRequestEntity.catalogAttributes, 'brand');
      const brands = [brand, ...(await brandTerms({ title: `${brand} ${val(src.catalogRequestEntity.catalogAttributes, 'model_name')}`, brand, description: val(src.catalogRequestEntity.catalogAttributes, 'description') }).catch(() => [] as string[]))].filter(Boolean);
      let failures = 0; let bumps = 0;
      for (const r of runs) {
        const now = await this.db.portalRun.findUniqueOrThrow({ where: { id: r.id } });
        if (!['RUNNING', 'SUBMITTING'].includes(now.status)) continue;
        if (Date.now() - started > 10 * 60_000) return { more: true, error: null };
        const ok = await this.one(page, csrf, now, src, names, brands, list);
        if (!ok && await this.skuTaken(r.id) && ++bumps <= 5) {
          list.push({ ...src, requestId: '', state: 'USED', skuId: (r.input as unknown as FastInput).sku });
          runs.push(...await this.createRuns(batch, src, [...list, ...runs.map((x) => ({ ...src, requestId: '', state: 'USED', skuId: (x.input as unknown as FastInput).sku }))], { ...b, count: 1 }));
          continue;
        }
        failures = ok ? 0 : failures + 1;
        if (failures >= 2) return { more: false, error: 'Two copies in a row failed, so the rest was stopped' };
        await page.waitForTimeout(5000); // a person's pace between listings
      }
      return { more: false, error: null };
    } finally { await opened.close(); }
  }

  /** Plan quota, product and request rows for each copy, before anything is done on Flipkart. */
  private async createRuns(batch: PortalRun, src: FkDraft, list: FkDraft[], b: { count: number; by: string; dry?: boolean }) {
    const orgId = batch.organizationId;
    const staff = await this.db.user.findUniqueOrThrow({ where: { id: b.by } });
    const actor: AuthUser = { id: staff.id, type: staff.type, staffRole: staff.staffRole, organizationId: orgId, email: staff.email, name: staff.name };
    const cat = src.catalogRequestEntity.catalogAttributes; const li = src.listingRequestEntity.listingAttributes;
    const brand = val(cat, 'brand'); const title = `${brand} ${val(cat, 'model_name')}`.trim();
    const { base } = skuParts(src.skuId!);
    let n = await this.lastNumber(orgId, base, list);
    const out: PortalRun[] = [];
    for (let i = 0; i < b.count; i++) {
      const sku = `${base} - ${++n}`;
      const gst = Number(/^GST_(\d+)$/.exec(val(li, 'tax_code'))?.[1] ?? NaN);
      const product = { name: title.slice(0, 300), brand, category: src.vertical.replace(/_/g, ' '), sku, hsn: val(li, 'hsn') || undefined, gstRate: [0, 3, 5, 12, 18, 28].includes(gst) ? gst : undefined, mrp: Number(val(li, 'mrp')) || undefined, sellingPrice: Number(val(li, 'flipkart_selling_price')) || undefined, specs: val(cat, 'description').slice(0, 5000) || undefined };
      const old = await this.db.product.findFirst({ where: { organizationId: orgId, sku } });
      const productId = old ? old.id : (await this.catalog.createProduct(actor, product)).id;
      const res = (await this.catalog.submitListing(actor, { productId, marketplaces: ['FLIPKART'], notes: `Copy of Flipkart listing ${src.skuId}` })).results[0];
      const requestId = res.created ? res.requestId : (await this.db.listingRequest.findFirst({ where: { productId, marketplace: 'FLIPKART', status: { notIn: ['REJECTED', 'CANCELLED'] } }, select: { serviceRequestId: true } }))?.serviceRequestId;
      if (!requestId || (!res.created && !('listingId' in res && res.listingId))) {
        if (!out.length) throw new Error(`Not possible in this client's plan: ${'reason' in res ? res.reason : 'no request'}`);
        break;
      }
      const rowTitle = `Flipkart new listing: ${title.slice(0, 80)} (SKU ${sku})`;
      const req = await this.db.serviceRequest.findUnique({ where: { id: requestId }, select: { details: true } });
      await this.db.serviceRequest.update({ where: { id: requestId }, data: { title: rowTitle, details: { ...((req?.details as object) ?? {}), copyOf: src.skuId, sku } as Prisma.InputJsonValue } });
      if (!(await this.db.catalogForm.findFirst({ where: { organizationId: orgId, requestId } }))) await this.db.catalogForm.create({ data: { organizationId: orgId, marketplace: 'FLIPKART', kind: 'NEW_LISTING', title: rowTitle, requestId, createdById: b.by, data: { sellerSku: sku, brand, vertical: src.vertical.replace(/_/g, ' '), productTitle: title, productDescription: val(cat, 'description'), mrp: Number(val(li, 'mrp')), sellingPrice: Number(val(li, 'flipkart_selling_price')), copyOf: src.skuId } as Prisma.InputJsonValue } });
      const input: FastInput = { mp: 'FLIPKART', fast: true, batch: batch.id, sku, title, values: { vertical: src.vertical, brand }, sourceRequestId: src.requestId, sourceSku: src.skuId!, by: b.by, ...(b.dry ? { dry: true } : {}) };
      out.push(await this.db.portalRun.create({ data: { organizationId: orgId, requestId, kind: 'FLIPKART_NEW_LISTING', status: 'RUNNING', input: input as unknown as Prisma.InputJsonValue } }));
    }
    return out;
  }

  /** The highest number really used for this SKU base: on Flipkart, in sales data and in listings the bot sent. */
  private async lastNumber(orgId: string, base: string, list: FkDraft[]) {
    const w = { where: { organizationId: orgId }, select: { sku: true } } as const;
    const [lines, items, sent] = await Promise.all([
      this.db.skuMonthLine.findMany({ ...w, distinct: ['sku'] }), this.db.skuItem.findMany(w),
      this.db.portalRun.findMany({ where: { organizationId: orgId, kind: { in: ['FLIPKART_NEW_LISTING', 'FLIPKART_MAPPING'] }, status: { in: ['SUBMITTED', 'SUBMITTING', 'LIVE'] } }, select: { input: true }, take: 1000, orderBy: { createdAt: 'desc' } }),
    ]);
    const all = [...list.filter((d) => d.state !== 'DRAFT').map((d) => d.skuId), ...lines.map((x) => x.sku), ...items.map((x) => x.sku), ...sent.map((x) => (x.input as { sku?: string } | null)?.sku)].filter((x): x is string => Boolean(x));
    return Math.max(0, ...all.map(skuParts).filter((p) => tidy(p.base) === tidy(base)).map((p) => p.n));
  }

  private async skuTaken(runId: string) { return /already used/i.test((await this.db.portalRun.findUnique({ where: { id: runId }, select: { error: true } }))?.error ?? ''); }

  private async usedNames(orgId: string) {
    const rows = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: 'FLIPKART_NEW_LISTING' }, select: { input: true }, orderBy: { createdAt: 'desc' }, take: 300 });
    return rows.map((x) => (x.input as { modelName?: string } | null)?.modelName ?? '').filter(Boolean);
  }

  private async one(page: Page, csrf: string, run: PortalRun, src: FkDraft, names: string[], brands: string[], list: FkDraft[]): Promise<boolean> {
    const orgId = run.organizationId; const input = run.input as unknown as FastInput;
    const shots: { step: string; png: string }[] = [];
    const filled: { field: string; value: string }[] = [];
    const t0 = Date.now(); const times: Record<string, number> = {}; const lap = (k: string) => { times[k] = Math.round((Date.now() - t0) / 100) / 10; };
    const save = () => this.db.portalRun.update({ where: { id: run.id }, data: { input: input as unknown as Prisma.InputJsonValue } });
    const stopped = async () => (await this.db.portalRun.findUnique({ where: { id: run.id }, select: { status: true } }))?.status === 'REJECTED';
    try {
      const cat = src.catalogRequestEntity.catalogAttributes;
      // Sent just before a restart: only look at what Flipkart has, never send twice.
      if (input.sentAt && input.fkRequestId) {
        const d = await this.draft(page, csrf, input.fkRequestId);
        if (d.state !== 'DRAFT') { await this.sent(run, input, d.state, shots, filled); return true; }
      }
      const baseName = val(cat, 'model_name'); const baseDesc = val(cat, 'description');
      const feats = [baseDesc, ...['key_features', 'other_features'].map((k) => (cat[k] ?? []).map((x) => x.value).join(', '))].filter(Boolean).join('\n');
      const count = val(cat, 'number_of_contents_in_sales_package');
      // A name of its own or no listing: up to three tries, never the source's name, a used one or a cut one.
      const newName = async () => {
        const seen = new Set(names.map(wordsOf)); const tried: string[] = [];
        for (let i = 0; i < 3; i++) {
          const v = await variantModelName(baseName, [...tried, ...names], input.title, `${count ? `Pieces in this pack: ${count}\n` : ''}${feats}`, brands);
          await this.listing.logCost(orgId, run.id, v.usage, 'model name');
          const name = v.name.replace(/\s+/g, ' ').trim();
          if (name.length >= 20 && name.length <= 100 && !seen.has(wordsOf(name))) return name;
          tried.push(name);
        }
        throw new Error(`No new model name found (tried: ${tried.join(' | ')})`);
      };
      const [nm, ds] = await Promise.all([
        input.modelName ? null : newName(),
        input.descVariant || !baseDesc ? null : variantDescription(baseDesc, list.map((d) => val(d.catalogRequestEntity?.catalogAttributes, 'description')).filter((x) => x && x !== baseDesc).slice(0, 4)),
      ]);
      if (nm) input.modelName = nm;
      if (ds?.text) { input.descVariant = ds.text; await this.listing.logCost(orgId, run.id, ds.usage, 'description'); }
      names.push(input.modelName!);
      await save(); lap('texts');
      if (await stopped()) return true;

      // 1. The draft: ours from before a restart, an unsent one with this SKU, or a new one.
      input.fkRequestId ??= list.find((d) => d.state === 'DRAFT' && d.vertical === src.vertical && d.skuId === input.sku)?.requestId;
      if (!input.fkRequestId) {
        const made = await this.napi<{ requestId?: string }>(page, csrf, 'POST', '/napi/createProductV2/create', { vertical: src.vertical, listingRequestEntity: { listingAttributes: {} }, catalogRequestEntity: { catalogAttributes: { brand: cat.brand }, images: {} }, context: 'PRODUCT_LISTING_CREATION', errorDetails: { catalogErrors: { showErrors: false }, showErrors: false } });
        if (!made.requestId) throw new Error('Flipkart did not create a new draft');
        input.fkRequestId = made.requestId;
      }
      input.draftUrl = `https://seller.flipkart.com/index.html#dashboard/addListings/single?brand=${encodeURIComponent(val(cat, 'brand').toLowerCase())}&vertical=${encodeURIComponent(src.vertical)}&requestId=${input.fkRequestId}&context=CPUI`;
      await save(); lap('draft');

      // 2. Everything in one save, then read back what Flipkart really kept.
      let d = await this.draft(page, csrf, input.fkRequestId);
      if (d.vertical !== src.vertical || d.state !== 'DRAFT') throw new Error(`The Flipkart draft is not usable (${d.vertical}, ${d.state})`);
      const c = copyOf(src, input.sku, input.modelName!, input.descVariant);
      const model = { ...d, skuId: input.sku, catalogRequestEntity: { ...d.catalogRequestEntity, catalogAttributes: c.cat, images: c.images }, listingRequestEntity: { ...d.listingRequestEntity, skuId: input.sku, listingAttributes: c.list, packages: c.packages } };
      const kept = await this.napi<{ requestId?: string; errorDetails?: unknown }>(page, csrf, 'POST', '/napi/createProductV2/updatePartial', { model, requestId: input.fkRequestId, requestVersion: d.version });
      const errs = draftErrors(kept.errorDetails);
      if (errs.length) throw new Error(`Flipkart did not accept: ${errs.slice(0, 4).join('; ')}`);
      d = await this.draft(page, csrf, input.fkRequestId);
      const lost = [...Object.keys(c.cat).filter((k) => c.cat[k]?.length && val(d.catalogRequestEntity.catalogAttributes, k) === '' && val(c.cat, k) !== ''), ...Object.keys(c.list).filter((k) => val(c.list, k) !== '' && val(d.listingRequestEntity.listingAttributes, k) === '')];
      if (lost.length) throw new Error(`Flipkart did not keep: ${lost.join(', ')}`);
      if (val(d.listingRequestEntity.listingAttributes, 'sku_id') !== input.sku || val(d.catalogRequestEntity.catalogAttributes, 'model_name') !== input.modelName) throw new Error('The saved draft shows another SKU or model name');
      if (Object.keys(d.catalogRequestEntity.images ?? {}).length !== Object.keys(c.images).length) throw new Error('Flipkart did not keep all photos');
      filled.push({ field: 'Copied from', value: src.skuId! }, { field: 'Seller SKU ID', value: input.sku }, { field: 'Model Name', value: input.modelName! }, { field: 'Description', value: (input.descVariant ?? baseDesc).slice(0, 1500) }, { field: 'Details kept by Flipkart', value: `${Object.keys(c.cat).length + Object.keys(c.list).length} fields, ${Object.keys(c.images).length} photos` });
      lap('saved');
      if (await stopped()) return true;
      if (input.dry) {
        filled.push({ field: 'Seconds', value: JSON.stringify(times) });
        await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'PREVIEW', error: 'Test: saved as a draft, not sent to QC', input: input as unknown as Prisma.InputJsonValue, filled: filled as unknown as Prisma.InputJsonValue } });
        return true;
      }

      // 3. Send to QC on the page itself, and believe only Flipkart's own state afterwards.
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'SUBMITTING' } });
      const state = await this.sendToQc(page, csrf, input, shots, save);
      lap('sent'); input.seconds = Math.round((Date.now() - t0) / 1000);
      filled.push({ field: 'Seconds', value: JSON.stringify(times) });
      await this.sent(run, input, state, shots, filled);
      return true;
    } catch (e) {
      const png = await page.screenshot({ type: 'png' }).catch(() => null);
      if (png) shots.push({ step: 'Where it stopped', png: png.toString('base64') });
      filled.push({ field: 'Seconds', value: JSON.stringify(times) });
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: `${(e as Error).message.split('\n')[0].slice(0, 400)}${input.sentAt && !/did not take it/.test((e as Error).message) ? ' (Send to QC was pressed; check Listings in Progress before trying again)' : ''}`, input: input as unknown as Prisma.InputJsonValue, filled: filled as unknown as Prisma.InputJsonValue, shots: shots as unknown as Prisma.InputJsonValue } });
      return false;
    }
  }

  private async sendToQc(page: Page, csrf: string, input: FastInput, shots: { step: string; png: string }[], save: () => Promise<unknown>): Promise<string> {
    await page.goto('about:blank').catch(() => undefined);
    await page.goto(input.draftUrl!, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const btn = page.getByRole('button', { name: /send to qc/i }).first();
    await page.getByText(/Image addition\s*\([1-9]/i).first().waitFor({ timeout: 60_000 }); // the draft's details are on the page
    await this.bot.dismissPopups(page);
    for (let i = 0; i < 10 && await btn.isDisabled().catch(() => true); i++) { if (i === 3) await openTab(page, 'tab_product_images').catch(() => undefined); await page.waitForTimeout(1000); }
    if (await btn.isDisabled().catch(() => true)) throw new Error('Flipkart keeps Send to QC disabled on the saved draft');
    const net: string[] = [];
    const on = (q: Request) => { if (q.method() !== 'GET' && /\/napi\/(createProductV2|listing)\//.test(q.url())) net.push(`${q.method()} ${q.url()} ${(q.postData() ?? '').slice(0, 1500)}`); };
    page.on('request', on);
    input.sentAt = new Date().toISOString(); await save(); // recorded before the click
    await btn.click({ timeout: 15_000 });
    let state = 'DRAFT';
    for (let i = 0; i < 12 && state === 'DRAFT'; i++) {
      await page.waitForTimeout(2000);
      const yes = page.getByRole('button', { name: /^(confirm|yes|submit|send|proceed)$/i }).first();
      if (await yes.isVisible().catch(() => false)) await yes.click().catch(() => undefined);
      state = (await this.draft(page, csrf, input.fkRequestId!).catch(() => ({ state: 'DRAFT' }))).state;
    }
    page.off('request', on); input.net = net;
    const png = await page.screenshot({ type: 'png' }).catch(() => null);
    if (png) shots.push({ step: 'After Send to QC', png: png.toString('base64') });
    if (state === 'DRAFT') {
      const errs = draftErrors((await this.draft(page, csrf, input.fkRequestId!)).errorDetails);
      const text = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
      const said = /(The product you're trying to list matches[^.]*\.[^.]*\.[^.]*\.|You have already used this SKU[^.]*\.)/i.exec(text)?.[1];
      throw new Error(`Flipkart did not take it for QC: ${said ?? (errs.slice(0, 4).join('; ') || 'no reason shown, see the screenshot')}`);
    }
    return state;
  }

  private async sent(run: PortalRun, input: FastInput, state: string, shots: { step: string; png: string }[], filled: { field: string; value: string }[]) {
    const ref = `SKU ${input.sku} / Flipkart request ${input.fkRequestId}`;
    await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'SUBMITTED', error: null, listingRef: ref, input: { ...input, fkState: state } as unknown as Prisma.InputJsonValue, filled: filled as unknown as Prisma.InputJsonValue, shots: shots as unknown as Prisma.InputJsonValue } });
    await this.db.task.updateMany({ where: { organizationId: run.organizationId, requestId: run.requestId, status: { in: ['NEW', 'QUEUED', 'IN_PROGRESS', 'AWAITING_INFORMATION'] } }, data: { status: 'UNDER_MARKETPLACE_REVIEW', evidence: { summary: `Sent to Flipkart QC by the portal bot (run ${run.id})`, marketplaceRef: ref } } });
    if (run.requestId) await this.db.serviceRequest.updateMany({ where: { id: run.requestId, organizationId: run.organizationId }, data: { status: 'UNDER_MARKETPLACE_REVIEW' } });
    await this.audit.log({ action: 'portal_bot.new_listing_sent_to_qc', entity: 'PortalRun', entityId: run.id, organizationId: run.organizationId, after: { listingRef: ref, copyOf: input.sourceSku, state } });
  }

  private async finish(batch: PortalRun, error: string | null) {
    const runs = await this.runsOf(batch.id);
    await this.db.portalRun.updateMany({ where: { id: { in: runs.map((r) => r.id) }, status: 'RUNNING' }, data: { status: 'REJECTED', error: error ?? 'Not started' } });
    const ok = runs.filter((r) => ['SUBMITTED', 'LIVE'].includes(r.status)); const bad = runs.filter((r) => r.status === 'FAILED');
    const secs = ok.map((r) => (r.input as unknown as FastInput).seconds).filter((x): x is number => Boolean(x));
    const sku = (r: PortalRun) => (r.input as unknown as FastInput).sku;
    await this.db.portalRun.update({ where: { id: batch.id }, data: { status: ok.length ? 'DONE' : 'FAILED', error } });
    const b = batch.input as { sourceSku: string; count: number; dry?: boolean };
    if (b.dry) { await this.db.portalRun.update({ where: { id: batch.id }, data: { status: error ? 'FAILED' : 'DONE', error } }); return; }
    const body = [`Flipkart copies of ${b.sourceSku}: ${ok.length} of ${b.count} sent to QC${secs.length ? ` (about ${Math.round(secs.reduce((a, x) => a + x, 0) / secs.length)} seconds each)` : ''}.`,
      ...ok.map((r) => `✓ ${sku(r)}: ${(r.input as unknown as FastInput).modelName}`), ...bad.map((r) => `✗ ${sku(r)}: ${r.error}`), ...(error ? [`Stopped: ${error}`] : [])].join('\n');
    await this.db.ownerMessage.create({ data: { organizationId: batch.organizationId, sender: 'MANAGER', kind: 'alert', body: body.slice(0, 6000) } });
    if (ok.length) for (const l of this.pipelines.clientTurnListeners) await l(batch.organizationId, `${ok.length} new Flipkart listing${ok.length > 1 ? 's were' : ' was'} created and sent to Flipkart for quality check (SKU ${ok.map(sku).join(', ')}). Tell the client in one or two lines; you will confirm when Flipkart makes them live. Do not say they are live yet.`).catch(() => undefined);
  }

  /** QC results of every sent listing from Flipkart's own list, one login per client. Returns the runs it could settle or that are still in QC. */
  async qc(runs: PortalRun[]): Promise<Set<string>> {
    const settled = new Set<string>();
    const byOrg = new Map<string, PortalRun[]>();
    for (const r of runs) if ((r.input as { fkRequestId?: string } | null)?.fkRequestId) byOrg.set(r.organizationId, [...(byOrg.get(r.organizationId) ?? []), r]);
    for (const [orgId, rs] of byOrg) {
      try {
        const opened = await this.bot.openPage('ops-flipkart', orgId, 'LISTING_CHECK');
        let list: FkDraft[] = [];
        try { await this.bot.flipkartLogin(opened.holder.page, orgId); list = (await this.drafts(opened.holder.page)).list; } finally { await opened.close(); }
        const live: string[] = [];
        for (const r of rs) {
          const d = list.find((x) => x.requestId === (r.input as { fkRequestId?: string }).fkRequestId);
          if (!d) continue;
          const sku = (r.input as { sku?: string }).sku ?? '';
          if (d.state === DONE_STATE && d.catalogRequestEntity?.fsn) {
            await this.db.portalRun.update({ where: { id: r.id }, data: { status: 'LIVE', error: null, input: { ...(r.input as object), fkState: d.state, fsn: d.catalogRequestEntity.fsn } as Prisma.InputJsonValue } });
            await this.audit.log({ action: 'portal_bot.new_listing_qc', entity: 'PortalRun', entityId: r.id, organizationId: orgId, after: { state: 'LIVE', fsn: d.catalogRequestEntity.fsn } });
            live.push(sku); settled.add(r.id);
          } else if ((r.input as { fast?: boolean }).fast) {
            const errs = draftErrors(d.errorDetails);
            if (/FAIL|REJECT|ERROR/i.test(d.state) || (d.state === 'DRAFT' && errs.length)) {
              const why = errs.slice(0, 4).join('; ') || d.state;
              await this.db.portalRun.update({ where: { id: r.id }, data: { status: 'FAILED', error: `Flipkart QC: ${why}`.slice(0, 500), input: { ...(r.input as object), fkState: d.state } as Prisma.InputJsonValue } });
              await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Flipkart QC did not pass SKU ${sku}: ${why}` } });
            }
            settled.add(r.id); // still in QC: looked at again next time
          }
        }
        if (live.length) for (const l of this.pipelines.clientTurnListeners) await l(orgId, `Flipkart QC passed: ${live.length} new listing${live.length > 1 ? 's are' : ' is'} live on Flipkart (SKU ${live.join(', ')}). Tell the client.`).catch(() => undefined);
      } catch (e) { this.log.warn(`qc ${orgId}: ${(e as Error).message}`); }
    }
    return settled;
  }

  // ───────── Seller Hub ─────────

  /** Every listing this seller added (newest first) with all its details, and the page's own request token. Read only. */
  private async drafts(page: Page): Promise<{ list: FkDraft[]; csrf: string }> {
    let csrf = '';
    const route = async (r: Route) => {
      csrf = r.request().headers()['fk-csrf-token'] ?? csrf;
      try { const j = JSON.parse(r.request().postData() ?? ''); j.batchSize = 100; return r.continue({ postData: JSON.stringify(j) }); } catch { return r.continue(); }
    };
    await page.route('**/napi/listing/inProgressSingle**', route);
    try {
      await page.goto('about:blank').catch(() => undefined);
      const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().includes('/napi/listing/inProgressSingle') && r.request().method() === 'POST', { timeout: 60_000 }),
        page.goto(IN_PROGRESS, { waitUntil: 'domcontentloaded', timeout: 60_000 }),
      ]);
      if (!res.ok()) throw new Error(`Flipkart did not load Listings in Progress (${res.status()})`);
      const j = await res.json() as { content?: { groups?: FkDraft[] }[] };
      return { list: (j.content ?? []).flatMap((c) => c.groups ?? []), csrf };
    } finally { await page.unroute('**/napi/listing/inProgressSingle**', route).catch(() => undefined); }
  }

  /** The same request Seller Hub's own page makes, from inside that page. Only the listing-draft addresses. */
  private async napi<T>(page: Page, csrf: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    if (!/^\/napi\/createProductV2\/(create|updatePartial|draft\?requestIds=[A-Z0-9]+)$/.test(path)) throw new Error(`Not an allowed listing request: ${path}`);
    if (!page.url().startsWith('https://seller.flipkart.com/')) throw new Error('The browser is not on Seller Hub');
    const r = await page.evaluate(async (a) => {
      const res = await fetch(a.path, { method: a.method, credentials: 'include', headers: { 'content-type': 'application/json', 'fk-csrf-token': a.csrf }, body: a.body });
      return { status: res.status, text: await res.text() };
    }, { path, method, csrf, body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status !== 200) throw new Error(`Flipkart answered ${r.status} to ${path.split('?')[0].split('/').pop()}: ${r.text.slice(0, 250)}`);
    return JSON.parse(r.text) as T;
  }

  private async draft(page: Page, csrf: string, requestId: string): Promise<FkDraft> {
    const d = (await this.napi<{ result?: FkDraft[] }>(page, csrf, 'GET', `/napi/createProductV2/draft?requestIds=${requestId}`)).result?.[0];
    if (!d) throw new Error(`Flipkart has no draft ${requestId}`);
    return d;
  }
}
