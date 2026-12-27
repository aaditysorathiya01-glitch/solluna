import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Prisma, type PortalRun } from '@prisma/client';
import Anthropic from '@anthropic-ai/sdk';
import type { Page } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { AGENT_MODEL, ManagerAgentService, PRICE } from '../chat/manager-agent.service';
import type { AuthUser } from '../auth/auth.types';
import { FlipkartKeywordsService, splitBrands } from './flipkart-keywords.service';
import { PortalBotService } from './portal-bot.service';
import { StorageService } from '../documents/storage.service';
import { DispatcherService } from '../connectors/dispatcher.service';
import { CatalogFormsService } from '../catalog-forms/catalog-forms.service';
import { PipelineService } from '../chat/pipeline.service';
import { stepsOf } from '../chat/pipelines';
import { FK_TABS, ROW_SEL, TAB_NAME, fieldErrors, fillRow, openTab, readRows, uploadImages, type FkRow } from './fk-listing-form';
import { relevantKeywords, brandTerms, variantDescription, fromClient, fromDescription, question, rowKey, uniqueModelName, variantModelName, type Planned, type Question } from './fk-listing-plan';
import { pace } from '../common/pace';

/**
 * Flipkart new listing by the portal bot (owner, 28 Nov 2026), built step by step as the owner teaches it.
 * Step 1 — vertical: Seller Hub → Add a Single Listing (#dashboard/addListings/single) → type in "Enter Product Name…" →
 * Flipkart suggests full paths ("Home Decor / Lights & Lamps / Bulb"). The client's vertical is tried first; an exact
 * match (last part of the path) is taken as is. Otherwise more suggestions are gathered from the product name and Haiku
 * picks the nearest one from Flipkart's own list (it can only choose, never invent). Then "Select Brand" must appear.
 * Step 2 — brand (owner, 28 Nov 2026): Select Brand → "Enter Brand Name" = exactly what the client wrote → Check Brand.
 * Flipkart answers with a box: "Gated brand" (approval needed), "Popular brand name caution" (looks like another
 * brand: spelling / name mismatch), "Not accepting currently" (brand closed). Any of these stops the bot and the manager
 * tells the client (check the spelling / full name; if it is right, brand approval is needed). No warning = continue.
 */
const SINGLE = 'https://seller.flipkart.com/index.html#dashboard/addListings/single';
const BRAND_LABEL: Record<string, string> = { UNKNOWN: 'Unrecognised answer from Flipkart (team checks)', GATED: 'Gated brand: Flipkart approval needed', SIMILAR: 'Looks like another popular brand: check spelling / name', NOT_ACCEPTED: 'Flipkart is not accepting this brand' };
const norm = (s: string) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
/** "Bulbs" = "Bulb", "Floor Cleaners" = "Floor Cleaner". */
const same = (a: string, b: string) => { const x = norm(a), y = norm(b); const sing = (s: string) => s.replace(/(es|s)$/,''); return x === y || sing(x) === sing(y); };
const last = (path: string) => path.split('/').pop()!.trim();

export type BrandStatus = 'OK' | 'GATED' | 'SIMILAR' | 'NOT_ACCEPTED' | 'UNKNOWN';
export interface BrandCheck { status: BrandStatus; message: string; similarTo?: string }
/** What a new listing run remembers between steps (PortalRun.input). */
export interface RunState {
  mp: 'FLIPKART'; sku: string; title: string; values: { vertical: string; brand: string }; tryOnly?: boolean;
  draftUrl?: string; fkRequestId?: string; imagesDone?: boolean; images?: string[]; qcChecks?: number; modelName?: string; descVariant?: string; finalValues?: Record<string, { value: string; unit?: string }>; testForm?: { requestId: string; orgId: string; vertical: string; brand: string; title: string; description: string; sku: string; data: Record<string, unknown> };
  plan?: Record<string, Planned>; described?: string[]; seen?: string[]; questions?: Question[];
  answers?: Record<string, { value: string; unit?: string }>;
}
const SOURCE: Record<Planned['source'], string> = { client: 'client form', answer: 'client answer', description: 'from name + description', fixed: 'SOLLUNA default', na: 'left blank by the client → NA' };
const dedupe = (xs: { field: string; value: string }[]) => [...new Map(xs.map((x) => [x.field, x])).values()];
export interface VerticalChoice { path: string; source: 'exact' | 'nearest'; reason: string; candidates: string[] }

@Injectable()
export class FlipkartListingService implements OnModuleInit {
  private readonly log = new Logger('FlipkartListingBot');
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly bot: PortalBotService, private readonly agent: ManagerAgentService,
    private readonly storage: StorageService, private readonly dispatch: DispatcherService, private readonly forms: CatalogFormsService, private readonly pipelines: PipelineService,
    private readonly keywords: FlipkartKeywordsService,
  ) {}

  private async form(requestId: string) {
    const f = await this.db.catalogForm.findFirst({ where: { requestId, marketplace: 'FLIPKART', kind: 'NEW_LISTING' }, orderBy: { createdAt: 'desc' } });
    if (!f) throw new NotFoundException('No Flipkart new listing form for this request');
    const d = f.data as Record<string, unknown>;
    const str = (k: string) => (d[k] === undefined || d[k] === null ? '' : String(d[k]).trim());
    return { requestId, orgId: f.organizationId, vertical: str('vertical'), brand: str('brand'), title: str('productTitle'), description: str('productDescription'), sku: str('sellerSku'), data: d };
  }

  /** A submitted Flipkart new listing form starts the bot (owner, 29 Nov 2026); PORTAL_BOT_NEW_LISTING=off stops that. */
  onModuleInit() {
    this.forms.submittedListeners.push(async (e) => {
      if (e.kind !== 'NEW_LISTING' || e.marketplace !== 'FLIPKART' || !this.bot.configured || process.env.PORTAL_BOT_NEW_LISTING === 'off') return;
      // Owner, 14 Dec 2026: the bot researches keywords, the owner makes the images, then the bot does the rest.
      // One at a time per client (a template can submit 20 listings at once).
      const prev = this.prepQueue.get(e.orgId) ?? Promise.resolve();
      const next = prev.then(() => this.prepare(e.orgId, e.requestId)).catch((err) => this.log.warn(`new listing keywords ${e.requestId}: ${(err as Error).message}`));
      this.prepQueue.set(e.orgId, next);
    });
    // A restart drops the in-memory bot queue: pick up listing runs left RUNNING (oldest first, same per-client queue).
    setTimeout(() => { void this.resumeAfterRestart().catch((e) => this.log.warn(`listing resume: ${(e as Error).message}`)); }, 20_000).unref();
    this.agent.ownerActions.set('listing_images', (orgId) => this.imagesFromOwner(orgId));
    this.agent.ownerActions.set('listing_answers', (orgId, inp) => this.answersFromOwner(orgId, inp as { answers?: Record<string, string> }));
    // QC result: twice a day (10 AM and 6 PM IST, like tickets) for listings sent to QC.
    pace.every(10 * 60_000, () => this.qcTick().catch((e) => this.log.warn(`qc tick: ${(e as Error).message}`)));
    // The client answered "Information needed": the bot continues on the same Flipkart draft.
    this.forms.infoListeners.push(async (runId) => { if (!this.bot.configured) return; void this.execute(runId, 'resume').catch((e) => this.log.error(e)); });
  }

  /**
   * Full run: vertical → brand → Create new listing → photos → the three detail tabs filled (client form, client answers,
   * then the product name + description) → Save. Ends READY (admin approves before Send to QC) or NEEDS_INFO (the client
   * is asked on the Listings page). Nothing reaches Flipkart QC without the admin's approval.
   */
  /** Step 2 of the pipeline: Flipkart keywords for the product, then the owner is asked for the images. */
  private readonly prepQueue = new Map<string, Promise<unknown>>();
  private readonly kwCache = new Map<string, { at: number; kw: string[] }>();

  private async prepare(orgId: string, requestId: string) {
    const f = await this.form(requestId);
    const topic = (f.vertical || f.title).replace(/[^\w\s&-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    const ck = `${orgId}|${topic.toLowerCase()}`;
    const hit = this.kwCache.get(ck);
    const fromTemplate = Boolean(((await this.db.serviceRequest.findUnique({ where: { id: requestId }, select: { details: true } }))?.details as { fromTemplate?: string } | null)?.fromTemplate);
    // A copy from a template already carries checked keywords: no research, no second check (owner, 14 Dec 2026).
    const researched = fromTemplate ? [] : hit && Date.now() - hit.at < 12 * 3_600_000 ? hit.kw : topic.length >= 2 ? await this.keywords.run(orgId, topic, false) : [];
    if (researched.length && !hit) this.kwCache.set(ck, { at: Date.now(), kw: researched });
    // Owner, 14 Dec 2026: keywords the owner/client gave are checked too (another brand → generic or dropped), then the
    // researched 1K+ keywords are added; given keywords keep their order first.
    const given = [...new Set(String(f.data.searchKeywords ?? '').split(/\n|\|\||,/).map((x) => x.replace(/\s+/g, ' ').trim().toLowerCase()).filter((x) => x.length > 1))];
    const checked: string[] = [];
    if (given.length && fromTemplate) checked.push(...given);
    else if (given.length) {
      const marks = await splitBrands(given, f.brand || null).catch(() => null);
      for (const g of given) {
        const m = marks?.get(g);
        if (!m) continue; // not checked: never listed
        const k = m.brand ? m.generic : g;
        if (k && k.replace(/[^a-z0-9]/g, '').length >= 2) checked.push(k);
      }
    }
    // Owner, 15 Dec 2026: Search Trends returns the whole category (bike polish for a tile cleaner): keep only this product's.
    const research = researched.map((x) => x.toLowerCase());
    const fitting = fromTemplate || !research.length ? research : await relevantKeywords({ title: f.title, description: f.description, vertical: f.vertical }, research).catch((e) => { this.log.warn(`keyword relevance: ${(e as Error).message}`); return [] as string[]; });
    // Owner, 12/15 Dec 2026: our brand's own keywords too ("<brand> tile cleaner"), first, from the best generic ones.
    // Main brand, sub-brand and product line all get their own keywords (owner: Pidilite → Roff → Cera Clean).
    const brands = f.brand ? await brandTerms({ title: f.title, brand: f.brand, description: f.description }).catch(() => [String(f.brand).toLowerCase().trim()]) : [];
    const generic = [...checked, ...fitting].filter((k) => !brands.some((b) => k.includes(b)));
    const perBrand = brands.length ? Math.max(3, Math.floor(18 / brands.length)) : 0;
    const branded = generic.slice(0, perBrand).flatMap((k) => brands.map((b) => `${b} ${k}`));
    const kw = [...new Set([...brands, ...branded, ...checked, ...fitting])].slice(0, 100);
    if (given.length) await this.audit.log({ action: 'listing.keywords_checked', entity: 'ServiceRequest', entityId: requestId, organizationId: orgId, after: { given: given.length, kept: checked.length, dropped: given.filter((g) => !checked.includes(g)).slice(0, 30), researched: researched.length, final: kw.length } });
    // The keywords belong to this request (a listing never takes another listing's keywords).
    if (kw.length) {
      const rq = await this.db.serviceRequest.findUnique({ where: { id: requestId }, select: { details: true } });
      await this.db.serviceRequest.update({ where: { id: requestId }, data: { details: { ...((rq?.details as object) ?? {}), keywords: kw.slice(0, 100).join(', ') } as Prisma.InputJsonValue } });
    }
    const pr = await this.db.pipelineRun.findFirst({ where: { organizationId: orgId, pipeline: 'NEW_LISTING', branch: 'FLIPKART_LISTING', status: 'ACTIVE' }, orderBy: { createdAt: 'desc' } });
    if (pr && pr.stepIndex > 1 && kw.length) {
      // Re-run after the keywords step (e.g. the first research failed): replace the saved keywords.
      await this.db.pipelineRun.update({ where: { id: pr.id }, data: { data: { ...(pr.data as object), keywords: kw.slice(0, 100).join(', ') } as Prisma.InputJsonValue } });
    }
    if (pr && pr.stepIndex === 1) {
      await this.pipelines.teamAdvance(null, orgId, pr.id, { fields: { keywords: kw.length ? kw.slice(0, 100).join(', ') : `no keyword with 1,000+ weekly searches for "${topic}"` } }).catch((e) => this.log.warn(`keywords advance: ${(e as Error).message}`));
    }
    // Owner, 14 Dec 2026: the images step is a task in Admin → Task queue; the owner uploads the images there.
    const open = await this.db.task.findFirst({ where: { requestId, stepKey: 'listing_images', status: { notIn: ['COMPLETED', 'CANCELLED'] } } });
    if (open) await this.db.task.update({ where: { id: open.id }, data: { requiredInputs: { ...((open.requiredInputs as object) ?? {}), keywords: kw.slice(0, 30) } as Prisma.InputJsonValue } });
    if (!open) {
      const d = f.data as Record<string, unknown>;
      const task = await this.db.task.create({ data: {
        organizationId: orgId, requestId, stepKey: 'listing_images', stepIndex: 90, title: `Make listing images: ${(f.title || f.vertical || 'product').slice(0, 80)} (Flipkart)`,
        featureKey: 'NEW_LISTING_FLIPKART', skill: 'flipkart-new-listings', marketplace: 'FLIPKART', priority: 'P2', status: 'QUEUED', entitlement: 'ALLOWED',
        requiredInputs: { product: f.title, vertical: f.vertical, brand: f.brand, sku: f.sku, description: f.description.slice(0, 1500), keywords: kw.slice(0, 30), clientPhotos: d.images ?? d.photos ?? null, howTo: 'Upload the listing images below in the order they should appear (main image first). The bot then creates the listing and sends it to QC.' } as Prisma.InputJsonValue,
      } });
      await this.audit.log({ action: 'task.listing_images_created', entity: 'Task', entityId: task.id, organizationId: orgId, after: { requestId, sku: f.sku } });
    }
    // Owner, 14 Dec 2026: when SOLLUNA filled the form from the private chat, the photos the owner gave there ARE the listing images.
    const formRow = await this.db.catalogForm.findFirst({ where: { requestId, marketplace: 'FLIPKART', kind: 'NEW_LISTING' }, orderBy: { createdAt: 'desc' } });
    const author = formRow ? await this.db.user.findUnique({ where: { id: formRow.createdById }, select: { type: true } }) : null;
    const formImages = String((f.data as Record<string, unknown>).images ?? '').split(',').filter(Boolean);
    const task = await this.db.task.findFirst({ where: { requestId, stepKey: 'listing_images', status: { notIn: ['COMPLETED', 'CANCELLED'] } } });
    if (author && author.type !== 'CUSTOMER' && formImages.length && task) {
      const res = await this.useImages(task.id, formImages, null).then((x) => `${x.images} image(s) from the private chat used as the listing images; the bot is creating the listing now.`).catch((e: Error) => `the images from the chat could not be used (${e.message}); upload them on the task in Admin → Task queue.`);
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `New Flipkart listing "${f.title || f.vertical}" (SKU ${f.sku || '-'}): keywords ready (${kw.length}); ${res}` } });
      return;
    }
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `New Flipkart listing "${f.title || f.vertical}" (SKU ${f.sku || '-'}): keywords are ready (${kw.length}). The images task is in Admin → Task queue; upload the images there and the bot creates the listing.` } });
  }

  /** Owner answered the listing bot's questions in the private chat (label → value; "" = leave blank). */
  async answersFromOwner(orgId: string, inp: { answers?: Record<string, string> }): Promise<string> {
    const run = await this.db.portalRun.findFirst({ where: { organizationId: orgId, kind: 'FLIPKART_NEW_LISTING', status: 'NEEDS_INFO' }, orderBy: { updatedAt: 'desc' } });
    if (!run) return 'No Flipkart new listing is waiting for details.';
    const qs = (run.input as unknown as RunState).questions ?? [];
    const given = Object.entries(inp.answers ?? {});
    const answers: Record<string, { value: string }> = {};
    for (const q of qs) {
      const hit = given.find(([k]) => k.trim().toLowerCase() === q.label.toLowerCase() || k.trim().toLowerCase() === q.key.toLowerCase());
      if (hit) answers[q.key] = { value: String(hit[1] ?? '').trim() };
    }
    if (!Object.keys(answers).length) return `None of the answers matched the questions. Questions: ${qs.map((q) => q.label).join(', ')}`;
    const owner = await this.db.ownerMessage.findFirst({ where: { organizationId: orgId, sender: 'OWNER', authorId: { not: null } }, orderBy: { createdAt: 'desc' }, select: { authorId: true } });
    const staff = owner?.authorId ? await this.db.user.findUnique({ where: { id: owner.authorId } }) : null;
    if (!staff) return 'Cannot tell which SOLLUNA staff member answered.';
    await this.staffAnswer({ id: staff.id, type: staff.type, staffRole: staff.staffRole, organizationId: null, email: staff.email, name: staff.name }, run.id, answers);
    return `Saved ${Object.keys(answers).length} answer(s) (${Object.keys(answers).map((k) => qs.find((q) => q.key === k)?.label).join(', ')}); the bot continues the listing.`;
  }

  /** Admin → Task queue: run the keyword research (and the chat-images rule) again for this listing. */
  async redoPrep(taskId: string) {
    const task = await this.db.task.findUnique({ where: { id: taskId } });
    if (!task || task.stepKey !== 'listing_images' || !task.requestId) throw new NotFoundException('Listing images task not found');
    await this.prepare(task.organizationId, task.requestId);
    return { ok: true, keywords: (await this.pipelineKeywords(task.organizationId)).split(', ').filter(Boolean).length };
  }

  /** Admin → Task queue: the owner uploaded the listing images on the listing_images task. */
  async imagesFromTask(user: AuthUser, taskId: string, body: unknown) {
    const ids = ((body as { documentIds?: unknown })?.documentIds ?? []) as unknown[];
    if (!Array.isArray(ids) || !ids.length || ids.some((x) => typeof x !== 'string')) throw new BadRequestException('documentIds required');
    const task = await this.db.task.findUnique({ where: { id: taskId } });
    if (!task || task.stepKey !== 'listing_images' || !task.requestId) throw new NotFoundException('Listing images task not found');
    if (task.status === 'COMPLETED') throw new ConflictException('Images already uploaded for this listing');
    return this.useImages(taskId, ids as string[], user);
  }

  private async useImages(taskId: string, ids: string[], user: AuthUser | null) {
    const task = await this.db.task.findUniqueOrThrow({ where: { id: taskId } });
    if (!task.requestId) throw new NotFoundException('Listing images task has no request');
    const docs = await this.db.document.findMany({ where: { id: { in: ids as string[] }, organizationId: task.organizationId } });
    if (docs.length !== ids.length) throw new BadRequestException('Some files do not belong to this client');
    const pr = await this.db.pipelineRun.findFirst({ where: { organizationId: task.organizationId, pipeline: 'NEW_LISTING', branch: 'FLIPKART_LISTING', status: 'ACTIVE' }, orderBy: { createdAt: 'desc' } });
    if (pr && stepsOf('NEW_LISTING', 'FLIPKART_LISTING')[pr.stepIndex]?.key === 'images') await this.pipelines.teamAdvance(null, task.organizationId, pr.id, { fields: { images: (ids as string[]).join(',') } });
    const run = await this.start(null, task.requestId, ids as string[]);
    await this.db.task.update({ where: { id: taskId }, data: { status: 'COMPLETED', ...(user ? { assigneeId: user.id } : {}), evidence: { summary: `${ids.length} listing image(s) uploaded; bot started`, images: ids, portalRunId: run.id } as Prisma.InputJsonValue } });
    await this.audit.log({ action: 'task.listing_images_uploaded', entity: 'Task', entityId: taskId, organizationId: task.organizationId, actor: user ?? undefined, after: { images: ids.length, portalRunId: run.id } });
    return { ok: true, runId: run.id, images: ids.length };
  }

  /** Owner uploaded the listing images in the private chat: save them on the pipeline and start the bot. */
  async imagesFromOwner(orgId: string): Promise<string> {
    const msgs = await this.db.ownerMessage.findMany({ where: { organizationId: orgId, sender: 'OWNER', createdAt: { gt: new Date(Date.now() - 6 * 3_600_000) } }, orderBy: { createdAt: 'asc' } });
    const ids: string[] = [];
    for (const m of msgs) for (const a of ((m.attachments as { id: string; mimeType?: string }[] | null) ?? [])) if (/^image\//.test(a.mimeType ?? '') && !ids.includes(a.id)) ids.push(a.id);
    if (!ids.length) return 'No images found in this chat in the last 6 hours. Ask the owner to upload the listing images here.';
    const pr = await this.db.pipelineRun.findFirst({ where: { organizationId: orgId, pipeline: 'NEW_LISTING', branch: 'FLIPKART_LISTING', status: 'ACTIVE' }, orderBy: { createdAt: 'desc' } });
    if (!pr) return 'There is no open Flipkart new listing for this client.';
    const form = await this.db.catalogForm.findFirst({ where: { organizationId: orgId, marketplace: 'FLIPKART', kind: 'NEW_LISTING', createdAt: { gte: pr.createdAt } }, orderBy: { createdAt: 'desc' } });
    if (!form?.requestId) return 'The client has not submitted the Flipkart new listing form yet.';
    if (pr.stepIndex === 2) await this.pipelines.teamAdvance(null, orgId, pr.id, { fields: { images: ids.join(',') } });
    const run = await this.start(null, form.requestId, ids).catch((e: Error) => ({ error: e.message }));
    if ('error' in run) return `Images saved (${ids.length}), but the bot did not start: ${run.error}`;
    return `${ids.length} image(s) saved in the order uploaded. The bot is creating the Flipkart listing now and sends it to QC when every field is filled; questions for the client come in the client chat.`;
  }

  /** Model names this client's earlier Flipkart new listings used (owner rule: never repeat one). */
  private async usedModelNames(orgId: string, exceptRunId: string) {
    const runs = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: 'FLIPKART_NEW_LISTING', id: { not: exceptRunId } }, select: { input: true }, orderBy: { createdAt: 'desc' }, take: 300 });
    return [...new Set(runs.map((x) => (x.input as { modelName?: string } | null)?.modelName).filter((x): x is string => Boolean(x)))];
  }

  /** Set by the fast copy service: reads all QC results of a client in one go; what it cannot settle goes the slow way. */
  fastQc: ((runs: PortalRun[]) => Promise<Set<string>>) | null = null;

  /** Twice a day: read Flipkart's QC result for every listing the bot sent to QC. */
  private async qcTick() {
    const ist = new Date(Date.now() + 330 * 60_000);
    const hm = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    if (!((hm >= 600 && hm < 610) || (hm >= 1080 && hm < 1090)) || !this.bot.configured) return;
    const runs = await this.db.portalRun.findMany({ where: { kind: 'FLIPKART_NEW_LISTING', status: 'SUBMITTED' }, take: 300 });
    const settled = await this.fastQc?.(runs).catch((e) => { this.log.warn(`fast qc: ${(e as Error).message}`); return new Set<string>(); }) ?? new Set<string>();
    for (const run of runs.filter((r) => !settled.has(r.id)).slice(0, 20)) await this.checkQc(run.id).catch((e) => this.log.warn(`qc ${run.id}: ${(e as Error).message}`));
  }

  /** Open Listings → Add New Listings (listings in progress), find the SKU and read its QC state. Read only. */
  async checkQc(id: string) {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } });
    const input = run.input as unknown as RunState;
    const sku = input.sku;
    const opened = await this.bot.openPage('ops-flipkart', run.organizationId, 'LISTING_CHECK', { keepAssets: true });
    const page = opened.holder.page;
    try {
      await this.bot.flipkartLogin(page, run.organizationId);
      const read = async (url: string) => { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 }); await page.waitForTimeout(9000); await this.bot.dismissPopups(page); return (await page.locator('body').innerText().catch(() => '')).replace(/[ \t]+/g, ' '); };
      const progress = await read('https://seller.flipkart.com/index.html#dashboard/listingsInProgress');
      const active = await read(`https://seller.flipkart.com/index.html#dashboard/listings-management?listingState=ACTIVE&search=${encodeURIComponent(sku)}`);
      const ask = `Seller SKU: ${sku}\nFlipkart request: ${input.fkRequestId ?? '-'}\n\nPAGE 1 (Add New Listings / in progress):\n${progress.slice(0, 7000)}\n\nPAGE 2 (My Listings, Active, searched for the SKU):\n${active.slice(0, 5000)}`;
      const client = new Anthropic();
      const res = await client.messages.create({ model: AGENT_MODEL, max_tokens: 2500, output_config: { effort: 'low' }, system: 'You read Flipkart Seller Hub pages. Find the listing with this seller SKU (or request id). Answer only JSON: {"state":"LIVE"|"REJECTED"|"IN_QC"|"NOT_FOUND","reason":"Flipkart\'s own words for a rejection or error, else empty"}. LIVE only if the SKU is shown as active / QC passed. REJECTED for QC failed, rejected or a listing error. Never guess.', messages: [{ role: 'user', content: ask }] });
      const txt = res.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
      const j = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1)) as { state: string; reason?: string };
      input.qcChecks = (input.qcChecks ?? 0) + 1;
      const png = await page.screenshot({ type: 'png' }).catch(() => null);
      const shots = [...((run.shots as { step: string; png: string }[] | null) ?? []), ...(png ? [{ step: `QC check ${input.qcChecks}: ${j.state}`, png: png.toString('base64') }] : [])].slice(-12);
      if (j.state === 'LIVE' || j.state === 'REJECTED') {
        const live = j.state === 'LIVE';
        await this.db.portalRun.update({ where: { id }, data: { status: live ? 'LIVE' : 'FAILED', error: live ? null : `Flipkart QC: ${j.reason || 'rejected'}`, input: input as unknown as Prisma.InputJsonValue, shots: shots as unknown as Prisma.InputJsonValue } });
        const pr = await this.db.pipelineRun.findFirst({ where: { organizationId: run.organizationId, pipeline: 'NEW_LISTING', branch: 'FLIPKART_LISTING', status: 'ACTIVE' }, orderBy: { createdAt: 'desc' } });
        if (pr && stepsOf('NEW_LISTING', 'FLIPKART_LISTING')[pr.stepIndex]?.key === 'live') await this.pipelines.teamAdvance(null, run.organizationId, pr.id, { fields: { outcome: live ? 'LIVE' : 'ISSUE', issue: live ? '' : (j.reason || 'rejected by Flipkart QC') } }).catch((e) => this.log.warn(`qc advance: ${(e as Error).message}`));
        for (const l of this.pipelines.clientTurnListeners) await l(run.organizationId, live
          ? `Flipkart QC passed: the new listing (SKU ${sku}) is live on Flipkart. Tell the client.`
          : `Flipkart QC rejected the new listing (SKU ${sku}): ${j.reason || 'no reason shown'}. Tell the client simply what Flipkart said; SOLLUNA fixes it and sends it again.`);
        if (!live) await this.db.ownerMessage.create({ data: { organizationId: run.organizationId, sender: 'MANAGER', kind: 'alert', body: `Flipkart QC rejected the new listing SKU ${sku}: ${j.reason || 'no reason shown'}. Screenshot in Admin → Portal bot.` } });
        await this.audit.log({ action: 'portal_bot.new_listing_qc', entity: 'PortalRun', entityId: id, organizationId: run.organizationId, after: { state: j.state, reason: j.reason } });
      } else {
        await this.db.portalRun.update({ where: { id }, data: { input: input as unknown as Prisma.InputJsonValue, shots: shots as unknown as Prisma.InputJsonValue } });
        if (input.qcChecks === 14) await this.db.ownerMessage.create({ data: { organizationId: run.organizationId, sender: 'MANAGER', kind: 'alert', body: `New listing SKU ${sku}: no Flipkart QC result after 7 days (bot sees: ${j.state}). Please check Listings → Add New Listings.` } });
      }
      return j;
    } finally { await opened.close(); }
  }

  async start(user: AuthUser | null, requestId: string, images?: string[], fresh = false) {
    const f = await this.form(requestId);
    const busy = await this.db.portalRun.findFirst({ where: { requestId, kind: 'FLIPKART_NEW_LISTING', status: { in: ['RUNNING', 'SUBMITTING', 'READY', 'NEEDS_INFO'] } } });
    if (busy) throw new BadRequestException(`This listing already has a bot run (${busy.status}); continue that one`);
    // A retry reuses the Flipkart draft an earlier failed run already created (no second draft).
    const prev = await this.db.portalRun.findFirst({ where: { requestId, kind: 'FLIPKART_NEW_LISTING', status: { in: ['FAILED', 'REJECTED'] } }, orderBy: { createdAt: 'desc' } });
    const prevDraft = fresh ? undefined : (prev?.input as { draftUrl?: string } | null)?.draftUrl; // fresh: the old draft was deleted on Flipkart
    if (!images?.length) { // a retry keeps the listing images saved on the images task
      const t = await this.db.task.findFirst({ where: { requestId, stepKey: 'listing_images', status: 'COMPLETED' }, orderBy: { updatedAt: 'desc' } });
      const saved = (t?.evidence as { images?: string[] } | null)?.images;
      if (saved?.length) images = saved;
    }
    const req = await this.db.serviceRequest.findUnique({ where: { id: requestId }, select: { details: true } });
    const seed0 = (req?.details as { seedAnswers?: Record<string, { value: string; unit?: string }> } | null)?.seedAnswers;
    const prevAnswers = (prev?.input as { answers?: Record<string, { value: string; unit?: string }> } | null)?.answers;
    const seed = prevAnswers || seed0 ? { ...(prevAnswers ?? {}), ...(seed0 ?? {}) } : undefined; // a retry keeps the answers already given
    const run = await this.db.portalRun.create({ data: { organizationId: f.orgId, requestId, kind: 'FLIPKART_NEW_LISTING', status: 'RUNNING', input: { ...(seed ? { answers: seed } : {}), mp: 'FLIPKART', sku: f.sku, title: f.title, values: { vertical: f.vertical, brand: f.brand }, ...(images?.length ? { images } : {}), ...(prevDraft ? { draftUrl: prevDraft } : {}) } as Prisma.InputJsonValue } });
    await this.audit.log({ actor: user ?? undefined, action: 'portal_bot.new_listing_start', entity: 'PortalRun', entityId: run.id, organizationId: f.orgId, after: { requestId } });
    void this.execute(run.id, 'new').catch((e) => this.log.error(e));
    return { id: run.id, status: run.status };
  }

  /** Kept for Admin → Portal bot ("Run new listing bot"): same as start. */
  preview(user: AuthUser, requestId: string, fresh = false) { return this.start(user, requestId, undefined, fresh); }

  /**
   * Super admin test without a client request. Default: vertical + brand only. With full=true the whole product details
   * step runs on the given values (data = client form fields); draftUrl continues an existing Flipkart draft instead of
   * creating a new one. Questions stay on the run (Admin answers them); nothing is sent to QC without approval.
   */
  async tryVertical(user: AuthUser, body: { organizationId?: string; vertical?: string; brand?: string; title?: string; description?: string; full?: boolean; draftUrl?: string; data?: Record<string, unknown> }) {
    const orgId = String(body?.organizationId ?? '');
    if (!orgId || !body?.vertical) throw new BadRequestException('organizationId and vertical are required');
    const draftUrl = typeof body.draftUrl === 'string' && body.draftUrl.startsWith('https://seller.flipkart.com/') ? body.draftUrl : undefined;
    const f = { requestId: '', orgId, vertical: String(body.vertical).slice(0, 120), brand: String(body.brand ?? '').slice(0, 80), title: String(body.title ?? '').slice(0, 200), description: String(body.description ?? '').slice(0, 5000), sku: String(body.data?.sellerSku ?? ''), data: (body.full && body.data && typeof body.data === 'object' ? body.data : {}) as Record<string, unknown> };
    const state: RunState = { mp: 'FLIPKART', sku: f.sku, title: `try: ${f.vertical} / ${f.title}`, values: { vertical: f.vertical, brand: f.brand }, tryOnly: !body.full, testForm: body.full ? f : undefined, draftUrl, imagesDone: body.full && !f.data.images ? true : undefined };
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: 'FLIPKART_NEW_LISTING', status: 'RUNNING', input: state as unknown as Prisma.InputJsonValue } });
    await this.audit.log({ actor: user, action: 'portal_bot.new_listing_try', entity: 'PortalRun', entityId: run.id, organizationId: orgId, after: { vertical: f.vertical, title: f.title, full: Boolean(body.full), draft: Boolean(draftUrl) } });
    void this.execute(run.id, draftUrl ? 'resume' : 'new', f).catch((e) => this.log.error(e));
    return { id: run.id, status: run.status };
  }

  /** Staff fill in the client's questions themselves (Admin → Portal bot), same effect as the client answering. */
  async staffAnswer(user: AuthUser, runId: string, answers: unknown) {
    const run = await this.db.portalRun.findUnique({ where: { id: runId } });
    if (!run || run.kind !== 'FLIPKART_NEW_LISTING') throw new NotFoundException('Run not found');
    await this.forms.saveAnswers(run, answers, user, true); // staff may answer some and let the bot re-check
    void this.execute(runId, 'resume').catch((e) => this.log.error(e));
    return { id: runId, status: 'RUNNING' };
  }

  /** Admin approved the filled draft → open it again, check nothing mandatory is blank, Send to QC. */
  async approve(user: AuthUser, runId: string) {
    const run = await this.db.portalRun.findUnique({ where: { id: runId } });
    if (!run || run.kind !== 'FLIPKART_NEW_LISTING') throw new NotFoundException('Run not found');
    const st = run.input as { draftUrl?: string; questions?: unknown[] };
    const qcRetry = run.status === 'FAILED' && !!st.draftUrl && !(st.questions ?? []).length; // failed at Send to QC: try again
    if (run.status !== 'READY' && !qcRetry) throw new BadRequestException(`Only a READY listing can be approved (this one is ${run.status})`);
    await this.db.portalRun.update({ where: { id: runId }, data: { status: 'SUBMITTING', approvedById: user.id, error: null } });
    await this.audit.log({ actor: user, action: 'portal_bot.new_listing_approved', entity: 'PortalRun', entityId: runId, organizationId: run.organizationId, after: { requestId: run.requestId } });
    void this.sendToQc(runId, user).catch((e) => this.log.error(e));
    return { id: runId, status: 'SUBMITTING' };
  }

  /** Owner: change a new listing's SKU before the bot submits it. */
  async setSku(user: AuthUser, requestId: string, sku: string) {
    const rq = await this.db.serviceRequest.findUnique({ where: { id: requestId }, select: { organizationId: true } });
    if (!rq) throw new NotFoundException('Request not found');
    const r = await this.forms.changeSku(rq.organizationId, requestId, sku);
    await this.audit.log({ actor: user, action: 'listing.sku_changed', entity: 'ServiceRequest', entityId: requestId, organizationId: rq.organizationId, after: r });
    return r;
  }

  /** Owner: stop every new-listing run of a client that has not reached Send to QC. */
  async stopAll(user: AuthUser, orgId: string) {
    const r = await this.db.portalRun.updateMany({ where: { organizationId: orgId, kind: 'FLIPKART_NEW_LISTING', status: { in: ['RUNNING', 'NEEDS_INFO', 'READY'] } }, data: { status: 'REJECTED', error: 'Stopped by the owner' } });
    await this.audit.log({ actor: user, action: 'portal_bot.new_listings_stopped', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { stopped: r.count } });
    return { stopped: r.count };
  }

  async reject(user: AuthUser, runId: string, note?: string) {
    const run = await this.db.portalRun.findUnique({ where: { id: runId } });
    if (!run || !['READY', 'NEEDS_INFO'].includes(run.status)) throw new BadRequestException('Only a READY or NEEDS_INFO listing run can be rejected');
    await this.db.portalRun.update({ where: { id: runId }, data: { status: 'REJECTED', error: note?.slice(0, 500) || 'Rejected by the admin' } });
    await this.audit.log({ actor: user, action: 'portal_bot.new_listing_rejected', entity: 'PortalRun', entityId: runId, organizationId: run.organizationId, after: { note } });
    return { id: runId, status: 'REJECTED' };
  }

  private readonly bootAt = new Date();
  /** Runs queued or executing in this process: a run never executes twice at once. */
  private readonly live = new Set<string>();

  private async resumeAfterRestart() {
    if (!this.bot.configured) return;
    const runs = await this.db.portalRun.findMany({ where: { kind: 'FLIPKART_NEW_LISTING', status: { in: ['RUNNING', 'SUBMITTING'] }, updatedAt: { lt: this.bootAt } }, orderBy: { createdAt: 'asc' } });
    for (const r of runs) {
      if ((r.input as { fast?: boolean } | null)?.fast) continue; // copies are resumed by the fast copy service
      if (r.status === 'SUBMITTING') { void this.sendToQc(r.id, null).catch((e) => this.log.error(e)); continue; }
      const inp = (r.input ?? {}) as { draftUrl?: string };
      this.log.log(`resuming listing run ${r.id} after restart`);
      void this.execute(r.id, inp.draftUrl ? 'resume' : 'new').catch((e) => this.log.error(e));
    }
  }

  private async execute(id: string, mode: 'new' | 'resume', tryForm?: Awaited<ReturnType<FlipkartListingService['form']>>) {
    if (this.live.has(id)) { this.log.warn(`listing run ${id} is already queued or running; skipped`); return; }
    this.live.add(id);
    try { await this.executeOnce(id, mode, tryForm); } finally { this.live.delete(id); }
  }

  private async executeOnce(id: string, mode: 'new' | 'resume', tryForm?: Awaited<ReturnType<FlipkartListingService['form']>>) {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } });
    const input = run.input as unknown as RunState;
    const f = tryForm ?? input.testForm ?? await this.form(run.requestId!);
    const shots: { step: string; png: string }[] = mode === 'resume' ? ((run.shots as { step: string; png: string }[] | null) ?? []).slice(0, 4) : [];
    let close: (() => Promise<void>) | undefined;
    let current: Page | undefined;
    await this.db.portalRun.update({ where: { id }, data: { status: 'RUNNING', error: null } });
    try {
      const opened = await this.bot.openPage('ops-flipkart', run.organizationId, 'NEW_LISTING', { keepAssets: true });
      close = opened.close;
      // Stopped by the owner while it waited for the browser: do nothing.
      if ((await this.db.portalRun.findUnique({ where: { id }, select: { status: true } }))?.status === 'REJECTED') return;
      const page = opened.holder.page;
      current = page;
      const snap = async (step: string) => { const png = await page.screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
      await this.bot.flipkartLogin(page, run.organizationId);
      const filled: { field: string; value: string }[] = mode === 'resume' ? ((run.filled as { field: string; value: string }[] | null) ?? []).filter((x) => ['Vertical', 'Brand', 'Photos'].includes(x.field)) : [];

      if (mode === 'new' || !input.draftUrl) {
        const v = await this.chooseVertical(page, f, id);
        await snap(`Vertical: ${v.path}`);
        filled.push({ field: 'Vertical', value: `${v.path} (${v.source === 'exact' ? 'client’s vertical, exact match' : `nearest to “${f.vertical}”: ${v.reason}`})` });
        if (!f.brand) throw new Error('The form has no brand');
        const b = await this.checkBrand(page, f.brand);
        await snap(`Brand check: ${f.brand} → ${b.status}`);
        if (b.status !== 'OK') {
          if (f.requestId && b.status !== 'UNKNOWN') await this.tellBrandIssue(f.orgId, f.brand, b);
          await this.db.portalRun.update({ where: { id }, data: { status: 'FAILED', filled, missing: [{ field: 'Brand', reason: `${BRAND_LABEL[b.status]}: ${b.message}` }], shots: shots as unknown as Prisma.InputJsonValue, error: 'Stopped at the brand step' } });
          return;
        }
        filled.push({ field: 'Brand', value: `${f.brand} (as the client wrote it; Flipkart accepted it)` });
        if (input.tryOnly) {
          await this.db.portalRun.update({ where: { id }, data: { status: 'PREVIEW', filled, shots: shots as unknown as Prisma.InputJsonValue, error: `Try only: vertical + brand. Candidates seen: ${v.candidates.slice(0, 10).join(' | ')}`.slice(0, 1000) } });
          return;
        }
        await page.getByRole('button', { name: /create new listing/i }).first().click({ timeout: 15_000 });
        await page.locator('button[id$="tab_selling_info"]').first().waitFor({ timeout: 45_000 });
        await page.waitForTimeout(3000);
        await this.bot.dismissPopups(page);
        input.draftUrl = page.url();
        filled.push({ field: 'Flipkart draft', value: input.draftUrl });
        input.fkRequestId = /requestId=([A-Z0-9]+)/.exec(input.draftUrl)?.[1];
        await this.saveState(id, input);
      } else {
        input.fkRequestId ??= /requestId=([A-Z0-9]+)/.exec(input.draftUrl)?.[1];
        await page.goto(input.draftUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await page.locator('button[id$="tab_selling_info"]').first().waitFor({ timeout: 45_000 });
        await page.waitForTimeout(4000);
        await this.bot.dismissPopups(page);
      }

      // Photos (once per draft): the client's images in their order, WebP converted to JPG in the browser.
      if (!input.imagesDone) {
        const ids = input.images?.length ? input.images : String(f.data.images ?? '').split(',').filter(Boolean);
        const docs = ids.length ? await this.db.document.findMany({ where: { id: { in: ids }, organizationId: f.orgId, deletedAt: null } }) : [];
        const files: { name: string; mimeType: string; buffer: Buffer }[] = [];
        for (const docId of ids) {
          const d = docs.find((x) => x.id === docId); if (!d) continue;
          let buffer = await this.storage.get(d.fileKey); let mimeType = d.mimeType; let name = d.fileName || `${d.id}.jpg`;
          if (!/jpe?g|png/.test(mimeType)) { buffer = await this.toJpeg(page, buffer, mimeType); mimeType = 'image/jpeg'; name = name.replace(/\.\w+$/, '') + '.jpg'; }
          files.push({ name, mimeType, buffer });
        }
        if (!files.length) throw new Error('The form has no photos');
        await this.bot.dismissPopups(page);
        const up = await uploadImages(page, files);
        await snap('Photos uploaded');
        filled.push({ field: 'Photos', value: `${up.length} uploaded (${up.join(', ')})` });
        input.imagesDone = true;
        await this.saveState(id, input);
      }

      // Read Flipkart's fields on the three tabs.
      const rows: FkRow[] = [];
      for (const tab of FK_TABS) { await this.bot.dismissPopups(page); await openTab(page, tab); rows.push(...await readRows(page, tab)); }
      if (!rows.length) throw new Error('No fields found on the product details page');
      input.seen = rows.map((r) => `${TAB_NAME[r.tab]} · ${r.label}${r.required ? '*' : ''} [${r.kind}${r.unit ? ` ${r.unit}` : ''}${r.disabled ? ' locked' : ''}]`);

      // Plan: client form + answers, then the product name + description for what is left (once per field).
      const checkedKw = await this.pipelineKeywords(f.orgId, f.requestId);
      const { plan, problems } = fromClient(rows, checkedKw ? { ...f.data, searchKeywords: checkedKw.split(', ').join('\n') } : f.data, input.answers ?? {});
      const earlier = input.plan ?? {};
      for (const [k, p] of Object.entries(earlier)) if (!plan.has(k) && p.source === 'description') plan.set(k, p);
      // Paste template (owner, 14 Dec 2026): a copy takes every value Flipkart accepted on the template's listing, except
      // the SKU (from its own form) and the model name (Haiku, below). No description planning, no optional questions.
      const reqDet = (await this.db.serviceRequest.findUnique({ where: { id: f.requestId }, select: { details: true } }))?.details as { pasteValues?: Record<string, { value: string; unit?: string }>; fromTemplate?: string } | null;
      // The template's paste values are read live: the first copy of a template saved without them fills them in.
      const tpl = reqDet?.fromTemplate ? await this.db.catalogTemplate.findFirst({ where: { organizationId: f.orgId, marketplace: 'FLIPKART', kind: 'NEW_LISTING', name: reqDet.fromTemplate } }) : null;
      const tplPaste = (tpl?.data as { __paste?: Record<string, { value: string; unit?: string }> } | null)?.__paste;
      // Paste only a full listing's values (a template saved before paste values existed holds just the owner's corrections).
      const full = (v?: Record<string, unknown>) => (v && Object.keys(v).length >= 15 ? v : undefined);
      const paste = (full(reqDet?.pasteValues) ?? full(tplPaste)) as Record<string, { value: string; unit?: string }> | undefined;
      const corrections = !paste ? { ...(tplPaste ?? {}), ...(reqDet?.pasteValues ?? {}) } : {};
      for (const [k, v] of Object.entries(corrections)) if (v?.value && !plan.has(k)) plan.set(k, { value: v.value, unit: v.unit, source: 'answer', why: 'owner correction in the template' });
      if (paste) for (const [k, v] of Object.entries(paste)) if (!plan.has(k) && !/:\s*(seller sku|model name)/i.test(k) && v.value) plan.set(k, { value: v.value, unit: v.unit, source: 'answer', why: 'from the template' });
      const asked = new Set((input.questions ?? []).map((q) => q.key));
      const open = rows.filter((r) => !plan.has(rowKey(r)) && !asked.has(rowKey(r)) && !r.value && !(input.described ?? []).includes(rowKey(r)));
      const ask: { key: string; why: string }[] = [];
      if (open.length && !paste) {
        if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set; product details cannot be filled');
        const general: Record<string, unknown> = {};
        for (const k of ['keyFeatures', 'searchKeywords', 'manufacturingProcess', 'itemsIncluded', 'otherFeatures', 'otherDimensions']) general[k] = f.data[k];
        const kw = await this.pipelineKeywords(f.orgId);
        if (kw) general.searchKeywords = kw; // checked + researched keywords win over the raw form list
        const det = (await this.db.serviceRequest.findUnique({ where: { id: f.requestId }, select: { details: true } }))?.details as { ownerDetails?: string } | null;
        const res = await fromDescription(open, { vertical: f.vertical, brand: f.brand, title: f.title, description: det?.ownerDetails ? `${f.description}\n\nMore details from the seller (attribute: value):\n${det.ownerDetails.slice(0, 4000)}` : f.description, general, usedModelNames: await this.usedModelNames(f.orgId, id) });
        await this.logCost(f.orgId, id, res.usage, 'listing details');
        for (const [k, p] of res.fill) plan.set(k, p);
        ask.push(...res.ask);
        input.described = [...new Set([...(input.described ?? []), ...open.map(rowKey)])];
      }
      // Owner, 14 Dec 2026: a model name never repeats for this seller (same name, slightly different); kept across retries.
      const modelRow = rows.find((r) => /^model name/i.test(r.label));
      if (modelRow) {
        const k = rowKey(modelRow);
        const pasteName = paste ? Object.entries(paste).find(([pk]) => /:\s*model name/i.test(pk))?.[1]?.value : undefined;
        const want = input.modelName ?? pasteName ?? plan.get(k)?.value ?? modelRow.value ?? '';
        if (want) {
          const used = await this.usedModelNames(f.orgId, id);
          if (!input.modelName) { const v = await variantModelName(want, used, f.title, [f.description, String(f.data.keyFeatures ?? ''), String(f.data.otherFeatures ?? '')].filter(Boolean).join('\n'), [String(f.data.brand ?? ''), ...((await brandTerms({ title: f.title, brand: String(f.data.brand ?? ''), description: f.description }).catch(() => [])) as string[])].filter(Boolean)).catch(() => null); if (v) { await this.logCost(f.orgId, id, v.usage, 'model name'); input.modelName = uniqueModelName(v.name, used, f.sku); } }
          input.modelName = input.modelName ?? uniqueModelName(want, used, f.sku);
          if (modelRow.value !== input.modelName) plan.set(k, { ...(plan.get(k) ?? { source: 'description' as const }), value: input.modelName, source: 'description', why: 'model name, unique for this seller' });
        }
      }
      // Owner, 15 Dec 2026: every template copy gets its own description wording (same facts).
      const descRow = tpl ? rows.find((r) => /^description$/i.test(r.label.trim())) : undefined;
      if (descRow) {
        const k = rowKey(descRow);
        const base = plan.get(k)?.value ?? descRow.value ?? f.description;
        if (base && !input.descVariant) {
          const usedD = (await this.db.portalRun.findMany({ where: { organizationId: f.orgId, kind: 'FLIPKART_NEW_LISTING', id: { not: id } }, select: { input: true }, orderBy: { createdAt: 'desc' }, take: 20 }))
            .map((x) => (x.input as { descVariant?: string } | null)?.descVariant).filter((x): x is string => Boolean(x));
          const v = await variantDescription(base, usedD).catch(() => null);
          if (v?.text) { await this.logCost(f.orgId, id, v.usage, 'description'); input.descVariant = v.text; }
        }
        if (input.descVariant) plan.set(k, { ...(plan.get(k) ?? { source: 'description' as const }), value: input.descVariant, source: 'description', why: 'reworded for this copy' });
      }
      input.plan = Object.fromEntries([...plan].filter(([, p]) => p.source === 'description'));

      if ((await this.db.portalRun.findUnique({ where: { id }, select: { status: true } }))?.status === 'REJECTED') return;
      // Fill tab by tab (fresh row positions each time; a field already showing the value is left alone).
      const failed: { row: FkRow; why: string }[] = [...problems];
      for (const tab of FK_TABS) {
        await this.bot.dismissPopups(page);
        await openTab(page, tab);
        for (const r of await readRows(page, tab)) {
          const p = plan.get(rowKey(r));
          if (!p) { if (r.value) filled.push({ field: r.label, value: `${r.value}${r.unit && r.kind === 'number' ? ` ${r.unit}` : ''} (already on the Flipkart draft)` }); continue; }
          // Flipkart keeps some optional fields locked (e.g. Shelf Life until a Manufacturing date is given): skip them.
          const stillLocked = r.disabled && await page.locator(ROW_SEL).nth(r.index).locator('input:disabled, button[role="combobox"][disabled]').count().then((c) => c > 0).catch(() => true);
          if (stillLocked && !r.required) { filled.push({ field: r.label, value: `${p.value} (not entered: Flipkart keeps this optional field locked)` }); continue; }
          if (r.value && r.value.toLowerCase() === p.value.toLowerCase() && (!p.unit || p.unit === r.unit)) { filled.push({ field: r.label, value: `${p.value}${p.unit ? ` ${p.unit}` : ''} (${SOURCE[p.source]})` }); continue; }
          try {
            await fillRow(page, r, p.value, p.unit);
            filled.push({ field: r.label, value: `${p.value}${p.unit ? ` ${p.unit}` : ''} (${SOURCE[p.source]}${p.why ? `: ${p.why}` : ''})` });
          } catch (e) {
            await this.bot.dismissPopups(page); await page.keyboard.press('Escape').catch(() => undefined);
            failed.push({ row: r, why: `Flipkart did not take “${p.value}”: ${(e as Error).message.split('\n')[0].slice(0, 120)}` });
          }
        }
        await snap(`Filled: ${TAB_NAME[tab]}`);
      }

      // Owner, 15 Dec 2026: Flipkart says the SKU is already used -> the next number for this base, then fill it again.
      if (await page.getByText(/already used this sku/i).count().catch(() => 0)) {
        await openTab(page, 'tab_selling_info').catch(() => undefined);
        const skuRow = (await readRows(page, 'tab_selling_info')).find((x) => /^seller sku/i.test(x.label));
        const base = input.sku.replace(/\s*-\s*\d+\s*$/, '');
        if (skuRow && base !== input.sku) {
          const next = await this.forms.nextSku(f.orgId, base, 1, [input.sku]);
          await fillRow(page, skuRow, next).then(async () => {
            filled.push({ field: skuRow.label, value: `${next} (Flipkart said ${input.sku} is already used)` });
            await this.audit.log({ action: 'portal_bot.listing_sku_bumped', entity: 'PortalRun', entityId: id, organizationId: f.orgId, before: { sku: input.sku }, after: { sku: next } });
            if (f.requestId) await this.forms.changeSku(f.orgId, f.requestId, next).catch(() => undefined);
            input.sku = next;
          }).catch(() => undefined);
        }
      }

      // Flipkart shows some fields only after others are filled (Manufacturing date, then Shelf Life): read again and
      // fill what appeared from the answers / template values. Two passes (Shelf Life opens after the date).
      for (let pass = 0; pass < 2; pass++) {
        let more = 0;
        for (const tab of FK_TABS) {
          await openTab(page, tab);
          const late = (await readRows(page, tab)).filter((r) => !r.value && !plan.has(rowKey(r)));
          if (!late.length) continue;
          const lp = fromClient(late, f.data, { ...(paste ?? {}), ...(input.answers ?? {}) }).plan;
          for (const r of late) {
            const v = lp.get(rowKey(r)); if (!v?.value) continue;
            const locked = r.disabled && await page.locator(ROW_SEL).nth(r.index).locator('input:disabled, button[role="combobox"][disabled]').count().then((c) => c > 0).catch(() => true);
            if (locked) continue;
            try { await fillRow(page, r, v.value, v.unit); plan.set(rowKey(r), v); more++; filled.push({ field: r.label, value: `${v.value}${v.unit ? ` ${v.unit}` : ''} (${SOURCE[v.source]}; shown by Flipkart later)` }); }
            catch { await this.bot.dismissPopups(page); await page.keyboard.press('Escape').catch(() => undefined); }
          }
        }
        if (!more) break;
      }

      // What is still blank and mandatory, after filling (Flipkart can add fields when a choice is made).
      const after: FkRow[] = [];
      for (const tab of FK_TABS) { await openTab(page, tab); after.push(...await readRows(page, tab)); }
      const qs = new Map<string, Question>();
      for (const x of failed) if (x.row.required) qs.set(rowKey(x.row), question(x.row, x.why));
      for (const a of ask) { const r = after.find((x) => rowKey(x) === a.key) ?? rows.find((x) => rowKey(x) === a.key); if (r && !r.value) qs.set(a.key, question(r, a.why)); }
      for (const r of after) if (r.required && !r.value && !qs.has(rowKey(r))) qs.set(rowKey(r), question(r, plan.has(rowKey(r)) ? `${r.label}: Flipkart did not keep the value` : `${r.label} is needed by Flipkart and is not in your form or description`));
      // Owner, 29 Nov 2026: optional fields left blank are asked too (marked optional). Not asked again once the client
      // left them blank, and not fields Flipkart keeps locked (Video URL); Shelf Life opens once a Manufacturing date is given.
      const answers = input.answers ?? {};
      for (const r of after) {
        const k = rowKey(r);
        if (paste || tpl || r.required || r.value || qs.has(k) || k in answers) continue;
        if (r.disabled && !/^shelf life/i.test(r.label)) continue;
        qs.set(k, question(r, /^shelf life/i.test(r.label) && r.disabled ? 'Optional: needs the Manufacturing date too' : 'Optional: fill it if you know it, or leave it blank'));
      }
      // An answer Flipkart then accepted is no longer a question.
      for (const r of after) if (r.value && qs.has(rowKey(r)) && !failed.some((x) => rowKey(x.row) === rowKey(r))) qs.delete(rowKey(r));
      // An optional field already answered (even left blank on purpose) is never asked again.
      for (const [k, q] of [...qs]) if (!q.required && k in answers) qs.delete(k);

      // Keep the draft on Flipkart (Save & Go Back), then wait for the client (questions) or the admin (approval).
      await page.getByRole('button', { name: /save & go back/i }).first().click({ timeout: 15_000 }).catch(() => undefined);
      await page.waitForTimeout(5000);
      await snap('Saved as draft');
      const questions = [...qs.values()];
      input.questions = questions;
      // What Flipkart actually kept: the paste values a template copies.
      input.finalValues = Object.fromEntries(after.filter((r) => r.value && !/^(seller sku|model name)/i.test(r.label)).map((r) => [rowKey(r), { value: r.value!, ...(r.unit && r.kind === 'number' ? { unit: r.unit } : {}) }]));
      if (tpl && !paste && !questions.length) await this.db.catalogTemplate.update({ where: { id: tpl.id }, data: { data: { ...(tpl.data as object), __paste: { ...input.finalValues, ...(tplPaste ?? {}) } } as Prisma.InputJsonValue } });
      const status = questions.length ? 'NEEDS_INFO' : 'READY';
      await this.db.portalRun.update({ where: { id }, data: {
        status, filled: dedupe(filled), missing: questions.map((q) => ({ field: q.label, reason: q.why })), shots: shots as unknown as Prisma.InputJsonValue,
        input: input as unknown as Prisma.InputJsonValue, listingRef: input.fkRequestId ? `Flipkart draft ${input.fkRequestId}` : null,
        error: questions.length ? `Waiting for the client: ${questions.length} detail${questions.length > 1 ? 's' : ''} needed` : 'Filled and saved as a draft. Approve to Send to QC.',
      } });
      if (questions.length) { if (f.requestId) await this.askClient(f.orgId, f.title, questions, f.requestId); }
      // Owner, 14 Dec 2026: everything filled → the bot sends it to QC itself (PORTAL_BOT_LISTING_REVIEW=on restores the approval).
      else if (f.requestId && !input.tryOnly && process.env.PORTAL_BOT_LISTING_REVIEW !== 'on') {
        await this.db.portalRun.update({ where: { id }, data: { status: 'SUBMITTING' } });
        void this.sendToQc(id, null).catch((e) => this.log.error(e));
      }
      else await this.dispatch.notifyStaff({ roles: ['SUPER_ADMIN', 'OPERATIONS_MANAGER'], organizationId: f.orgId, type: 'portal_bot.ready', title: 'New listing ready for approval', body: `${f.title}: every Flipkart field is filled and saved as a draft. Check it in Admin → Portal bot and approve to Send to QC.` });
    } catch (e) {
      const png = current ? await current.screenshot({ type: 'png' }).catch(() => null) : null;
      if (png) shots.push({ step: 'Where it stopped', png: png.toString('base64') });
      await this.db.portalRun.update({ where: { id }, data: { status: 'FAILED', error: (e as Error).message.split('\n')[0].slice(0, 500), shots: shots as unknown as Prisma.InputJsonValue, input: input as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
      if (!input.tryOnly) await this.dispatch.notifyStaff({ roles: ['OPERATIONS_MANAGER'], organizationId: run.organizationId, type: 'pipeline.team_step', title: 'New listing: the bot stopped', body: `${f.title}: ${(e as Error).message.split('\n')[0].slice(0, 200)}. Screenshots in Admin → Portal bot.` }).catch(() => undefined);
    } finally { await close?.(); }
  }

  /** Approved: open the draft, make sure nothing mandatory is blank, Send to QC, read Flipkart's answer. */
  private async sendToQc(id: string, approver: AuthUser | null) {
    if ((await this.db.portalRun.findUnique({ where: { id }, select: { status: true } }))?.status === 'REJECTED') return;
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } });
    const input = run.input as unknown as RunState;
    const shots = ((run.shots as { step: string; png: string }[] | null) ?? []);
    let close: (() => Promise<void>) | undefined;
    let current: Page | undefined;
    try {
      if (!input.draftUrl) throw new Error('No Flipkart draft saved for this run');
      const opened = await this.bot.openPage('ops-flipkart', run.organizationId, 'NEW_LISTING', { keepAssets: true });
      close = opened.close;
      const page = opened.holder.page; current = page;
      await this.bot.flipkartLogin(page, run.organizationId);
      await page.goto(input.draftUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await page.locator('button[id$="tab_selling_info"]').first().waitFor({ timeout: 45_000 });
      await page.waitForTimeout(4000);
      await this.bot.dismissPopups(page);
      const blank: string[] = [];
      for (const tab of FK_TABS) { await openTab(page, tab); for (const r of await readRows(page, tab)) if (r.required && !r.value) blank.push(r.label); }
      if (blank.length) throw new Error(`Mandatory fields are blank in the Flipkart draft: ${blank.join(', ')}`);
      // Send to QC stays disabled until the title is generated on some verticals (seen 14 Dec 2026): generate it, then
      // re-check; if still disabled, read Flipkart's own hint (the ⓘ next to the button) instead of a bare timeout.
      const qcBtn = page.getByRole('button', { name: /send to qc/i }).first();
      await openTab(page, 'tab_product_images').catch(() => undefined); await page.waitForTimeout(2000);
      if (await qcBtn.isDisabled().catch(() => false)) {
        const gen = page.getByRole('button', { name: /generate title/i }).first();
        if (await gen.isEnabled().catch(() => false)) { await gen.click({ timeout: 10_000 }).catch(() => undefined); await page.waitForTimeout(6000); }
        for (const tab of FK_TABS) { await openTab(page, tab).catch(() => undefined); await page.waitForTimeout(800); }
        // Owner, 14 Dec 2026: Send to QC opens as soon as the Image addition tab is opened (the page re-checks then).
        await openTab(page, 'tab_product_images').catch(() => undefined);
        for (let i = 0; i < 6 && await qcBtn.isDisabled().catch(() => false); i++) await page.waitForTimeout(2000);
      }
      // Owner, 15 Dec 2026: still grey -> Save & Go Back, open Listings in Progress, Continue on this SKU, then Send to QC.
      if (await qcBtn.isDisabled().catch(() => false) && input.sku) {
        await page.getByRole('button', { name: /save & go back/i }).first().click({ timeout: 15_000 }).catch(() => undefined);
        await page.waitForTimeout(5000);
        await page.goto('https://seller.flipkart.com/index.html#dashboard/listingsInProgress', { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await page.waitForTimeout(8000); await this.bot.dismissPopups(page);
        const search = page.getByPlaceholder(/search by sku id/i).first();
        if (await search.isVisible().catch(() => false)) { await search.fill(input.sku); await search.press('Enter'); await page.waitForTimeout(5000); }
        const row = page.locator(`xpath=//span[normalize-space()=${JSON.stringify(input.sku)}]/ancestor::div[.//button[normalize-space()='Continue']][1]`).first();
        await row.getByRole('button', { name: /^continue$/i }).first().click({ timeout: 20_000 });
        await page.locator('button[id$="tab_selling_info"]').first().waitFor({ timeout: 45_000 });
        await page.waitForTimeout(4000); await this.bot.dismissPopups(page);
        if (/addListings\/single/.test(page.url())) input.draftUrl = page.url();
        await openTab(page, 'tab_product_images').catch(() => undefined);
        for (let i = 0; i < 8 && await qcBtn.isDisabled().catch(() => false); i++) await page.waitForTimeout(2000);
        const png2 = await page.screenshot({ type: 'png' }).catch(() => null);
        if (png2) shots.push({ step: 'Reopened from Listings in Progress', png: png2.toString('base64') });
      }
      if (await qcBtn.isDisabled().catch(() => false)) {
        await page.locator('button:has-text("Send to QC")').first().locator('xpath=preceding-sibling::*[1]').hover().catch(() => undefined);
        await page.waitForTimeout(1500);
        const hint = (await page.locator('[role=tooltip], .tooltip, [class*="ooltip"]').allInnerTexts().catch(() => [])).join(' ').replace(/\s+/g, ' ').trim();
        const title = (await page.getByText('Product Title will be shown here').count().catch(() => 0)) ? 'product title not generated' : '';
        throw new Error(`Flipkart keeps Send to QC disabled. ${hint ? `Flipkart says: ${hint.slice(0, 300)}` : 'No reason shown'}${title ? `; ${title}` : ''}.`);
      }
      await qcBtn.click({ timeout: 15_000 });
      await page.waitForTimeout(6000);
      // A confirmation dialog, if Flipkart shows one.
      const confirm = page.getByRole('button', { name: /^(confirm|yes|submit|send)$/i }).first();
      if (await confirm.isVisible().catch(() => false)) { await confirm.click().catch(() => undefined); await page.waitForTimeout(5000); }
      const png = await page.screenshot({ type: 'png' }).catch(() => null);
      if (png) shots.push({ step: 'After Send to QC', png: png.toString('base64') });
      const text = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
      const errors = await fieldErrors(page).catch(() => [] as string[]);
      const ok = /sent (for|to) qc|submitted (for|to) qc|successfully|in progress|qc (in progress|pending)/i.test(text) || !/addListings\/single/.test(page.url());
      if (!ok || errors.length) throw new Error(`Send to QC was not confirmed by Flipkart${errors.length ? `: ${errors.slice(0, 5).join('; ')}` : ''}; check the screenshot`);
      const listingRef = `SKU ${(run.input as { sku?: string }).sku ?? ''} / Flipkart request ${input.fkRequestId ?? ''}`.trim();
      await this.db.portalRun.update({ where: { id }, data: { status: 'SUBMITTED', listingRef, shots: shots as unknown as Prisma.InputJsonValue, error: null } });
      await this.afterSubmit(run, listingRef, approver);
    } catch (e) {
      const png = current ? await current.screenshot({ type: 'png' }).catch(() => null) : null;
      if (png) shots.push({ step: 'Where it stopped', png: png.toString('base64') });
      await this.db.portalRun.update({ where: { id }, data: { status: 'FAILED', error: (e as Error).message.split('\n')[0].slice(0, 500), shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
    } finally { await close?.(); }
  }

  private async afterSubmit(run: { id: string; organizationId: string; requestId: string | null }, listingRef: string, approver: AuthUser | null) {
    const orgId = run.organizationId;
    await this.db.task.updateMany({ where: { organizationId: orgId, requestId: run.requestId, status: { in: ['NEW', 'QUEUED', 'IN_PROGRESS', 'AWAITING_INFORMATION'] } }, data: { status: 'UNDER_MARKETPLACE_REVIEW', evidence: { summary: `New listing sent to Flipkart QC by the portal bot (run ${run.id})`, marketplaceRef: listingRef } } });
    if (run.requestId) await this.db.serviceRequest.updateMany({ where: { id: run.requestId, organizationId: orgId }, data: { status: 'UNDER_MARKETPLACE_REVIEW' } });
    await this.audit.log({ actor: approver ?? undefined, action: 'portal_bot.new_listing_sent_to_qc', entity: 'PortalRun', entityId: run.id, organizationId: orgId, after: { listingRef } });
    const pr = await this.db.pipelineRun.findFirst({ where: { organizationId: orgId, pipeline: 'NEW_LISTING', branch: 'FLIPKART_LISTING', status: 'ACTIVE' }, orderBy: { createdAt: 'desc' } });
    if (pr && stepsOf('NEW_LISTING', 'FLIPKART_LISTING')[pr.stepIndex]?.key === 'create') await this.pipelines.teamAdvance(approver, orgId, pr.id, { fields: { listing_ref: listingRef } }).catch((e) => this.log.warn(`pipeline advance: ${(e as Error).message}`));
    for (const l of this.pipelines.clientTurnListeners) await l(orgId, `The Flipkart new listing (${listingRef}) has been created and sent to Flipkart for quality check (QC). Tell the client it is with Flipkart's QC now and you will confirm when Flipkart makes it live. Do not say it is live yet.`).catch(() => undefined);
  }

  /** The owner pressed Send to QC by hand on the bot's draft: record it so the QC tracker follows it. */
  async sentByHand(user: AuthUser, runId: string) {
    const run = await this.db.portalRun.findUnique({ where: { id: runId } });
    if (!run || run.kind !== 'FLIPKART_NEW_LISTING') throw new NotFoundException('Run not found');
    const input = run.input as unknown as RunState;
    await this.db.portalRun.update({ where: { id: runId }, data: { status: 'SUBMITTED', error: null, approvedById: user.id } });
    await this.afterSubmit(run, input.sku, user);
    return { id: runId, status: 'SUBMITTED' };
  }

  /** The client is asked on the Listings page (their request → "Information needed"); the manager points them there. */
  private async askClient(orgId: string, title: string, questions: Question[], requestId?: string) {
    const list = questions.slice(0, 12).map((q) => `${q.label} (${q.why})`).join('; ');
    // Owner, 14 Dec 2026: a listing SOLLUNA filled from the private chat asks SOLLUNA (private chat), never the client.
    const form = requestId ? await this.db.catalogForm.findFirst({ where: { requestId }, orderBy: { createdAt: 'desc' }, select: { createdById: true } }) : null;
    const author = form ? await this.db.user.findUnique({ where: { id: form.createdById }, select: { type: true } }) : null;
    if (author && author.type !== 'CUSTOMER') {
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `New Flipkart listing "${title}" needs: ${questions.slice(0, 12).map((q) => `${q.label}${q.options?.length ? ` [${q.options.slice(0, 8).join(' / ')}]` : ''}${q.unit ? ` (${q.unit})` : ''}: ${q.why}`).join('; ')}. Reply here with the values (leave an optional one blank by saying so); the bot then continues.` } });
      return;
    }
    await this.agent.enqueue(orgId, `The Flipkart new listing "${title}" needs a few details from the client before it can be sent to Flipkart: ${list}. Ask the client to open Listings & Mapping → "Your listing & mapping requests" → this request → "Information needed", fill these fields and press Send. Keep it short and friendly; do not list technical reasons.`);
  }

  /** Top keywords the team pasted in the pipeline's keywords step, if any (used for Flipkart's Search Keywords). */
  private async pipelineKeywords(orgId: string, requestId?: string | null) {
    const own = requestId ? ((await this.db.serviceRequest.findUnique({ where: { id: requestId }, select: { details: true } }))?.details as { keywords?: string } | null)?.keywords : undefined;
    if (own) return own.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean).slice(0, 30).join(', ');
    const pr = await this.db.pipelineRun.findFirst({ where: { organizationId: orgId, pipeline: 'NEW_LISTING', branch: 'FLIPKART_LISTING' }, orderBy: { createdAt: 'desc' } });
    const kw = (pr?.data as Record<string, string> | null)?.keywords;
    return kw && !/^no keyword/i.test(kw) ? kw.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean).slice(0, 30).join(', ') : '';
  }

  private async saveState(id: string, input: RunState) { await this.db.portalRun.update({ where: { id }, data: { input: input as unknown as Prisma.InputJsonValue } }); }

  async logCost(orgId: string, runId: string, usage: { input_tokens: number; output_tokens: number }, note: string) {
    const cost = usage.input_tokens * PRICE.input + usage.output_tokens * PRICE.output;
    await this.db.agentRun.create({ data: { organizationId: orgId, status: 'DONE', model: AGENT_MODEL, inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, costMicroUsd: Math.round(cost), note, finishedAt: new Date(), trace: { kind: 'listing_details', runId } } }).catch(() => undefined);
  }

  /** WebP (or any image the browser can draw) → JPG, using the bot's own browser (no image library needed). */
  private async toJpeg(page: Page, buf: Buffer, mime: string) {
    const b64 = await page.evaluate(async ({ data, mime }) => {
      const bin = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      const bmp = await createImageBitmap(new Blob([bin], { type: mime }));
      const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
      const ctx = c.getContext('2d')!; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(bmp, 0, 0);
      return c.toDataURL('image/jpeg', 0.92).split(',')[1];
    }, { data: buf.toString('base64'), mime });
    return Buffer.from(b64, 'base64');
  }

  /** Flipkart's suggestions for a search term (full paths). Short terms only; a slow or failed search gives none. */
  private async suggest(page: Page, term: string) {
    const box = page.locator('input[placeholder^="Enter Product Name"]').first();
    // Tutorial popups ("Learn To Do Single Listing") open a moment late on a fresh profile: close and retry once.
    for (let i = 0; ; i++) {
      await this.bot.dismissPopups(page);
      const ok = await box.click({ timeout: 8_000 }).then(() => true).catch(() => false);
      if (ok) break;
      if (i === 3) await box.click({ timeout: 15_000 }); // throws with the real reason
      await page.waitForTimeout(2000);
    }
    const t = term.slice(0, 40).trim();
    try {
      await box.fill(t.slice(0, -1), { timeout: 10_000 });
      await box.pressSequentially(t.slice(-1), { delay: 30, timeout: 10_000 }); // the last key opens the suggestions
    } catch { return []; }
    await page.waitForTimeout(2500);
    return (await page.locator('.typeAheadItemContainer li').allInnerTexts().catch(() => [])).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
  }

  /** Short search words from the product name: the part before the first comma, without the brand, at most 3 words. */
  private titleTerms(title: string, brand: string) {
    const skip = new Set([...norm(brand).split(' '), 'pack', 'of', 'and', 'with', 'for', 'the', 'new']);
    const words = norm(title.split(',')[0]).split(' ').filter((w) => w.length > 2 && !skip.has(w) && !/^\d/.test(w));
    return [...new Set([words.slice(-2).join(' '), words.slice(-3).join(' ')].filter(Boolean))];
  }

  async chooseVertical(page: Page, f: { vertical: string; title: string; description: string; orgId: string; brand?: string }, runId?: string): Promise<VerticalChoice> {
    await page.goto(SINGLE, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.locator('input[placeholder^="Enter Product Name"]').first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(1500);
    await this.bot.dismissPopups(page);
    const found = new Map<string, string>(); // path → term that shows it
    const add = (term: string, list: string[]) => { for (const p of list) if (!found.has(p)) found.set(p, term); };
    add(f.vertical, await this.suggest(page, f.vertical));
    let path = [...found.keys()].find((p) => same(last(p), f.vertical));
    let source: VerticalChoice['source'] = 'exact';
    let reason = 'same name as the client wrote';
    if (!path) {
      // Not Flipkart's exact name: more candidates from the product name and the vertical's single words, then Haiku picks.
      const words = norm(f.vertical).split(' ').filter((w) => w.length > 2);
      for (const term of [...this.titleTerms(f.title, f.brand ?? ''), ...words].filter(Boolean).slice(0, 5)) add(term, await this.suggest(page, term));
      const candidates = [...found.keys()].slice(0, 60);
      if (!candidates.length) throw new Error(`Flipkart shows no vertical for “${f.vertical}” or the product name; the team must pick it`);
      const pick = await this.nearest(f, candidates, runId);
      if (!pick) throw new Error(`No suitable Flipkart vertical for “${f.vertical}” among: ${candidates.slice(0, 10).join(' | ')}`);
      path = pick.path; source = 'nearest'; reason = pick.reason;
    }
    // Select it: show the suggestion again and click that exact line, then Flipkart offers "Select Brand".
    await this.suggest(page, found.get(path)!);
    await page.locator('.typeAheadItemContainer li', { hasText: path }).filter({ hasText: new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).first().click({ timeout: 10_000 });
    await page.getByRole('button', { name: /select brand/i }).first().waitFor({ timeout: 20_000 });
    return { path, source, reason, candidates: [...found.keys()] };
  }

  /** Select Brand → Enter Brand Name → Check Brand → read Flipkart's answer box. */
  async checkBrand(page: Page, brand: string): Promise<BrandCheck> {
    await this.bot.dismissPopups(page);
    await page.getByRole('button', { name: /select brand/i }).first().click({ timeout: 15_000 });
    const box = page.locator('input[placeholder="Enter Brand Name"]').first();
    await box.waitFor({ timeout: 30_000 });
    await box.click(); await box.fill(''); await box.pressSequentially(brand, { delay: 40 });
    await page.getByRole('button', { name: /check brand/i }).first().click({ timeout: 10_000 });
    await page.waitForTimeout(4500);
    const text = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
    const grab = (head: string) => { const i = text.indexOf(head); return i < 0 ? '' : text.slice(i, i + 260).replace(/(Continue with|Check again with|OR Select a Brand).*$/, '').trim(); };
    if (/Gated brand/i.test(text)) return { status: 'GATED', message: grab('Gated brand') };
    if (/Popular brand name caution/i.test(text)) return { status: 'SIMILAR', message: grab('Popular brand name caution'), similarTo: /matches an existing popular brand (.+?) and requires/i.exec(text)?.[1] };
    if (/Not accepting currently/i.test(text)) return { status: 'NOT_ACCEPTED', message: grab('Not accepting currently') };
    // Learned 29 Nov 2026 (Pidilite): "You can start selling under this brand" + "Create new listing".
    if (/You can start selling under this brand/i.test(text)) return { status: 'OK', message: 'You can start selling under this brand' };
    return { status: 'UNKNOWN', message: `Flipkart's answer was not recognised: ${text.slice(text.indexOf('Check for the Brand'), text.indexOf('Check for the Brand') + 200)}` };
  }

  /** The manager tells the client what Flipkart said about the brand (owner's wording, 28 Nov 2026). */
  async tellBrandIssue(orgId: string, brand: string, b: BrandCheck) {
    const what = b.status === 'GATED'
      ? `Flipkart says the brand "${brand}" is a gated brand: it needs Flipkart's brand approval before listing. Ask the client to check the brand's spelling and full name first; if the name is correct, brand approval is needed: offer to start it (start_pipeline BRAND_APPROVAL, FLIPKART).`
      : b.status === 'SIMILAR'
        ? `Flipkart says the brand "${brand}" closely matches another popular brand${b.similarTo ? ` (${b.similarTo})` : ''} and needs verification. Ask the client whether the spelling / full name is right. If their brand really is "${brand}", Flipkart verifies it through brand approval: offer to start it (start_pipeline BRAND_APPROVAL, FLIPKART).`
        : `Flipkart is not accepting new listings for the brand "${brand}" right now. Tell the client simply; check that the brand name is their real full brand name.`;
    await this.agent.enqueue(orgId, `New listing stopped at the brand step. ${what}`);
  }

  /** Haiku chooses one of Flipkart's own paths (by number), or none. */
  private async nearest(f: { vertical: string; title: string; description: string; orgId: string }, candidates: string[], runId?: string) {
    if (!process.env.ANTHROPIC_API_KEY) throw new BadRequestException('ANTHROPIC_API_KEY is not set; the vertical cannot be chosen automatically');
    const list = candidates.map((c, i) => `${i + 1}. ${c}`).join('\n');
    const res = await new Anthropic().messages.create({
      model: AGENT_MODEL, max_tokens: 2000, output_config: { effort: 'low' },
      system: 'You pick the Flipkart category (vertical) for a product. Choose ONLY from the numbered list. Pick the closest category even if it is broader or narrower than the seller words; reply 0 only if no category is about this kind of product at all. Reply exactly, plain text, no markdown: <number> | <short reason>.',
      messages: [{ role: 'user', content: `Seller's category: ${f.vertical}\nProduct name: ${f.title}\nDescription: ${f.description.slice(0, 1500)}\n\nFlipkart verticals:\n${list}` }],
    });
    const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join(' ').trim();
    const cost = res.usage.input_tokens * PRICE.input + res.usage.output_tokens * PRICE.output;
    await this.db.agentRun.create({ data: { organizationId: f.orgId, status: 'DONE', model: AGENT_MODEL, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens, costMicroUsd: Math.round(cost), note: 'listing vertical', finishedAt: new Date(), trace: { kind: 'listing_vertical', runId: runId ?? null, answer: text.slice(0, 300) } } });
    // The first number in the reply is the choice ("2 | reason", "**2** — reason", "Answer: 2 | …").
    const m = /(\d+)\s*\**\s*[|:\-—]?\s*([\s\S]*)$/.exec(text.replace(/\*\*/g, ''));
    const n = m ? Number(m[1]) : 0;
    if (!n || n > candidates.length) { this.log.warn(`vertical: no pick in "${text.slice(0, 200)}"`); return null; }
    return { path: candidates[n - 1], reason: (m![2] || 'closest match').trim().slice(0, 200) };
  }
}
