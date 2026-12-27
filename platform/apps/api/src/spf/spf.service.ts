import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Prisma, type SpfClaim } from '@prisma/client';
import type { Locator, Page, Request, Response, Route } from 'playwright-core';
import { z } from 'zod';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { AccessService } from '../common/access.service';
import { EntitlementsService } from '../features/entitlements.service';
import { parse } from '../common/zod';
import type { AuthUser } from '../auth/auth.types';
import { StorageService } from '../documents/storage.service';
import { DispatcherService } from '../connectors/dispatcher.service';
import { PortalBotService } from '../portal/portal-bot.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import type { ReturnInfo } from '../stock/stock.service';
import { OTHER_TYPES, claimChoices, type SpfIssue } from './spf-texts';
import { pace } from '../common/pace';

/**
 * Flipkart SPF claims (owner, 22 Dec 2026). The client presses "SPF claim" on a return, picks Fake / Damaged / Something is
 * missing / Other, uploads the shipping label photo and 3-5 product photos; that submission is the approval, and the bot raises
 * the claim on Seller Hub → Payments → SPF straight away. Status is Flipkart's own: read back after Submit, then at 10 AM and
 * 6 PM IST. A rejected claim is left as it is (owner). SPF_BOT=off stops the bot, SPF_DAILY_MAX limits claims per client per day.
 */
const SPF_URL = 'https://seller.flipkart.com/index.html#dashboard/payments/spf';
const GRAPHQL = 'https://seller.flipkart.com/napi/graphql';
// Seller Hub's own two requests of the SPF page (learned 22 Dec 2026 with the claim held back).
const SEARCH_QUERY = `query Payments_SPF_WEB_getOrderSearch($query: String!) {
  getOrderSearch(query: $query) {
    return_item_list {
      sku title order_item_id order_id return_id claim_type status claim_eligible
      claim_details { claim_id incident_id claim_status claim_amount claim_status_reason __typename }
      tracking_id shipment_status eligible_quantity total_quantity quantity completed_date type reason sub_reason claim_eligible_reason shipment_expectation __typename
    }
    has_more next_page __typename
  }
}`;
const CLAIM_MUTATION = `mutation Payments_SPF_WEB_createclaimV2($order_id: String!, $order_item_id: String!, $return_id: String!, $product_type: String, $issue_type: String, $shipment_expectation: String, $description: String, $attachments: [ClaimAttachment], $quantity_affected: Float) {
  createClaimV2(
    order_id: $order_id
    order_item_id: $order_item_id
    return_id: $return_id
    product_type: $product_type
    issue_type: $issue_type
    shipment_expectation: $shipment_expectation
    description: $description
    attachments: $attachments
    quantity_affected: $quantity_affected
  ) {
    claim_id
    incident_id
    state
    __typename
  }
}`;
const OPEN = ['CONFIRMING', 'PROCESSING', 'SELLER_PENDING'];
const MAX_TRIES = 3;
const MAX_IMAGE = 1_500_000;
const istNow = (d = new Date()) => new Date(d.getTime() + 330 * 60_000);
const istDay = (d = new Date()) => istNow(d).toISOString().slice(0, 10);

const CreateInput = z.object({
  returnId: z.string().min(1).max(60), // our StockMove id
  issue: z.enum(['FAKE', 'DAMAGED', 'MISSING', 'OTHER']),
  otherType: z.enum(OTHER_TYPES).optional(),
  note: z.string().trim().max(600).optional(),
  pieces: z.number().int().min(1).max(999).default(1),
  labelDocumentId: z.string().min(1).max(60),
  photoDocumentIds: z.array(z.string().min(1).max(60)).min(3, 'Add at least 3 product photos').max(5, 'Add at most 5 product photos'),
});

export interface FkReturn { order_item_id: string; order_id: string; return_id: string; tracking_id: string; claim_eligible: boolean; claim_eligible_reason: string | null; shipment_expectation?: string | null; eligible_quantity: number | null; claim_details: { claim_id?: string; incident_id?: string; claim_status?: string } | null }
export interface FkClaim { claim_id: string; incident_id: string | null; status: string; order_id: string; order_item_id: string; return_id: string | null; tracking_id: string | null; sku: string | null; product_details: string | null; approved_amount: number | null; reason_code_display: string | null; seller_requested_quantity: number | null; created_at: string | null; updated_at: string | null }
type File = { name: string; mimeType: string; buffer: Buffer };
/** Check often, stop as soon as it is true: no fixed waits (owner, 22 Dec 2026: a claim in 30 s, at most 1 minute). */
const until = async (ok: () => boolean | Promise<boolean>, ms: number, step = 150) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await ok()) return true; await new Promise((r) => setTimeout(r, step)); } return ok(); };
/** The headers Seller Hub's own page puts on its requests (its request token and location), read from that page. */
const pageHeaders = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).filter(([k]) => /^(content-type|accept|fk-.*|x-.*)$/.test(k)));
type Ask = { url: string; headers: Record<string, string>; body: string };
type RaiseFacts = { organizationId: string; orderId: string; orderItemId: string; returnId: string; tracking: string; issue: SpfIssue; otherType: string | null; note: string | null; pieces: number; units: number; packQty: number; labelDocId: string | null; photoIds: unknown };
/** Flipkart will not take this claim: trying again cannot help. */
class Final extends Error {}

const fkTime = (s: string | null | undefined) => { const d = s ? new Date(`${s.replace(' ', 'T').replace(/\.\d+$/, '')}+05:30`) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };
/** Flipkart's status word → ours. An unknown word (e.g. for "Closed for No Response") is CLOSED only when it says so. */
export const claimStatus = (s: string) => (['PROCESSING', 'SELLER_PENDING', 'APPROVED', 'REJECTED'].includes(s) ? s : /CLOS|NO_RESPONSE|EXPIRE/i.test(s) ? 'CLOSED' : 'PROCESSING');

@Injectable()
export class SpfService implements OnModuleInit {
  private readonly log = new Logger('SpfBot');
  private readonly busy = new Set<string>();
  private refreshing = false;
  private readonly booted = new Date();
  private readonly headers = new WeakMap<Page, Record<string, string>>();
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly access: AccessService, private readonly ent: EntitlementsService,
    private readonly storage: StorageService, private readonly dispatch: DispatcherService, private readonly bot: PortalBotService, private readonly agent: ManagerAgentService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('spf_claims', async (orgId) => {
      const rows = await this.db.spfClaim.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: 'desc' }, take: 40 });
      if (!rows.length) return 'No SPF claims yet.';
      return rows.map((c) => `${c.orderId} ${c.item || c.sku}: ${c.status}${c.claimId ? ` (claim ID ${c.claimId})` : ''}${c.issue ? `, issue ${c.issue}` : ''}${c.approvedPaise ? `, approved ₹${c.approvedPaise / 100}` : ''}${c.result ? `, Flipkart: ${c.result}` : ''}${c.error ? `, error: ${c.error}` : ''}`).join('\n');
    });
    if (process.env.SPF_BOT === 'off') return;
    pace.every(60_000, () => this.tick().catch((e) => this.log.warn(`spf tick: ${(e as Error).message}`)));
  }

  private async orgFor(user: AuthUser, orgId?: string) {
    const id = user.type === 'CUSTOMER' ? user.organizationId! : orgId;
    if (!id) throw new BadRequestException('organizationId is required');
    await this.access.assertOrg(user, id);
    return id;
  }
  private async included(orgId: string) { return this.ent.check(await this.ent.context(orgId), 'LOW_STOCK_ALERTS').allowed; }

  async list(user: AuthUser, orgIdParam?: string) {
    const orgId = await this.orgFor(user, orgIdParam);
    const rows = await this.db.spfClaim.findMany({ where: { organizationId: orgId }, orderBy: [{ createdAt: 'desc' }], take: 1000 });
    return {
      otherTypes: OTHER_TYPES,
      claims: rows.map((c) => ({
        id: c.id, returnId: c.moveId, orderId: c.orderId, tracking: c.tracking, sku: c.sku, item: c.item, title: c.title, issue: c.issue, otherType: c.otherType, note: c.note, pieces: c.pieces,
        status: c.status, error: c.status === 'FAILED' ? c.error : null, claimId: c.claimId, approved: c.status === 'APPROVED' && c.approvedPaise !== null ? c.approvedPaise / 100 : null, result: c.result,
        labelDocId: c.labelDocId, photoIds: (c.photoIds as string[] | null) ?? [], submittedAt: c.submittedAt, checkedAt: c.checkedAt, updatedAt: c.flipkartAt ?? c.updatedAt, createdAt: c.createdAt,
      })),
    };
  }

  /** Validated facts of one claim: the return is this client's, and so is every photo. */
  private async facts(orgId: string, input: unknown) {
    const d = parse(CreateInput, input);
    const move = await this.db.stockMove.findFirst({ where: { id: d.returnId, organizationId: orgId, kind: 'RETURN_IN' } });
    if (!move) throw new NotFoundException('Return not found');
    const info = (move.returnInfo as unknown as ReturnInfo | null) ?? null;
    const units = Math.max(1, Math.abs(move.units));
    if (d.pieces > units) throw new BadRequestException(`This return has ${units} piece${units > 1 ? 's' : ''}`);
    if (d.issue === 'MISSING' && units < 2) throw new BadRequestException('"Something is missing" is for orders with more than one piece. For an empty packet choose Other.');
    if (d.issue === 'OTHER' && !d.otherType) throw new BadRequestException('For Other, choose the issue from the list');
    const ids = [d.labelDocumentId, ...d.photoDocumentIds];
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Each photo can be used once');
    const docs = await this.db.document.findMany({ where: { id: { in: ids }, organizationId: orgId, deletedAt: null }, select: { id: true, mimeType: true } });
    if (docs.length !== ids.length || docs.some((x) => !x.mimeType.startsWith('image/'))) throw new BadRequestException('Upload the label and product photos as images');
    const orderItemId = move.ref.split(':').pop() ?? '';
    const orderId = info?.orderId || /order (\S+)/.exec(move.note ?? '')?.[1] || '';
    if (!orderItemId || !orderId) throw new BadRequestException('This return has no order ID; please tell your manager in chat');
    return {
      organizationId: orgId, moveId: move.id, orderId, orderItemId, returnId: info?.returnId ?? '', tracking: info?.tracking || /tracking (\S+)/.exec(move.note ?? '')?.[1] || '', sku: move.sku, item: move.item, title: info?.title ?? '',
      issue: d.issue as string, otherType: d.issue === 'OTHER' ? d.otherType! : null, note: d.note || null, pieces: d.pieces, units, packQty: Math.max(1, Math.round(units / Math.max(1, info?.qty ?? 1))),
      labelDocId: d.labelDocumentId, photoIds: d.photoDocumentIds as unknown as Prisma.InputJsonValue,
    };
  }

  async create(user: AuthUser, orgIdParam: string | undefined, input: unknown) {
    const orgId = await this.orgFor(user, orgIdParam);
    if (!(await this.included(orgId))) throw new ForbiddenException('SPF claims are part of the Growth and Premium plans');
    const f = await this.facts(orgId, input);
    const before = await this.db.spfClaim.findFirst({ where: { organizationId: orgId, OR: [{ moveId: f.moveId }, { orderItemId: f.orderItemId, ...(f.returnId ? { returnId: f.returnId } : {}) }] } });
    // Only a claim that never reached Flipkart can be sent again.
    if (before && (before.status !== 'FAILED' || before.claimId || before.submittedAt)) throw new ConflictException('An SPF claim already exists for this return');
    const fresh = { ...f, status: 'QUEUED', attempts: 0, nextAt: null, error: null, createdById: user.id };
    let row: SpfClaim;
    try {
      row = before ? await this.db.spfClaim.update({ where: { id: before.id }, data: fresh }) : await this.db.spfClaim.create({ data: fresh });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw new ConflictException('An SPF claim already exists for this return');
      throw e;
    }
    // The client's submission is the approval for this one claim (who and when are recorded).
    await this.audit.log({ actor: user, action: 'spf.claim_requested', entity: 'SpfClaim', entityId: row.id, organizationId: orgId, after: { orderId: f.orderId, issue: f.issue, pieces: f.pieces, photos: (f.photoIds as unknown as string[]).length } });
    if (process.env.SPF_BOT !== 'off') void this.work(orgId).catch((e) => this.log.warn(`spf ${orgId}: ${(e as Error).message}`));
    return { id: row.id, status: row.status };
  }

  /** Staff: fill the whole form and stop before Submit Claim. Nothing is saved as a claim. */
  async dryRun(user: AuthUser, orgId: string, input: unknown) {
    await this.orgFor(user, orgId);
    const f = await this.facts(orgId, input);
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: 'FLIPKART_SPF', status: 'RUNNING', input: { dry: true, orderId: f.orderId, issue: f.issue } } });
    void this.inBrowser(orgId, (page) => this.raise(page, { ...f, issue: f.issue as SpfIssue }, false, run.id).then(() => undefined))
      .catch((e) => this.db.portalRun.updateMany({ where: { id: run.id, status: 'RUNNING' }, data: { status: 'FAILED', error: (e as Error).message.slice(0, 1500) } }));
    return { runId: run.id };
  }

  async refreshNow(user: AuthUser, orgId: string) {
    await this.orgFor(user, orgId);
    return { claims: await this.refresh(orgId, `manual-${Date.now()}`) };
  }

  // ───────── Schedule ─────────

  private async tick(now = new Date()) {
    if (!this.bot.configured) return;
    // A server restart leaves a claim RUNNING: before Submit it is tried again; after Submit it is only looked up, never sent twice.
    // A claim untouched since before this server started belonged to the old one, which is gone 90 seconds later.
    const up = now.getTime() - this.booted.getTime();
    const stale = up > 90_000 && up < 15 * 60_000 ? this.booted : new Date(now.getTime() - 15 * 60_000);
    await this.db.spfClaim.updateMany({ where: { status: 'RUNNING', updatedAt: { lt: stale }, submittedAt: null }, data: { status: 'QUEUED' } });
    await this.db.spfClaim.updateMany({ where: { status: 'RUNNING', updatedAt: { lt: stale }, submittedAt: { not: null } }, data: { status: 'CONFIRMING' } });
    const due = await this.db.spfClaim.findMany({ where: { status: 'QUEUED', OR: [{ nextAt: null }, { nextAt: { lte: now } }] }, distinct: ['organizationId'], select: { organizationId: true } });
    for (const { organizationId } of due) void this.work(organizationId).catch((e) => this.log.warn(`spf ${organizationId}: ${(e as Error).message}`));
    // Sent a day ago and Flipkart's own list still has no such claim: it did not go through, and the client may send it again.
    const gone = await this.db.spfClaim.findMany({ where: { status: 'CONFIRMING', submittedAt: { lt: new Date(now.getTime() - 24 * 3_600_000) }, checkedAt: { not: null } } });
    for (const c of gone) {
      await this.db.spfClaim.update({ where: { id: c.id }, data: { status: 'FAILED', submittedAt: null, error: 'Flipkart does not show this claim. Please send it again.' } });
      await this.alert(c.organizationId, `SPF claim for ${c.orderId}: Flipkart shows no such claim after 24 hours. It can be sent again from Returns & SPF.`);
    }
    // A claim sent without a claim ID on screen: look it up every 30 minutes.
    const h = istNow(now).getUTCHours();
    const confirming = await this.db.spfClaim.findMany({ where: { status: 'CONFIRMING', OR: [{ checkedAt: null }, { checkedAt: { lt: new Date(now.getTime() - 30 * 60_000) } }], submittedAt: { lt: new Date(now.getTime() - 5 * 60_000) } }, distinct: ['organizationId'], select: { organizationId: true } });
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const orgs = new Map<string, string>(confirming.map((x) => [x.organizationId, `confirm-${Date.now()}`]));
      // Owner, 22 Dec 2026: 5 minutes after a claim is raised its result is read once; still processing → 10 AM and 6 PM.
      const early = { status: 'PROCESSING', nextAt: { lte: now } };
      for (const x of await this.db.spfClaim.findMany({ where: early, distinct: ['organizationId'], select: { organizationId: true } })) if (!orgs.has(x.organizationId)) orgs.set(x.organizationId, `after5-${now.getTime()}`);
      await this.db.spfClaim.updateMany({ where: early, data: { nextAt: null } });
      if (h === 10 || h === 18) {
        const open = await this.db.spfClaim.findMany({ where: { status: { in: OPEN } }, distinct: ['organizationId'], select: { organizationId: true } });
        // Once a day every client with return tracking: claims raised by hand on Seller Hub are shown too.
        const tracked = h === 18 ? await this.db.stockItem.findMany({ where: { openingSetAt: { not: null } }, distinct: ['organizationId'], select: { organizationId: true } }) : [];
        for (const x of [...open, ...tracked]) if (!orgs.has(x.organizationId)) orgs.set(x.organizationId, `${istDay(now)}-${h}`);
      }
      for (const [orgId, slot] of orgs) {
        if (!(await this.included(orgId))) continue;
        const tries = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: 'FLIPKART_SPF_STATUS', input: { path: ['slot'], equals: slot } }, select: { status: true, createdAt: true }, orderBy: { createdAt: 'desc' } });
        if (tries.some((t) => t.status !== 'FAILED') || tries.length >= 2 || (tries[0] && now.getTime() - tries[0].createdAt.getTime() < 20 * 60_000)) continue;
        await this.refresh(orgId, slot).catch((e) => this.log.warn(`spf status ${orgId}: ${(e as Error).message}`));
      }
    } finally { this.refreshing = false; }
  }

  private async inBrowser<T>(orgId: string, fn: (page: Page) => Promise<T>): Promise<T> {
    const t0 = Date.now();
    const opened = await this.bot.openPage('ops-flipkart', orgId, 'SPF');
    this.log.log(`spf browser open ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    const page = opened.holder.page;
    page.on('request', (q) => { if (q.url().includes('/napi/graphql') && q.headers()['fk-csrf-token']) this.headers.set(page, pageHeaders(q.headers())); });
    try {
      await this.bot.flipkartAt(opened.holder.page, orgId, SPF_URL);
      this.log.log(`spf signed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return await fn(opened.holder.page);
    } finally { await opened.close(); }
  }

  /** Every waiting claim of one client, in one browser and one login (at most 9 minutes; the rest goes on the next minute). */
  private async work(orgId: string) {
    if (!this.bot.configured || this.busy.has(orgId)) return;
    this.busy.add(orgId);
    try {
      const next = () => this.db.spfClaim.findFirst({ where: { organizationId: orgId, status: 'QUEUED', OR: [{ nextAt: null }, { nextAt: { lte: new Date() } }] }, orderBy: { createdAt: 'asc' } });
      const first = await next();
      if (!first) return;
      const dayStart = new Date(`${istDay()}T00:00:00+05:30`);
      const max = Number(process.env.SPF_DAILY_MAX ?? 40);
      const sentToday = () => this.db.spfClaim.count({ where: { organizationId: orgId, submittedAt: { gte: dayStart } } });
      if (await sentToday() >= max) {
        await this.db.spfClaim.updateMany({ where: { organizationId: orgId, status: 'QUEUED' }, data: { nextAt: new Date(dayStart.getTime() + 86_400_000 + 8 * 3_600_000) } });
        await this.alert(orgId, `SPF claims: today's limit of ${max} is reached; the remaining ones go out tomorrow from 8 AM.`);
        return;
      }
      const started = Date.now();
      try {
        await this.inBrowser(orgId, async (page) => {
          let first = true;
          for (let c = await next(); c && Date.now() - started < 9 * 60_000 && await sentToday() < max; c = await next()) { await this.one(page, c, first); first = false; }
        });
      } catch (e) {
        // Login or browser trouble: every waiting claim keeps its place and is tried again later.
        const msg = (e as Error).message.split('\n')[0].slice(0, 500);
        // All of them wait: a new login every minute would look like an attack to Flipkart.
        for (const c of await this.db.spfClaim.findMany({ where: { organizationId: orgId, status: 'QUEUED' } })) await this.failed(c, msg, false);
      }
    } finally { this.busy.delete(orgId); }
  }

  private async one(page: Page, c: SpfClaim, first: boolean) {
    const took = await this.db.spfClaim.updateMany({ where: { id: c.id, status: 'QUEUED' }, data: { status: 'RUNNING' } });
    if (!took.count) return;
    const run = await this.db.portalRun.create({ data: { organizationId: c.organizationId, kind: 'FLIPKART_SPF', status: 'RUNNING', requestId: c.id, input: { dry: false, orderId: c.orderId, issue: c.issue } } });
    try {
      const got = await this.raise(page, { ...c, issue: c.issue as SpfIssue }, true, run.id, c.id, first);
      if (got.claimId) {
        await this.db.spfClaim.update({ where: { id: c.id }, data: { status: 'PROCESSING', nextAt: new Date(Date.now() + 5 * 60_000), claimId: got.claimId, incidentId: got.incidentId ?? null, submittedAt: got.already ? c.submittedAt : new Date(), checkedAt: new Date(), error: null } });
        await this.dispatch.emit({ type: 'spf.update', organizationId: c.organizationId, title: `SPF claim raised · ${c.item || c.sku}`, body: `Order ${c.orderId}. Flipkart claim ID ${got.claimId}${got.already ? ' (this claim was already on Flipkart)' : ''}. The result will show in Returns & SPF.` });
      } else {
        await this.db.spfClaim.update({ where: { id: c.id }, data: { status: 'CONFIRMING' } });
        await this.alert(c.organizationId, `SPF claim for ${c.orderId}: Submit was pressed but Flipkart has not shown a claim ID yet. It is not sent again; the bot looks it up every 30 minutes.`);
      }
    } catch (e) {
      const now = await this.db.spfClaim.findUniqueOrThrow({ where: { id: c.id } });
      const msg = (e as Error).message.split('\n')[0].slice(0, 700);
      await this.db.portalRun.updateMany({ where: { id: run.id, status: 'RUNNING' }, data: { status: 'FAILED', error: msg } });
      if (now.submittedAt) { // Submit was already pressed: only look it up, never press it twice.
        await this.db.spfClaim.update({ where: { id: c.id }, data: { status: 'CONFIRMING', error: msg } });
        await this.alert(c.organizationId, `SPF claim for ${c.orderId}: Submit was pressed, then: ${msg}. The bot looks up the result; it is not sent again.`);
      } else await this.failed(now, msg, e instanceof Final);
    }
  }

  private async failed(c: SpfClaim, msg: string, final: boolean) {
    const attempts = c.attempts + 1;
    if (!final && attempts < MAX_TRIES) {
      await this.db.spfClaim.update({ where: { id: c.id }, data: { status: 'QUEUED', attempts, error: msg, nextAt: new Date(Date.now() + (attempts === 1 ? 10 : 30) * 60_000) } });
      return;
    }
    await this.db.spfClaim.update({ where: { id: c.id }, data: { status: 'FAILED', attempts, error: final ? msg : `The claim could not be raised yet. SOLLUNA has been told and is looking into it.` } });
    await this.alert(c.organizationId, `SPF claim NOT raised for order ${c.orderId} (${c.item || c.sku}, ${c.issue}): ${msg}`);
    if (final) await this.dispatch.emit({ type: 'spf.update', organizationId: c.organizationId, title: `SPF claim not accepted · ${c.item || c.sku}`, body: `Order ${c.orderId}: ${msg}` });
  }

  private async alert(orgId: string, body: string) {
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body } }).catch(() => undefined);
  }

  // ───────── Photos ─────────

  private async image(orgId: string, id: string, name: string): Promise<File> {
    const doc = await this.db.document.findFirst({ where: { id, organizationId: orgId, deletedAt: null } });
    if (!doc) throw new Final('A photo of this claim is no longer available. Please send the claim again with new photos.');
    const src = await this.storage.get(doc.fileKey);
    if (src.length <= MAX_IMAGE && (doc.mimeType === 'image/jpeg' || doc.mimeType === 'image/png')) return { name: `${name}.${doc.mimeType === 'image/png' ? 'png' : 'jpg'}`, mimeType: doc.mimeType, buffer: src };
    // The website already compresses; this is for photos that came in large or as WEBP.
    const { createCanvas, loadImage } = await import('@napi-rs/canvas');
    const img = await loadImage(src).catch(() => { throw new Final('One of the photos could not be opened. Please send the claim again with a JPG or PNG photo.'); });
    let out = src;
    for (const side of [2000, 1600, 1200]) {
      const k = Math.min(1, side / Math.max(img.width, img.height));
      const cv = createCanvas(Math.round(img.width * k), Math.round(img.height * k));
      const g = cv.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height); g.drawImage(img, 0, 0, cv.width, cv.height);
      out = cv.toBuffer('image/jpeg', 82);
      if (out.length <= MAX_IMAGE) break;
    }
    return { name: `${name}.jpg`, mimeType: 'image/jpeg', buffer: out };
  }

  // ───────── Seller Hub ─────────

  /** reload=false: the page the login step just opened is used as it is. */
  private async openSpf(page: Page, reload = true) {
    if (reload || !page.url().includes('payments/spf')) {
      await page.goto('about:blank').catch(() => undefined); // a hash route does not reload by itself
      await page.goto(SPF_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    }
    await page.locator('button:has-text("Raise New Claim")').first().waitFor({ timeout: 45_000 });
  }

  /** A click at the element's own place, like a person: the menu's text does not take a scripted click. */
  private async press(page: Page, l: Locator) {
    await l.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
    const b = await l.boundingBox({ timeout: 10_000 });
    if (!b) throw new Error('A button of the SPF page is not on screen');
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  }

  private async search(page: Page, text: string): Promise<{ list: FkReturn[]; ask: Ask }> {
    let list: FkReturn[] | null = null; let ask: Ask | null = null;
    const on = (r: Response) => {
      if (!r.url().includes('/napi/graphql') || !(r.request().postData() ?? '').includes('getOrderSearch')) return;
      const q = r.request();
      ask = { url: q.url(), body: q.postData() ?? '', headers: pageHeaders(q.headers()) };
      void r.json().then((j) => { list = (j?.data?.getOrderSearch?.return_item_list ?? []) as FkReturn[]; }, () => undefined);
    };
    page.on('response', on);
    try {
      const option = page.locator('text="Issue(s) with a received return packet" >> visible=true').last();
      const box = page.locator('input[placeholder^="Eg."]').last();
      // Quick tries first: the page may still be settling, or a pop-up may lie on top.
      let open = false;
      for (let i = 0; i < 6 && !open; i++) {
        if (i > 0) await this.bot.dismissPopups(page);
        if (!(await option.isVisible().catch(() => false))) await page.locator('button:has-text("Raise New Claim")').first().click({ timeout: 5000 }).catch(() => undefined);
        if (!(await option.waitFor({ timeout: 2500 }).then(() => true, () => false))) continue;
        await page.waitForTimeout(250); // the menu slides in
        await this.press(page, option).catch(() => undefined);
        open = await box.waitFor({ timeout: 3000 }).then(() => true, () => false);
      }
      if (!open) throw new Error('The return search of the SPF page did not open');
      await box.fill(text);
      await box.press('Enter');
      if (!(await until(() => list !== null, 25_000))) throw new Error('Flipkart did not answer the return search');
      return { list: list!, ask: ask! };
    } finally { page.off('response', on); }
  }

  /** The same search again, asked from inside the page: reads the claim ID without opening the page a second time. */
  private async again(page: Page, ask: Ask): Promise<FkReturn[]> {
    const t = await page.evaluate(async (a) => { const r = await fetch(a.url, { method: 'POST', credentials: 'include', headers: a.headers, body: a.body }); return r.ok ? r.text() : ''; }, ask);
    return t ? ((JSON.parse(t)?.data?.getOrderSearch?.return_item_list ?? []) as FkReturn[]) : [];
  }

  private async choose(page: Page, nth: number, option: string) {
    await page.locator('.Select-control').nth(nth).click({ timeout: 10_000 });
    const opt = page.locator('.Select-menu-outer .Select-option').filter({ has: page.locator(`text="${option}"`) }).first();
    if (!(await opt.waitFor({ timeout: 5000 }).then(() => true, () => false))) {
      const offered = await page.locator('.Select-menu-outer .Select-option').allInnerTexts().catch(() => []);
      throw new Error(`Flipkart does not offer "${option}" (offered: ${offered.join(' | ').slice(0, 400)})`);
    }
    await opt.click({ timeout: 10_000 });
    let shown = '';
    await until(async () => { shown = (await page.locator('.Select-control').nth(nth).innerText().catch(() => '')).trim(); return shown.includes(option); }, 2000);
    if (!shown.includes(option)) throw new Error(`"${option}" was not selected (the form shows "${shown.slice(0, 80)}")`);
  }

  /**
   * The quick way (owner, 22 Dec 2026: 30 seconds, at most a minute). Seller Hub's SPF page finds the return, sends each photo and raises
   * the claim with one request each; the bot makes the same requests from inside that page instead of clicking through the form.
   * Anything that goes wrong before the claim request falls back to the form; after it nothing is ever sent again.
   */
  private async raise(page: Page, c: RaiseFacts, submit: boolean, runId: string, claimRow?: string, first = true): Promise<{ claimId?: string; incidentId?: string; already?: boolean }> {
    if (process.env.SPF_DIRECT === 'off') return this.raiseOnPage(page, c, submit, runId, claimRow, first);
    const filled: { field: string; value: string }[] = [];
    const t0 = Date.now(); const laps: string[] = []; const lap = (k: string) => { laps.push(`${k} ${((Date.now() - t0) / 1000).toFixed(1)}`); };
    const save = (data: Prisma.PortalRunUpdateInput) => this.db.portalRun.update({ where: { id: runId }, data: { ...data, filled: [...filled, { field: 'Seconds', value: laps.join(' · ') }] as unknown as Prisma.InputJsonValue } }).catch((e: Error) => { this.log.warn(`spf run ${runId} not saved: ${e.message.slice(-200)}`); return undefined; });
    let sent = false;
    const watchdog = setTimeout(() => { this.log.warn(`spf ${c.orderId}: no answer after ${laps.at(-1) ?? 'start'}, closing`); void page.context().browser()?.close().catch(() => undefined); }, 120_000);
    try {
      const files = Promise.all([this.image(c.organizationId, c.labelDocId ?? '', 'shipping-label'), ...((c.photoIds as string[]) ?? []).map((id, i) => this.image(c.organizationId, id, `evidence-${i + 1}`))]);
      files.catch(() => undefined); // awaited below
      if (!(await until(() => this.headers.has(page), 20_000))) throw new Error('The SPF page made no request yet');
      const headers = this.headers.get(page)!;
      const ask: Ask = { url: GRAPHQL, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ operationName: 'Payments_SPF_WEB_getOrderSearch', variables: { query: c.tracking || c.orderId }, query: SEARCH_QUERY }) };
      const mine = (r: FkReturn) => r.order_item_id === c.orderItemId && (!c.returnId || !r.return_id || r.return_id === c.returnId);
      const found = (await this.again(page, ask)).find(mine);
      lap('found');
      if (!found) throw new Error(`Flipkart did not find the return ${c.tracking || c.orderId}`);
      if (found.claim_details?.claim_id) {
        await save({ status: 'DONE', listingRef: `SPF claim ${found.claim_details.claim_id} (already there)` });
        return { claimId: found.claim_details.claim_id, incidentId: found.claim_details.incident_id, already: true };
      }
      if (!found.claim_eligible) throw new Final(`Flipkart says this return is not eligible for an SPF claim${found.claim_eligible_reason ? `: ${found.claim_eligible_reason}` : ''}`);
      if (!found.return_id || !found.shipment_expectation) throw new Error('The return is missing a detail the claim needs');
      const pick = claimChoices(c, Math.max(1, found.eligible_quantity ?? 1));
      filled.push({ field: 'Issue area', value: pick.area }, { field: 'Issue type', value: pick.type }, { field: 'Quantity affected', value: String(pick.qty) }, { field: 'Issue description', value: pick.text });

      const photos = await files;
      const { 'content-type': _json, ...plain } = headers; // the browser writes the upload's own content type
      const urls = await page.evaluate(async (a) => Promise.all(a.photos.map(async (f) => {
        const bytes = Uint8Array.from(atob(f.data), (x) => x.charCodeAt(0));
        const form = new FormData();
        form.append('file', new File([bytes], f.name, { type: f.type }));
        const r = await fetch('/napi/payments-rest/uploadSpfClaimFile', { method: 'POST', credentials: 'include', headers: a.headers, body: form });
        const t = await r.text();
        try { return r.ok ? String(JSON.parse(t).url ?? '') : ''; } catch { return ''; }
      })), { headers: plain, photos: photos.map((f) => ({ name: f.name, type: f.mimeType, data: f.buffer.toString('base64') })) });
      lap('photos');
      if (urls.length !== photos.length || urls.some((u) => !u.startsWith('/attachments/')) || new Set(urls).size !== urls.length) throw new Error('Flipkart did not take every photo');
      filled.push({ field: 'Shipping label', value: `${Math.round(photos[0].buffer.length / 1024)} KB` }, { field: 'Evidence', value: photos.slice(1).map((p) => `${Math.round(p.buffer.length / 1024)} KB`).join(', ') });
      const variables = {
        order_id: found.order_id, order_item_id: found.order_item_id, return_id: found.return_id, shipment_expectation: found.shipment_expectation, quantity_affected: pick.qty,
        product_type: pick.area, issue_type: pick.type, description: pick.text, attachments: photos.map((f, i) => ({ name: i === 0 ? 'shipping-label' : f.name, path: urls[i] })),
      };
      if (!submit) {
        filled.push({ field: 'Claim request', value: JSON.stringify(variables) });
        await save({ status: 'DONE', listingRef: 'Dry run: stopped before the claim request' });
        return {};
      }

      if (claimRow) await this.db.spfClaim.update({ where: { id: claimRow }, data: { submittedAt: new Date() } }); // recorded first: a crash can never send it twice
      sent = true;
      const answer = await page.evaluate(async (a) => { const r = await fetch(a.url, { method: 'POST', credentials: 'include', headers: a.headers, body: a.body }); return `${r.status} ${(await r.text()).slice(0, 1500)}`; },
        { url: GRAPHQL, headers: { ...headers, 'content-type': 'application/json', operation: 'mutation', 'operation-name': 'Payments_SPF_WEB_createclaimV2' }, body: JSON.stringify({ operationName: 'Payments_SPF_WEB_createclaimV2', variables, query: CLAIM_MUTATION }) });
      lap('sent');
      filled.push({ field: 'Flipkart answer', value: answer });
      await this.audit.log({ action: 'spf.claim_submitted', entity: 'SpfClaim', entityId: claimRow ?? runId, organizationId: c.organizationId, after: { orderId: c.orderId, type: pick.type, qty: pick.qty } });
      // The proof is Flipkart's own record: the return now carries a claim ID.
      for (const end = Date.now() + 40_000; Date.now() < end;) {
        const now = (await this.again(page, ask).catch(() => [])).find(mine);
        if (now?.claim_details?.claim_id) {
          lap('claim ID');
          await save({ status: 'SUBMITTED', listingRef: `SPF claim ${now.claim_details.claim_id}` });
          return { claimId: now.claim_details.claim_id, incidentId: now.claim_details.incident_id };
        }
        await page.waitForTimeout(1000);
      }
      await save({ status: 'FAILED', error: `Claim sent, no claim ID seen yet. Flipkart answered: ${answer.slice(0, 300)}` });
      return {};
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 700);
      if (sent || e instanceof Final || page.isClosed()) { await save({ status: 'FAILED', error: msg }); throw e; }
      this.log.warn(`spf ${c.orderId}: quick way stopped (${msg}), using the form`);
      clearTimeout(watchdog);
      return this.raiseOnPage(page, c, submit, runId, claimRow, first);
    } finally { clearTimeout(watchdog); }
  }

  /** The form filled box by box, as a person does: used when the quick way cannot start. */
  private async raiseOnPage(page: Page, c: RaiseFacts, submit: boolean, runId: string, claimRow?: string, first = true): Promise<{ claimId?: string; incidentId?: string; already?: boolean }> {
    const shots: { step: string; png: string }[] = [];
    const filled: { field: string; value: string }[] = [];
    const t0 = Date.now(); const laps: string[] = []; const lap = (k: string) => { laps.push(`${k} ${((Date.now() - t0) / 1000).toFixed(1)}`); this.log.log(`spf ${c.orderId}: ${laps.at(-1)}`); };
    // A browser that stops answering is closed after 3 minutes, so the claim is retried instead of hanging.
    const watchdog = setTimeout(() => { this.log.warn(`spf ${c.orderId}: no progress after ${laps.at(-1) ?? 'start'}, closing`); void page.close().catch(() => undefined); void page.context().browser()?.close().catch(() => undefined); }, 180_000);
    const snap = async (step: string) => { const png = await page.screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
    const save = (data: Prisma.PortalRunUpdateInput) => this.db.portalRun.update({ where: { id: runId }, data: { ...data, filled: [...filled, { field: 'Seconds', value: laps.join(' · ') }] as unknown as Prisma.InputJsonValue, shots: shots as unknown as Prisma.InputJsonValue } }).catch((e: Error) => { this.log.warn(`spf run ${runId} not saved: ${e.message.slice(-200)}`); return undefined; });
    try {
      const loading = Promise.all([this.image(c.organizationId, c.labelDocId ?? '', 'shipping-label'), ...((c.photoIds as string[]) ?? []).map((id, i) => this.image(c.organizationId, id, `evidence-${i + 1}`))]);
      loading.catch(() => undefined); // awaited below
      await this.openSpf(page, first === false);
      lap('page');
      const mine = (r: FkReturn) => r.order_item_id === c.orderItemId && (!c.returnId || !r.return_id || r.return_id === c.returnId);
      const { list, ask } = await this.search(page, c.tracking || c.orderId);
      const found = list.find(mine);
      lap('found');
      if (!found) throw new Error(`Flipkart did not find the return ${c.tracking || c.orderId} on the SPF page`);
      if (found.claim_details?.claim_id) {
        await save({ status: 'DONE', listingRef: `SPF claim ${found.claim_details.claim_id} (already there)` });
        return { claimId: found.claim_details.claim_id, incidentId: found.claim_details.incident_id, already: true };
      }
      if (!found.claim_eligible) throw new Final(`Flipkart says this return is not eligible for an SPF claim${found.claim_eligible_reason ? `: ${found.claim_eligible_reason}` : ''}`);
      const pick = claimChoices(c, Math.max(1, found.eligible_quantity ?? 1));

      // The card of this packet: the smallest block that holds its item ID and its own Proceed button.
      const card = page.locator(`xpath=(//div[contains(., "Item ID: ${c.orderItemId}") and .//input[@name="received-return-selection"] and .//button[contains(., "Proceed to Raise Claim")]])[last()]`);
      await card.waitFor({ timeout: 10_000 });
      const radio = card.locator(`xpath=(.//*[contains(., "Item ID: ${c.orderItemId}") and .//input[@name="received-return-selection"]])[last()]//input[@name="received-return-selection"]`).first();
      await radio.evaluate((e) => (e as HTMLElement).click(), undefined, { timeout: 10_000 });
      await card.locator('button:has-text("Proceed to Raise Claim")').first().click({ timeout: 10_000 });
      const labelInput = page.locator('#received-return-shipping-label-uploader');
      await labelInput.waitFor({ state: 'attached', timeout: 20_000 });
      if (found.tracking_id && !(await page.locator(`text=${found.tracking_id} >> visible=true`).count())) throw new Error('The claim form opened for another packet');
      lap('form');

      // Details first: choosing the area or type may redraw the form.
      await this.choose(page, 0, pick.area);
      await this.choose(page, 1, pick.type);
      filled.push({ field: 'Issue area', value: pick.area }, { field: 'Issue type', value: pick.type });
      for (let q = 1; q < pick.qty; q++) await page.locator('[data-testid="received-return-qty-increment"]').click({ timeout: 5000 });
      const qtyShown = (await page.locator('xpath=//button[@data-testid="received-return-qty-increment"]/preceding-sibling::div[1]').innerText().catch(() => '')).trim();
      if (qtyShown !== String(pick.qty)) throw new Error(`Quantity affected shows "${qtyShown}", wanted ${pick.qty}`);
      const area = page.locator('textarea[placeholder^="Describe the specific issue"]').first();
      const max = Number(await area.getAttribute('maxlength').catch(() => null)) || 0;
      if (max && pick.text.length > max) throw new Error(`Flipkart takes ${max} characters in Issue Description, the text has ${pick.text.length}`);
      await area.fill(pick.text, { timeout: 10_000 });
      if ((await area.inputValue()).trim() !== pick.text.trim()) throw new Error('The issue description was not kept by the form');
      filled.push({ field: 'Quantity affected', value: String(pick.qty) }, { field: 'Issue description', value: pick.text });

      lap('details');
      const [label, ...photos] = await loading;
      const sending = this.sending(page);
      try {
        await this.upload(page, labelInput, [label], 'shipping label');
        lap('label');
        await this.upload(page, page.locator('#received-return-evidence-uploader'), photos, 'evidence');
        if (!(await until(() => sending.open.size === 0, 30_000))) throw new Error('The photos were still uploading to Flipkart after 30 seconds');
      } finally { sending.stop(); }
      lap('photos');
      filled.push({ field: 'Shipping label', value: `${Math.round(label.buffer.length / 1024)} KB` }, { field: 'Evidence', value: photos.map((p) => `${Math.round(p.buffer.length / 1024)} KB`).join(', ') });
      const send = page.locator('[data-testid="received-return-submit-btn"]');
      await send.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
      await snap('Filled, end of the form');
      const readDrawer = () => page.evaluate(() => {
        const el = document.querySelector('#received-return-shipping-label-uploader') ?? document.querySelector('[data-testid^="received-return"]');
        let d: Element | null = el; while (d?.parentElement && !/Submit Claim/.test(d.textContent ?? '')) d = d.parentElement;
        return { text: (d as HTMLElement | null)?.innerText?.slice(0, 3000) ?? '', html: (d?.outerHTML ?? '').replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/ (class|style)="[^"]*"/g, '').replace(/data:image[^"]{100,}/g, 'data:…').slice(0, 9000) };
      }).catch(() => ({ text: '', html: '' }));
      const ready = await until(async () => !(await send.isDisabled().catch(() => true)), 5000);
      const drawer = ready && submit ? { text: '', html: '' } : await readDrawer();
      if (!ready) { filled.push({ field: 'Form', value: drawer.html }); throw new Error(`Flipkart kept Submit Claim disabled: ${drawer.text.replace(/\s+/g, ' ').slice(-300)}`); }
      if (!submit) {
        await save({ status: 'DONE', listingRef: 'Dry run: stopped before Submit Claim' }); return {}; }

      let answer = '';
      const onAnswer = (r: Response) => {
        const q = r.request();
        if (q.method() !== 'POST' || !/mutation|claim/i.test(q.postData() ?? '') || /getSpfClaims|getClaimCounts|getOrderSearch|getSpfConfig|batch-events/.test(`${q.postData() ?? ''}${r.url()}`)) return;
        void r.text().then((t) => { answer += `${t.slice(0, 1500)}\n`; }, () => undefined);
      };
      page.on('response', onAnswer);
      if (claimRow) await this.db.spfClaim.update({ where: { id: claimRow }, data: { submittedAt: new Date() } }); // recorded before the click: a crash can never send it twice
      lap('submit');
      await send.click({ timeout: 10_000 });
      await until(() => page.getByText('Claim Submitted Successfully').first().isVisible().catch(() => false), 12_000);
      lap('accepted');
      page.off('response', onAnswer);
      await snap('After Submit Claim');
      filled.push({ field: 'Flipkart answer', value: answer.slice(0, 3000) });
      await this.audit.log({ action: 'spf.claim_submitted', entity: 'SpfClaim', entityId: claimRow ?? runId, organizationId: c.organizationId, after: { orderId: c.orderId, type: pick.type, qty: pick.qty } });
      // The proof is Flipkart's own record: search the return again and read its claim ID.
      for (let i = 0; i < 18; i++) {
        // Asked inside the page every 1.5 s; if that shows nothing, the page is opened again as before.
        const now = i < 15 ? (await this.again(page, ask).catch(() => [])).find(mine) : (await this.openSpf(page), (await this.search(page, c.tracking || c.orderId)).list.find(mine));
        if (now?.claim_details?.claim_id) {
          lap('claim ID');
          await save({ status: 'SUBMITTED', listingRef: `SPF claim ${now.claim_details.claim_id}` });
          return { claimId: now.claim_details.claim_id, incidentId: now.claim_details.incident_id };
        }
        await page.waitForTimeout(i < 15 ? 1500 : 6000);
      }
      await save({ status: 'FAILED', error: 'Submit Claim pressed, no claim ID seen yet' });
      return {};
    } catch (e) {
      if (!page.isClosed()) await snap('Stopped here');
      await save({ status: 'FAILED', error: (e as Error).message.slice(0, 1500) });
      throw e;
    } finally { clearTimeout(watchdog); }
  }

  /** One file at a time; every upload must show in its box before the next. */
  private async upload(page: Page, input: Locator, files: File[], what: string) {
    await input.waitFor({ state: 'attached', timeout: 10_000 });
    const id = await input.getAttribute('id');
    // What changes when a photo is taken: pictures, file names or remove buttons around the box.
    const marks = () => page.evaluate((inputId) => {
      const heading = inputId === 'received-return-shipping-label-uploader' ? /Upload Shipping Label/ : /Evidence/;
      let el: Element | null = document.getElementById(inputId ?? '') ?? null;
      if (!el) el = Array.from(document.querySelectorAll('div')).reverse().find((d) => heading.test(d.textContent ?? '') && (d.textContent ?? '').length < 600) ?? null;
      while (el?.parentElement && !heading.test(el.textContent ?? '')) el = el.parentElement;
      return el ? el.querySelectorAll('img').length * 10 + ((el.textContent ?? '').match(/\.(jpe?g|png)/gi) ?? []).length : 0;
    }, id);
    const all = files.length > 1 && await input.evaluate((e) => (e as HTMLInputElement).multiple).catch(() => false);
    for (const [i, f] of all ? [[0, files] as const] : files.map((x, n) => [n, [x]] as const)) {
      const before = await marks();
      const now = id ? page.locator(`#${id}`) : input;
      await now.setInputFiles([...f], { timeout: 20_000 });
      // Several at once: every photo must show its own picture.
      if (!(await until(async () => (await marks()) >= before + (all ? files.length * 10 : 1), 30_000))) throw new Error(`Flipkart did not take ${what} photo ${i + 1} of ${files.length}`);
      await page.waitForTimeout(150);
    }
  }

  /** Photo uploads still on their way to Flipkart: Submit waits for all of them. */
  private sending(page: Page) {
    const open = new Set<Request>(); const log: string[] = []; const t0 = Date.now();
    const start = (q: Request) => { if (q.method() !== 'GET' && !/batch-events|metrics|analytics|google|moengage/i.test(q.url())) { open.add(q); log.push(`${Date.now() - t0} > ${q.method()} ${q.url().slice(0, 160)}`); } };
    const end = (q: Request) => { if (open.delete(q)) log.push(`${Date.now() - t0} < ${q.url().slice(0, 100)}${q.failure() ? ` FAILED ${q.failure()?.errorText}` : ''}`); };
    page.on('request', start); page.on('requestfinished', end); page.on('requestfailed', end);
    return { open, log, stop: () => { page.off('request', start); page.off('requestfinished', end); page.off('requestfailed', end); } };
  }

  /** Every claim of this seller with Flipkart's own status, including those raised by hand on Seller Hub. */
  private async refresh(orgId: string, slot: string): Promise<number> {
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: 'FLIPKART_SPF_STATUS', status: 'RUNNING', input: { slot } } });
    try {
      const { claims, read } = await this.inBrowser(orgId, (page) => this.readClaims(page));
      for (const x of claims) await this.record(orgId, x);
      await this.db.spfClaim.updateMany({ where: { organizationId: orgId, status: { in: OPEN } }, data: { checkedAt: new Date() } });
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'DONE', input: { slot, found: claims.length, read } } });
      return claims.length;
    } catch (e) {
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: (e as Error).message.slice(0, 1500) } });
      await this.db.spfClaim.updateMany({ where: { organizationId: orgId, status: 'CONFIRMING' }, data: { checkedAt: new Date() } });
      throw e;
    }
  }

  private async readClaims(page: Page): Promise<{ claims: FkClaim[]; read: string[] }> {
    const claims = new Map<string, FkClaim>();
    const read: string[] = [];
    let answers = 0;
    const asks = (body: string | null) => (body ?? '').includes('Payments_SPF_WEB_getSpfClaims');
    const route = async (r: Route) => {
      const body = r.request().postData();
      if (r.request().method() === 'POST' && asks(body)) {
        try { const j = JSON.parse(body!); if (j.variables?.pagination) j.variables.pagination.page_size = 100; return r.continue({ postData: JSON.stringify(j) }); } catch { /* send as is */ }
      }
      return r.continue();
    };
    const on = (r: Response) => {
      if (!r.url().includes('/napi/graphql') || !asks(r.request().postData())) return;
      void r.json().then((j) => {
        const got = j?.data?.getSpfClaims?.claims as FkClaim[] | undefined;
        if (!got) return;
        answers++;
        for (const c of got) if (c.claim_id) claims.set(c.claim_id, c);
      }, () => undefined);
    };
    await page.route('**/napi/graphql**', route);
    page.on('response', on);
    try {
      await this.openSpf(page);
      for (let i = 0; i < 20 && !answers; i++) await page.waitForTimeout(1000);
      if (!answers) throw new Error('Flipkart did not load the SPF claims list');
      for (const tile of ['Processing', 'Approved', 'Closed for No Response', 'Not Approved']) {
        const l = page.locator(`text="${tile}" >> visible=true`).first();
        if (!(await l.isVisible().catch(() => false))) throw new Error(`The SPF page has no "${tile}" box`);
        const n = answers;
        await this.press(page, l);
        for (let i = 0; i < 15 && answers === n; i++) await page.waitForTimeout(1000);
        if (answers > n) read.push(tile);
      }
      return { claims: [...claims.values()], read };
    } finally { page.off('response', on); await page.unroute('**/napi/graphql**', route).catch(() => undefined); }
  }

  private async record(orgId: string, x: FkClaim) {
    const status = claimStatus(x.status);
    const data = {
      status, claimId: x.claim_id, incidentId: x.incident_id ?? null, result: x.reason_code_display ?? null, error: null, checkedAt: new Date(), flipkartAt: fkTime(x.updated_at),
      approvedPaise: status === 'APPROVED' && typeof x.approved_amount === 'number' ? Math.round(x.approved_amount * 100) : null,
    };
    let row = await this.db.spfClaim.findFirst({ where: { organizationId: orgId, claimId: x.claim_id } });
    // Our own claim whose ID was not seen yet.
    row ??= await this.db.spfClaim.findFirst({ where: { organizationId: orgId, claimId: null, orderItemId: String(x.order_item_id), ...(x.return_id ? { returnId: { in: ['', String(x.return_id)] } } : {}) } });
    if (!row) {
      const move = await this.db.stockMove.findFirst({ where: { organizationId: orgId, kind: 'RETURN_IN', ref: `${x.return_id ?? ''}:${x.order_item_id}` }, select: { id: true, item: true } });
      const taken = move ? await this.db.spfClaim.findUnique({ where: { moveId: move.id }, select: { id: true } }) : null;
      await this.db.spfClaim.create({ data: { organizationId: orgId, moveId: move && !taken ? move.id : null, orderId: String(x.order_id), orderItemId: String(x.order_item_id), returnId: String(x.return_id ?? ''), tracking: x.tracking_id ?? '', sku: x.sku ?? '', item: move?.item ?? '', title: x.product_details ?? '', pieces: x.seller_requested_quantity ?? 1, submittedAt: fkTime(x.created_at), createdAt: fkTime(x.created_at) ?? new Date(), ...data } });
      return;
    }
    await this.db.spfClaim.update({ where: { id: row.id }, data });
    if (row.status === status) return;
    const name = row.item || row.sku;
    const body = status === 'APPROVED' ? `Order ${row.orderId}: Flipkart approved the claim${data.approvedPaise ? ` for ₹${data.approvedPaise / 100}` : ''}${data.result ? ` (${data.result})` : ''}.`
      : status === 'REJECTED' ? `Order ${row.orderId}: Flipkart did not approve the claim${data.result ? ` (${data.result})` : ''}.`
        : status === 'SELLER_PENDING' ? `Order ${row.orderId}: Flipkart needs more details. SOLLUNA is looking into it.`
          : status === 'PROCESSING' && row.status === 'CONFIRMING' ? `Order ${row.orderId}: Flipkart claim ID ${x.claim_id}.`
          : status === 'CLOSED' ? `Order ${row.orderId}: Flipkart closed the claim.` : null;
    if (body) await this.dispatch.emit({ type: 'spf.update', organizationId: orgId, title: `SPF claim ${status === 'APPROVED' ? 'approved' : status === 'REJECTED' ? 'not approved' : status === 'CLOSED' ? 'closed' : status === 'PROCESSING' ? 'raised' : 'needs details'} · ${name}`, body });
    if (status === 'SELLER_PENDING') await this.alert(orgId, `SPF claim ${x.claim_id} (order ${row.orderId}): Flipkart is waiting for a response on Seller Hub → Payments → SPF → Awaiting your Response. The bot does not answer these yet.`);
  }
}
