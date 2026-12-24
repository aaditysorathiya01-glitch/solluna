import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import Anthropic from '@anthropic-ai/sdk';
import { PrismaService } from '../common/prisma.service';
import { AccessService } from '../common/access.service';
import { AuditService } from '../common/audit.service';
import { EntitlementsService } from '../features/entitlements.service';
import type { AuthUser } from '../auth/auth.types';
import { AGENT_MODEL, ManagerAgentService, PRICE } from '../chat/manager-agent.service';
import { PortalBotService } from './portal-bot.service';
import { FlipkartPageViewService } from './flipkart-page-view.service';

/**
 * Listing Health Monitoring (Growth+, daily run 23 Dec 2026). Once a day at 7 PM IST the bot opens the client's Flipkart
 * Seller Hub → Listings → My Listings and Inventory → Inventory Health pages READ ONLY (FlipkartPageViewService: nothing is
 * clicked), Haiku reads the visible text into counts per listing state and the listings with a problem, and the result is
 * saved as a PortalRun (kind FLIPKART_LISTING_HEALTH, no new table). New problems since the last check go to the owner's
 * private chat as an alert. Fixing a listing is a material listing change: it still needs the client's approval and is not
 * done here. LISTING_HEALTH=off stops the daily run.
 */
export const KIND = 'FLIPKART_LISTING_HEALTH';
const HOUR_IST = 19;
const istNow = (d = new Date()) => new Date(d.getTime() + 330 * 60_000);
const istDay = (d = new Date()) => istNow(d).toISOString().slice(0, 10);

export interface HealthIssue { sku: string; title: string; problem: string; reason: string }
export interface HealthSnapshot {
  day: string;
  counts: Record<string, number>; // listing state or stock bucket → number, exactly as the pages showed it
  issues: HealthIssue[];
  notes: string; // what the pages did not show / could not be read
  newIssues?: HealthIssue[];
  pages: { listings: boolean; inventory: boolean; data?: boolean };
  exact?: { states: Record<string, number>; read: number; total: number; zeroStock: number; fields: string[] };
}

const key = (i: HealthIssue) => `${(i.sku || i.title).toLowerCase()}|${i.problem.toLowerCase()}`;

@Injectable()
export class ListingHealthService implements OnModuleInit {
  private readonly log = new Logger('ListingHealth');
  private busy = false;
  private readonly running = new Set<string>();
  constructor(
    private readonly db: PrismaService, private readonly access: AccessService, private readonly audit: AuditService, private readonly ent: EntitlementsService,
    private readonly bot: PortalBotService, private readonly pages: FlipkartPageViewService, private readonly agent: ManagerAgentService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('listing_health', async (orgId, input) => {
      const refresh = String((input as { refresh?: unknown } | undefined)?.refresh) === 'true';
      if (refresh && (await this.included(orgId))) { const r = await this.run(orgId, 'owner chat'); if (typeof r === 'string') return r; }
      return this.text(orgId);
    });
    if (process.env.LISTING_HEALTH === 'off') return;
    setInterval(() => { this.tick().catch((e) => this.log.warn(`listing health tick: ${(e as Error).message}`)); }, 5 * 60_000).unref();
  }

  private async orgFor(user: AuthUser, orgId?: string) {
    const id = user.type === 'CUSTOMER' ? user.organizationId! : orgId;
    if (!id) throw new BadRequestException('organizationId is required');
    await this.access.assertOrg(user, id);
    return id;
  }
  private async included(orgId: string) { return this.ent.check(await this.ent.context(orgId), 'LISTING_HEALTH_MONITORING').allowed; }

  private async latest(orgId: string) {
    const row = await this.db.portalRun.findFirst({ where: { organizationId: orgId, kind: KIND, status: 'DONE' }, orderBy: { createdAt: 'desc' } });
    return row ? { at: row.createdAt, snap: row.input as unknown as HealthSnapshot } : null;
  }

  /** Client / staff page: the latest check and the last 14 days of counts. */
  async view(user: AuthUser, orgIdParam?: string) {
    const orgId = await this.orgFor(user, orgIdParam);
    const included = await this.included(orgId);
    if (!included) return { included, latest: null, history: [], failed: null };
    const rows = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: KIND }, orderBy: { createdAt: 'desc' }, take: 20, select: { status: true, input: true, error: true, createdAt: true } });
    const done = rows.filter((r) => r.status === 'DONE');
    const last = done[0];
    const failed = rows[0] && rows[0].status === 'FAILED' ? { at: rows[0].createdAt, error: rows[0].error } : null;
    return {
      included,
      latest: last ? { checkedAt: last.createdAt, ...(last.input as unknown as HealthSnapshot) } : null,
      history: done.slice(0, 14).map((r) => ({ checkedAt: r.createdAt, counts: (r.input as unknown as HealthSnapshot).counts, issues: (r.input as unknown as HealthSnapshot).issues.length })),
      failed,
    };
  }

  /** Staff: check now (read only). */
  async runNow(user: AuthUser, orgId: string) {
    await this.orgFor(user, orgId);
    if (!(await this.included(orgId))) throw new BadRequestException('Listing Health Monitoring is not in this client\'s plan');
    const r = await this.run(orgId, `staff ${user.id}`);
    if (typeof r === 'string') throw new BadRequestException(r);
    return r;
  }

  /** Plain text for the manager (owner chat and client chat). */
  async text(orgId: string): Promise<string> {
    if (!(await this.included(orgId))) return 'Listing Health Monitoring is not in this client\'s plan (Growth and Premium).';
    const l = await this.latest(orgId);
    if (!l) return 'No listing health check yet. It runs every day at 7 PM IST (Flipkart).';
    const s = l.snap;
    const counts = Object.entries(s.counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'no counts shown on the page';
    const issues = s.issues.length ? s.issues.slice(0, 30).map((i) => `- ${i.sku || i.title}: ${i.problem}${i.reason ? ` (${i.reason})` : ''}`).join('\n') : 'No listing with a problem was shown.';
    const fresh = s.newIssues?.length ? `\nNew since the previous check: ${s.newIssues.length}.` : '';
    return `Flipkart listing health, checked ${istNow(l.at).toISOString().slice(0, 16).replace('T', ' ')} IST (read only).\nCounts: ${counts}.\nListings with a problem (${s.issues.length}):\n${issues}${fresh}${s.notes ? `\nNote: ${s.notes}` : ''}\nFixing a listing changes it on Flipkart and needs the client's approval.`;
  }

  private async tick(now = new Date()) {
    if (this.busy || !this.bot.configured || istNow(now).getUTCHours() !== HOUR_IST) return;
    const day = istDay(now);
    const orgs = await this.db.organization.findMany({
      where: { subscriptions: { some: { status: { in: ['ACTIVE', 'GRACE_PERIOD'] } } }, marketplaceAccounts: { some: { marketplace: 'FLIPKART' } } },
      select: { id: true },
    });
    this.busy = true;
    try {
      for (const o of orgs) {
        if (!(await this.included(o.id))) continue;
        const tries = await this.db.portalRun.findMany({ where: { organizationId: o.id, kind: KIND, input: { path: ['day'], equals: day } }, select: { status: true } });
        if (tries.some((t) => t.status === 'DONE') || tries.length >= 2) continue;
        await this.run(o.id, 'daily').catch((e) => this.log.warn(`listing health ${o.id}: ${(e as Error).message}`));
      }
    } finally { this.busy = false; }
  }

  /** One read-only check: open both pages, read them, save, alert the owner about new problems. */
  async run(orgId: string, by: string): Promise<HealthSnapshot | string> {
    if (!this.bot.configured) return 'The portal bot is not set up on this server.';
    if (this.running.has(orgId)) return 'A listing health check for this client is already running.';
    this.running.add(orgId);
    const day = istDay();
    try {
      const listings = await this.pages.view(orgId, { page: 'listings' });
      const inventory = await this.pages.view(orgId, { page: 'inventory' });
      const ok = (t: string) => t.startsWith('Opened ');
      if (!ok(listings) && !ok(inventory)) {
        const error = `Pages could not be read: ${listings.slice(0, 200)} | ${inventory.slice(0, 200)}`;
        await this.db.portalRun.create({ data: { organizationId: orgId, kind: KIND, status: 'FAILED', error, input: { day, by } } });
        return error;
      }
      const read = await this.extract(orgId, ok(listings) ? listings : '', ok(inventory) ? inventory : '');
      // Phase 2 (24 Dec 2026): Flipkart's own listing data, exact. Page-text results stay for what it does not cover.
      const exact = await this.exact(orgId).catch((e: Error) => { read.notes = `${read.notes ? `${read.notes} ` : ''}Exact listing data not read: ${e.message.slice(0, 160)}`.trim(); return null; });
      if (exact) {
        const seen = new Set(exact.issues.map((i) => i.sku.toLowerCase()));
        read.issues = [...exact.issues, ...read.issues.filter((i) => !i.sku || !seen.has(i.sku.toLowerCase()))].slice(0, 120);
        read.counts = { ...Object.fromEntries(Object.entries(exact.states).map(([k, v]) => [`${k[0]}${k.slice(1).toLowerCase().replace(/_/g, ' ')} (Flipkart data)`, v])), 'Active, 0 stock (not buyable)': exact.zeroStock, ...read.counts };
        if (exact.read < exact.total) read.notes = `${read.notes ? `${read.notes} ` : ''}Flipkart data: ${exact.read} of ${exact.total} listings read.`.trim();
      }
      const prev = await this.latest(orgId);
      const before = new Set((prev?.snap.issues ?? []).map(key));
      const snap: HealthSnapshot = { day, ...read, pages: { listings: ok(listings), inventory: ok(inventory), data: Boolean(exact) }, ...(exact ? { exact: { states: exact.states, read: exact.read, total: exact.total, zeroStock: exact.zeroStock, fields: exact.fields } } : {}) };
      snap.newIssues = prev ? snap.issues.filter((i) => !before.has(key(i))) : [];
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: KIND, status: 'DONE', input: { ...snap, by } as unknown as Prisma.InputJsonValue } });
      await this.audit.log({ action: 'listing_health.check', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { by, counts: snap.counts, issues: snap.issues.length, newIssues: snap.newIssues.length } }).catch(() => undefined);
      if (snap.newIssues.length) {
        const lines = snap.newIssues.slice(0, 15).map((i) => `- ${i.sku || i.title}: ${i.problem}${i.reason ? ` (${i.reason})` : ''}`).join('\n');
        await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Listing health (Flipkart): ${snap.newIssues.length} new listing problem(s) since the last check.\n${lines}\nFixing them changes the listing and needs the client's approval.` } }).catch(() => undefined);
      }
      return snap;
    } catch (e) {
      const error = (e as Error).message.split('\n')[0].slice(0, 400);
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: KIND, status: 'FAILED', error, input: { day, by } } }).catch(() => undefined);
      return `Listing health check failed: ${error}`;
    } finally { this.running.delete(orgId); }
  }

  /**
   * Exact data (24 Dec 2026): the My Listings page's own list request (`/napi/listing/listingsDataForStates`, as the
   * Stock-to-0 bot reads it) is asked again from inside the page, read only, first without a state filter (every state
   * Flipkart returns, counted by its own `internal_state`); if Flipkart refuses that, only ACTIVE (the filter the page
   * itself uses). Active non-FBF listings then get their units from the page's own `listingsStockCount` request; 0 units
   * = on sale but not buyable. Nothing is clicked or changed.
   */
  private async exact(orgId: string): Promise<{ states: Record<string, number>; read: number; total: number; zeroStock: number; issues: HealthIssue[]; fields: string[] }> {
    const opened = await this.bot.openPage('ops-flipkart', orgId);
    const page = opened.holder.page;
    try {
      await this.bot.flipkartLogin(page, orgId);
      const ask: { url?: string; headers?: Record<string, string>; body?: string } = {};
      page.on('request', (q) => {
        if (q.method() !== 'POST' || !q.url().includes('/napi/listing/listingsDataForStates') || !(q.postData() ?? '').includes('"pagination"')) return;
        ask.url = q.url(); ask.body = q.postData()!; ask.headers = Object.fromEntries(Object.entries(q.headers()).filter(([k]) => /^(content-type|accept|fk-.*|x-.*)$/.test(k)));
      });
      await page.goto('https://seller.flipkart.com/index.html#dashboard/listings-management?listingState=ACTIVE', { waitUntil: 'domcontentloaded', timeout: 60_000 });
      for (let i = 0; i < 120 && !ask.body; i++) await page.waitForTimeout(250);
      if (!ask.url || !ask.body) throw new Error('Flipkart did not load the listings');
      const post = (body: string, url = ask.url!) => page.evaluate(async (q) => { const x = await fetch(q.url, { method: 'POST', headers: q.headers, body: q.body, credentials: 'include' }); return { status: x.status, text: await x.text() }; }, { url, headers: ask.headers ?? {}, body });
      type Row = Record<string, unknown> & { sku_id?: string; listing_id?: string; service_profile?: string; internal_state?: string };
      const readAll = async (filter: Record<string, string>) => {
        const out = new Map<string, Row>();
        let total = 0;
        for (let n = 0; n < 150; n++) {
          const b = JSON.parse(ask.body!) as { search_text: string; search_filters: Record<string, string>; column: { pagination: { batch_no: number; batch_size: number } } };
          b.search_text = ''; b.search_filters = filter; b.column.pagination = { batch_no: n, batch_size: 20 };
          const r = await post(JSON.stringify(b));
          if (r.status !== 200) throw new Error(`Flipkart's listing list answered ${r.status}`);
          const j = JSON.parse(r.text) as { count?: number; listing_data_response?: Row[] };
          total = Number(j.count ?? 0);
          const rows = j.listing_data_response ?? [];
          for (const x of rows) if (x.listing_id) out.set(String(x.listing_id), x);
          if (rows.length < 20 || out.size >= total) break;
        }
        return { rows: [...out.values()], total };
      };
      let all = await readAll({}).catch(() => null);
      if (!all || !all.rows.length) all = await readAll({ internal_state: 'ACTIVE' });
      const states: Record<string, number> = {};
      for (const x of all.rows) { const st = String(x.internal_state ?? 'UNKNOWN'); states[st] = (states[st] ?? 0) + 1; }
      const issues: HealthIssue[] = [];
      for (const x of all.rows.filter((r) => r.internal_state && r.internal_state !== 'ACTIVE')) {
        issues.push({ sku: String(x.sku_id ?? ''), title: '', problem: `Not active on Flipkart (${String(x.internal_state).toLowerCase().replace(/_/g, ' ')})`, reason: '' });
      }
      // Units of active non-FBF listings (FBF stock sits in Flipkart's warehouse and is not read here).
      const active = all.rows.filter((r) => r.internal_state === 'ACTIVE' && (!r.service_profile || r.service_profile === 'NON_FBF'));
      const units = new Map<string, number>();
      for (let round = 0; round < 4; round++) {
        const todo = active.filter((l) => !units.has(String(l.listing_id)));
        if (!todo.length) break;
        if (round) await page.waitForTimeout(700 * round);
        for (let n = 0; n < todo.length; n += 20) {
          const body = JSON.stringify(todo.slice(n, n + 20).map((l) => ({ listing_id: l.listing_id, service_profile: l.service_profile || 'NON_FBF' })));
          const r = await post(body, ask.url!.replace(/listingsDataForStates.*$/, 'listingsStockCount'));
          if (r.status !== 200) throw new Error(`Flipkart's stock list answered ${r.status}`);
          const got = JSON.parse(r.text) as Record<string, Record<string, { quantity?: number }[]>>;
          for (const [id, v] of Object.entries(got)) {
            const q = Object.values(v ?? {}).flat().filter((x) => typeof x?.quantity === 'number');
            if (q.length) units.set(id, q.reduce((a, x) => a + x.quantity!, 0));
          }
        }
      }
      const zero = active.filter((l) => units.get(String(l.listing_id)) === 0);
      for (const l of zero) issues.push({ sku: String(l.sku_id ?? ''), title: '', problem: 'On sale but 0 stock on Flipkart (not buyable)', reason: '' });
      return { states, read: all.rows.length, total: all.total, zeroStock: zero.length, issues, fields: Object.keys(all.rows[0] ?? {}).slice(0, 40) };
    } finally { await opened.close(); }
  }

  /** Haiku turns the two pages' visible text into counts and problem listings. Only what the text shows; nothing guessed. */
  private async extract(orgId: string, listings: string, inventory: string): Promise<Pick<HealthSnapshot, 'counts' | 'issues' | 'notes'>> {
    const system = [
      'You read the visible text of two Flipkart Seller Hub pages of one seller: My Listings and Inventory Health.',
      'Return ONLY JSON: {"counts": {"<label as shown>": number}, "issues": [{"sku": string, "title": string, "problem": string, "reason": string}], "notes": string}.',
      'counts: every listing-state or stock count the pages show with a number (for example the tab counts next to Active, Inactive, Blocked, Archived, or out of stock / low stock counts). Use the label exactly as the page shows it. Do not add counts the text does not show.',
      'issues: each listing the text shows with a problem (inactive, blocked, rejected, out of stock, low stock, price or quality issue, or any error or warning Flipkart shows on it). sku = seller SKU if shown, else "". title = product title if shown, else "". problem = short words, reason = Flipkart\'s reason as shown, else "". At most 60.',
      'notes: one short line on what could not be seen (for example only the Active tab was visible, or the page asked to log in). Empty if nothing.',
      'Never invent a number, SKU or reason.',
    ].join('\n');
    const user = `MY LISTINGS PAGE TEXT:\n${listings || '(not read)'}\n\nINVENTORY HEALTH PAGE TEXT:\n${inventory || '(not read)'}`;
    const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 4000, system, messages: [{ role: 'user', content: user }] });
    const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('').trim();
    const cost = res.usage.input_tokens * PRICE.input + res.usage.output_tokens * PRICE.output;
    await this.db.agentRun.create({ data: { organizationId: orgId, status: 'DONE', model: AGENT_MODEL, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens, costMicroUsd: Math.round(cost), note: 'listing health', finishedAt: new Date(), trace: { kind: 'listing_health', answer: text.slice(0, 1500) } } }).catch(() => undefined);
    let j: { counts?: Record<string, unknown>; issues?: Partial<HealthIssue>[]; notes?: string } = {};
    try { j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { throw new Error(`could not read the pages' answer (${text.length} chars)`); }
    const counts: Record<string, number> = {};
    for (const [k, v] of Object.entries(j.counts ?? {})) { const n = Number(v); if (k.trim() && Number.isFinite(n) && n >= 0) counts[k.trim().slice(0, 60)] = Math.round(n); }
    const s = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const issues = (Array.isArray(j.issues) ? j.issues : []).slice(0, 60).map((i) => ({ sku: s(i.sku, 80), title: s(i.title, 160), problem: s(i.problem, 80), reason: s(i.reason, 240) })).filter((i) => (i.sku || i.title) && i.problem);
    return { counts, issues, notes: s(j.notes, 300) };
  }
}
