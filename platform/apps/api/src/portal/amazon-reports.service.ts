import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import type { Page } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { StorageService } from '../documents/storage.service';
import { PipelineService } from '../chat/pipeline.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { DispatcherService } from '../connectors/dispatcher.service';
import { CaFilesService, lastMonthIst, monthLabel } from '../reports/ca-files.service';
import { zip } from '../reports/xlsx-writer';
import type { AuthUser } from '../auth/auth.types';
import { PortalBotService, nextWaitMs } from './portal-bot.service';
import { dueMonth, FlipkartReportsService } from './flipkart-reports.service';
import { allOrdersDay, amazonDay, amazonFilesFor, amazonPlFilesFor, invoiceMonth, type FileSpec, type Kind, type PlFileSpec } from './amazon-ca-files';
import { OrdersPlService } from '../reports/orders-pl.service';
import { PL_DAY } from '../reports/pl-window';
import { pace } from '../common/pace';

/**
 * Amazon CA files by the portal bot (learned 8 Dec 2026 on the owner's account). From the 5th (IST), for last month:
 *   - Merchant Tax Report B2B and B2C: Manage taxes → GST Monthly Reports. Amazon makes them itself on the 5th, so nothing is
 *     requested: monthly-metadata says reportStatus "Done" when the month's file exists, monthly-download returns the zip.
 *   - Seller fee invoices: Tax document library → Seller Fee Invoices. Every row whose period ends in that month ("View"
 *     opens Amazon's /documents/download/ link) goes into one zip.
 * Files are fetched inside the logged-in Seller Central tab, saved as CLIENT documents (the client's CA pack), and the CA
 * pipeline's team step for that month is completed. Checked again every 6 hours while a file is missing; 7 days, then FAILED.
 */
const SC = 'https://sellercentral.amazon.in';
const GST_MONTHLY = `${SC}/mytax/gstreports/monthly`;
const FEE_INVOICES = `${SC}/tax/seller-fee-invoices`;
const REPORT_TYPE: Record<'MTR_B2B' | 'MTR_B2C', number> = { MTR_B2B: 41200, MTR_B2C: 39400 };
const DOC_KIND: Record<Kind, string> = { MTR_B2B: 'AMAZON_MTR_B2B', MTR_B2C: 'AMAZON_MTR_B2C', FEE_INVOICE: 'AMAZON_FEE_INVOICE' };
const LABEL: Record<Kind, string> = { MTR_B2B: 'Merchant Tax Report B2B', MTR_B2C: 'Merchant Tax Report B2C', FEE_INVOICE: 'Seller fee invoices' };
const MONTHS = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];
const REPORTS_REPOSITORY = `${SC}/payments/reports-repository`;
const RETRY_H = 6;
const GIVE_UP_DAYS = 7;

/** The first promise that gives a URL (failures and nulls are skipped); null when none does. */
function firstUrl(ps: Promise<string | null>[]): Promise<string | null> {
  return new Promise((resolve) => {
    let left = ps.length;
    for (const p of ps) p.then((u) => { if (u) resolve(u); else if (--left === 0) resolve(null); }, () => { if (--left === 0) resolve(null); });
  });
}

/** GET inside the Seller Central tab (its own cookies); the body comes back as base64. */
async function fetchInPage(page: Page, url: string) {
  const r = await page.evaluate(async (u) => {
    const res = await fetch(u, { credentials: 'include' });
    const b = new Uint8Array(await res.arrayBuffer());
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...Array.from(b.subarray(i, i + 0x8000)));
    return { status: res.status, type: res.headers.get('content-type') ?? '', b64: btoa(s) };
  }, url);
  return { status: r.status, type: r.type, buf: Buffer.from(r.b64, 'base64') };
}

/** JSON call inside the Seller Central tab (its cookies; the page's anti-CSRF token when it has one). */
async function jsonInPage(page: Page, method: 'GET' | 'POST', url: string, body?: unknown) {
  const r = await page.evaluate(async ({ u, m, b }) => {
    const csrf = document.querySelector('meta[name="anti-csrftoken-a2z"]')?.getAttribute('content') ?? '';
    const headers: Record<string, string> = { accept: 'application/json' };
    if (b !== undefined) headers['content-type'] = 'application/json';
    if (csrf) headers['anti-csrftoken-a2z'] = csrf;
    const res = await fetch(u, { method: m, credentials: 'include', headers, body: b === undefined ? undefined : JSON.stringify(b) });
    return { status: res.status, text: await res.text() };
  }, { u: url, m: method, b: body });
  let json: unknown = null;
  try { json = JSON.parse(r.text); } catch { /* not JSON */ }
  return { status: r.status, text: r.text, json };
}

@Injectable()
export class AmazonReportsService implements OnModuleInit {
  private readonly log = new Logger('AmazonReportsBot');
  private running = false;
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly storage: StorageService,
    private readonly bot: PortalBotService, private readonly pipelines: PipelineService, private readonly agent: ManagerAgentService,
    private readonly dispatch: DispatcherService, private readonly ca: CaFilesService, private readonly fk: FlipkartReportsService,
    private readonly opl: OrdersPlService,
  ) {}

  onModuleInit() {
    this.fk.amazon = this;
    pace.every(60_000, () => this.tick().catch((e) => this.log.warn(`tick: ${(e as Error).message}`)));
  }

  /** Every minute: from the 5th, open last month's CA fetch for connected Amazon clients, then run what is due. */
  async tick(now = new Date()) {
    if (this.running || !this.bot.configured || process.env.PORTAL_BOT_REPORTS === 'off') return;
    this.running = true;
    try {
      // CA files from the 5th, P&L files from the 20th (owner, 9 Dec 2026), for last month.
      for (const purpose of ['CA', 'PL'] as const) {
        const period = dueMonth(now, purpose, PL_DAY.AMAZON);
        if (!period) continue;
        const orgs = await this.db.marketplaceAccount.findMany({ where: { marketplace: 'AMAZON', status: 'CONNECTED', organization: { subscriptions: { some: { status: { in: ['ACTIVE', 'GRACE_PERIOD'] } } } } }, select: { organizationId: true } });
        const files = (purpose === 'CA' ? amazonFilesFor(period) : amazonPlFilesFor(period)) as unknown as Prisma.InputJsonValue;
        for (const o of orgs) await this.db.reportFetch.upsert({ where: { organizationId_marketplace_purpose_period: { organizationId: o.organizationId, marketplace: 'AMAZON', purpose, period } }, create: { organizationId: o.organizationId, marketplace: 'AMAZON', purpose, period, status: 'WAITING', files }, update: {} });
      }
      const due = await this.db.reportFetch.findMany({ where: { marketplace: 'AMAZON', status: { in: ['REQUEST', 'WAITING'] }, nextAt: { lte: now } }, orderBy: { nextAt: 'asc' }, take: 2 });
      for (const f of due) await this.run(f.id).catch((e) => this.log.warn(`fetch ${f.id}: ${(e as Error).message}`));
    } finally { this.running = false; }
  }

  /** Super admin: fetch (or fetch again) one client's Amazon CA files for a month now. */
  async start(user: AuthUser | null, orgId: string, period: string, by = 'admin') {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new BadRequestException('Period must be YYYY-MM');
    const files = amazonFilesFor(period) as unknown as Prisma.InputJsonValue;
    const row = await this.db.reportFetch.upsert({
      where: { organizationId_marketplace_purpose_period: { organizationId: orgId, marketplace: 'AMAZON', purpose: 'CA', period } },
      create: { organizationId: orgId, marketplace: 'AMAZON', purpose: 'CA', period, status: 'WAITING', files },
      update: { status: 'WAITING', files, checks: 0, nextAt: new Date(), error: null, createdAt: new Date() },
    });
    await this.audit.log({ actor: user, action: 'portal_bot.report_fetch', entity: 'ReportFetch', entityId: row.id, organizationId: orgId, after: { marketplace: 'AMAZON', period, purpose: 'CA', by } });
    setImmediate(() => this.tick().catch(() => undefined));
    return row;
  }

  private async run(id: string) {
    const row = await this.db.reportFetch.findUniqueOrThrow({ where: { id } });
    if (row.purpose === 'PL') return this.runPl(row);
    const files = row.files as unknown as FileSpec[];
    const tStart = Date.now();
    const opened = await this.bot.openPage('ops-amazon', row.organizationId, 'REPORTS');
    try {
      const page = opened.holder.page;
      await this.bot.amazonLogin(page);
      // The ops login can only be on one seller at a time: never file another seller's documents under this client.
      const wrong = await this.wrongSeller(page, row.organizationId);
      if (wrong) {
        await this.db.reportFetch.update({ where: { id }, data: { status: 'FAILED', checks: { increment: 1 }, error: wrong } });
        return;
      }
      const t0 = Date.now();
      const keep = async (f: FileSpec, got: { buf: Buffer; ext: string } | { wait: string }) => {
        if ('buf' in got) { f.documentId = await this.save(row.organizationId, row.period, f, got.buf, got.ext); f.note = undefined; }
        else f.note = got.wait;
        // Kept at once: a later file failing must not lose (and so re-download) this one.
        await this.db.reportFetch.update({ where: { id }, data: { files: files as unknown as Prisma.InputJsonValue } });
      };
      // Direct calls from the page the login lands on: both MTRs at once, then the fee invoices.
      const mtrs = files.filter((f): f is FileSpec & { kind: 'MTR_B2B' | 'MTR_B2C' } => !f.documentId && f.kind !== 'FEE_INVOICE');
      // If Amazon refuses the direct call from that page, once more one by one from GST Monthly Reports.
      const got = await Promise.all(mtrs.map((f) => this.mtr(page, f.kind, row.period))).catch(async (e) => {
        this.log.warn(`AMAZON CA direct MTR call: ${(e as Error).message.split('\n')[0]}; retrying from GST Monthly Reports`);
        await page.goto(GST_MONTHLY, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        const out: Awaited<ReturnType<AmazonReportsService['mtr']>>[] = [];
        for (const f of mtrs) out.push(await this.mtr(page, f.kind, row.period));
        return out;
      });
      for (let i = 0; i < mtrs.length; i++) await keep(mtrs[i], got[i]);
      const tMtr = Date.now();
      for (const f of files) if (!f.documentId && f.kind === 'FEE_INVOICE') await keep(f, await this.feeInvoices(page, row.period));
      this.log.log(`AMAZON CA ${row.period} ${row.organizationId}: login+check ${Math.round((t0 - tStart) / 1000)}s, MTR ${Math.round((tMtr - t0) / 1000)}s, fee invoices ${Math.round((Date.now() - tMtr) / 1000)}s`);
      const checks = row.checks + 1;
      if (files.every((f) => f.documentId)) {
        await this.db.reportFetch.update({ where: { id }, data: { status: 'DONE', files: files as unknown as Prisma.InputJsonValue, checks, error: null } });
        await this.caDone(row.organizationId, row.period);
        return;
      }
      const missing = files.filter((f) => !f.documentId).map((f) => `${LABEL[f.kind]}: ${f.note ?? 'not ready'}`).join('; ');
      if (Date.now() - row.createdAt.getTime() > GIVE_UP_DAYS * 86_400_000) {
        await this.db.reportFetch.update({ where: { id }, data: { status: 'FAILED', files: files as unknown as Prisma.InputJsonValue, checks, error: `After ${GIVE_UP_DAYS} days Amazon still has no ${missing}` } });
        const team = await this.db.managerAssignment.findMany({ where: { organizationId: row.organizationId, endedAt: null }, select: { managerId: true } });
        await this.dispatch.notifyStaff({ userIds: team.map((t) => t.managerId), roles: ['SUPER_ADMIN'], organizationId: row.organizationId, type: 'portal_bot.ca_failed', title: `Amazon CA files ${monthLabel(row.period)}: please check`, body: missing }).catch(() => undefined);
        return;
      }
      await this.db.reportFetch.update({ where: { id }, data: { files: files as unknown as Prisma.InputJsonValue, checks, nextAt: new Date(Date.now() + RETRY_H * 3_600_000), error: missing } });
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 300);
      await this.db.reportFetch.update({ where: { id }, data: { error: msg, checks: { increment: 1 }, nextAt: new Date(Date.now() + 30 * 60_000) } });
      throw e;
    } finally { await opened.close(); }
  }

  /** Super admin: fetch (or fetch again) one client's Amazon P&L files for a month now. */
  async startPl(user: AuthUser | null, orgId: string, period: string, by = 'admin') {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new BadRequestException('Period must be YYYY-MM');
    const files = amazonPlFilesFor(period) as unknown as Prisma.InputJsonValue;
    const row = await this.db.reportFetch.upsert({
      where: { organizationId_marketplace_purpose_period: { organizationId: orgId, marketplace: 'AMAZON', purpose: 'PL', period } },
      create: { organizationId: orgId, marketplace: 'AMAZON', purpose: 'PL', period, status: 'WAITING', files },
      update: { status: 'WAITING', files, checks: 0, nextAt: new Date(), error: null, ordersPlId: null, createdAt: new Date() },
    });
    await this.audit.log({ actor: user, action: 'portal_bot.report_fetch', entity: 'ReportFetch', entityId: row.id, organizationId: orgId, after: { marketplace: 'AMAZON', period, purpose: 'PL', by } });
    setImmediate(() => this.tick().catch(() => undefined));
    return row;
  }

  /**
   * Amazon P&L files (owner, 8 Dec 2026), all by Seller Central's own calls from the logged-in tab:
   *   All Orders: POST order-reports-and-feeds/api/v1/reportRequest → api/reportStatus → api/documentMetadata?referenceId.
   *   Transaction (unified): POST payments/reports/api/request-report → reports/api/reports → reports/api/download-report.
   * Requested on the first run, downloaded on the next ones (2, 5, 10, then every 15 minutes); both in → the month's
   * order-wise P&L is built. 48 hours without a file → FAILED and the team is told.
   */
  private async runPl(row: { id: string; organizationId: string; period: string; files: Prisma.JsonValue; checks: number; createdAt: Date }) {
    const id = row.id;
    const files = row.files as unknown as PlFileSpec[];
    const opened = await this.bot.openPage('ops-amazon', row.organizationId, 'REPORTS');
    try {
      const page = opened.holder.page;
      await this.bot.amazonLogin(page);
      const wrong = await this.wrongSeller(page, row.organizationId);
      if (wrong) { await this.db.reportFetch.update({ where: { id }, data: { status: 'FAILED', checks: { increment: 1 }, error: wrong } }); return; }
      await page.goto(REPORTS_REPOSITORY, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      let empty = false;
      for (const f of files) if (!f.documentId) {
        if (!f.requestId) {
          f.requestId = f.kind === 'ORDERS' ? await this.requestAllOrders(page, f) : await this.requestTransactions(page, f);
          f.requestedAt = new Date().toISOString();
        } else {
          const got = f.kind === 'ORDERS' ? await this.downloadAllOrders(page, f) : await this.downloadTransactions(page, f);
          if (got === 'NO_DATA') { empty = true; f.note = 'Amazon: no orders in this month'; }
          else if (got) f.documentId = await this.savePl(row.organizationId, row.period, f, got);
        }
        await this.db.reportFetch.update({ where: { id }, data: { files: files as unknown as Prisma.InputJsonValue } });
      }
      const checks = row.checks + 1;
      if (empty) {
        // No orders that month: shown to the client as "no Amazon orders".
        await this.db.ordersPl.create({ data: { organizationId: row.organizationId, marketplace: 'AMAZON', periodMonth: new Date(`${row.period}-01T00:00:00Z`), documentIds: [], status: 'FAILED', error: `The Orders report has no orders dated in ${monthLabel(row.period)}`, startedById: 'portal-bot', finishedAt: new Date() } });
        await this.db.reportFetch.update({ where: { id }, data: { status: 'DONE', checks, error: null } });
        return;
      }
      if (files.every((f) => f.documentId)) {
        const ordersPlId = await this.opl.startSystem(row.organizationId, row.period, files.map((f) => f.documentId!), 'AMAZON');
        await this.db.reportFetch.update({ where: { id }, data: { status: 'DONE', checks, error: null, ordersPlId } });
        return;
      }
      if (Date.now() - row.createdAt.getTime() > 48 * 3_600_000) {
        await this.db.reportFetch.update({ where: { id }, data: { status: 'FAILED', checks, error: 'Amazon had not made every P&L report after 48 hours' } });
        await this.dispatch.notifyStaff({ roles: ['SUPER_ADMIN'], organizationId: row.organizationId, type: 'portal_bot.pl_failed', title: `Amazon P&L files ${monthLabel(row.period)}: please check`, body: files.filter((f) => !f.documentId).map((f) => f.kind).join(', ') }).catch(() => undefined);
        return;
      }
      await this.db.reportFetch.update({ where: { id }, data: { checks, error: null, nextAt: new Date(Date.now() + nextWaitMs(checks - 1)) } });
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 300);
      await this.db.reportFetch.update({ where: { id }, data: { error: msg, checks: { increment: 1 }, nextAt: new Date(Date.now() + 30 * 60_000) } });
      throw e;
    } finally { await opened.close(); }
  }

  private async requestAllOrders(page: Page, f: PlFileSpec) {
    const r = await jsonInPage(page, 'POST', `${SC}/order-reports-and-feeds/api/v1/reportRequest`, { type: 'allOrdersReport', startDate: f.from, endDate: f.to, reportVersion: 'orderDateVersion', includeSalesChannel: null });
    if (r.status >= 300) throw new Error(`Amazon All Orders request refused (HTTP ${r.status}: ${r.text.slice(0, 120)})`);
    return String((r.json as { referenceId?: string } | null)?.referenceId ?? 'requested');
  }

  /** The newest ready All Orders report of exactly this range (any one will do: same data). */
  private async downloadAllOrders(page: Page, f: PlFileSpec): Promise<Buffer | 'NO_DATA' | null> {
    const r = await jsonInPage(page, 'GET', `${SC}/order-reports-and-feeds/api/reportStatus?type=allOrdersReport`);
    const list = ((r.json as { reportRequestResult?: { referenceId: string; startDate: string; endDate: string; stateReady: boolean; stateNoData: boolean; requestType: string }[] } | null)?.reportRequestResult ?? [])
      .filter((x) => x.requestType === 'orderDateVersion' && allOrdersDay(x.startDate) === f.from && allOrdersDay(x.endDate) === f.to);
    const ready = list.find((x) => x.stateReady);
    if (!ready) return list.some((x) => x.stateNoData) ? 'NO_DATA' : null;
    let file = await fetchInPage(page, `${SC}/order-reports-and-feeds/api/documentMetadata?referenceId=${ready.referenceId}`);
    // The metadata call may answer with the file's address instead of the file.
    const head = file.buf.subarray(0, 4000).toString('utf8');
    if (!head.startsWith('amazon-order-id')) {
      const link = /"(https?:[^"]+)"/.exec(head.replace(/\\\//g, '/'))?.[1];
      if (!link) throw new Error(`Amazon All Orders download was not the report (HTTP ${file.status}: ${JSON.stringify(head.slice(0, 120))})`);
      const res = await page.context().request.get(link);
      file = { status: res.status(), type: res.headers()["content-type"] ?? "", buf: Buffer.from(await res.body()) };
    }
    if (!file.buf.subarray(0, 40).toString('utf8').includes('amazon-order-id')) throw new Error(`Amazon All Orders file is not a report (HTTP ${file.status})`);
    return file.buf;
  }

  private async requestTransactions(page: Page, f: PlFileSpec) {
    const start = `${f.from}T00:00:00+05:30`, end = `${f.to}T23:59:59+05:30`;
    const r = await jsonInPage(page, 'POST', `${SC}/payments/reports/api/request-report`, { accountType: 'ALL', reportType: 'SELLER_TRANSACTION_DATE_RANGE', startDate: Date.parse(start), startDateISO: start, endDate: Date.parse(end) + 999, endDateISO: end, timeRangeType: 'CUSTOM' });
    const reportId = (r.json as { reportId?: string } | null)?.reportId;
    if (r.status >= 300 || !reportId) throw new Error(`Amazon Transaction report request refused (HTTP ${r.status}: ${r.text.slice(0, 120)})`);
    return reportId;
  }

  private async downloadTransactions(page: Page, f: PlFileSpec): Promise<Buffer | null> {
    const r = await jsonInPage(page, 'GET', `${SC}/payments/reports/api/reports?sortOrderByRequestDate=DESC&resultsPerPage=25&pageNum=1`);
    const rep = ((r.json as { reportResponse?: { reportId: string; status: string }[] } | null)?.reportResponse ?? []).find((x) => x.reportId === f.requestId);
    if (!rep) throw new Error(`Amazon Transaction report ${f.requestId} is not in Reports Repository`);
    if (rep.status !== 'DOWNLOADABLE') { f.note = `Amazon: ${rep.status.toLowerCase()}`; return null; }
    const file = await fetchInPage(page, `${SC}/payments/reports/api/download-report?reportId=${encodeURIComponent(rep.reportId)}`);
    if (file.status !== 200 || !/date\/time/i.test(file.buf.subarray(0, 5000).toString('utf8'))) throw new Error(`Amazon Transaction report download was not the report (HTTP ${file.status})`);
    return file.buf;
  }

  private async savePl(orgId: string, period: string, f: PlFileSpec, buf: Buffer) {
    const orders = f.kind === 'ORDERS';
    const fileName = orders ? `amazon-all-orders-${amazonDay(f.from)}-${amazonDay(f.to)}.txt` : `${amazonDay(f.from)}-${amazonDay(f.to)}CustomUnifiedTransaction.csv`;
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const doc = await this.db.$transaction(async (tx) => {
      const fileKey = await this.storage.put(buf, tx);
      return tx.document.create({ data: { organizationId: orgId, kind: orders ? 'AMAZON_ORDERS_REPORT' : 'AMAZON_TRANSACTION_REPORT', title: orders ? `Amazon All Orders ${f.from} to ${f.to}` : `Amazon Transaction report ${f.from} to ${f.to}`, fileName, visibility: 'INTERNAL', fileKey, sha256, mimeType: orders ? 'text/plain' : 'text/csv', sizeBytes: buf.length, uploadedById: 'portal-bot', periodMonth: new Date(`${period}-01T00:00:00Z`) } });
    });
    await this.audit.log({ action: 'document.upload', entity: 'Document', entityId: doc.id, organizationId: orgId, after: { kind: doc.kind, size: buf.length, sha256, by: 'portal-bot' } });
    return doc.id;
  }

  /**
   * Which seller the ops login is on (Seller Central's account switcher shows the store name) against this client's Amazon
   * account: its store name, else the organisation's brand / legal name. Returns the reason when they do not match.
   */
  private async wrongSeller(page: Page, orgId: string): Promise<string | null> {
    const label = page.locator('.dropdown-account-switcher-header-label-global').first();
    const shown = (await label.innerText({ timeout: 20_000 }).catch(() => '')).trim();
    if (!shown) return 'Could not read which Amazon seller the ops login is on; nothing was downloaded';
    const org = await this.db.organization.findUnique({ where: { id: orgId }, select: { legalName: true, brandName: true, marketplaceAccounts: { where: { marketplace: 'AMAZON' }, select: { storeName: true } } } });
    const norm = (x: string | null | undefined) => (x ?? '').toLowerCase().replace(/\b(private|pvt|limited|ltd|llp|india|opc)\b/g, '').replace(/[^a-z0-9]/g, '');
    const seller = norm(shown);
    const names = [org?.marketplaceAccounts[0]?.storeName, org?.brandName, org?.legalName].map(norm).filter((n) => n.length >= 5);
    if (names.some((n) => seller.includes(n) || n.includes(seller))) return null;
    return `The ops login is on the Amazon seller "${shown}", not this client's account (${org?.marketplaceAccounts[0]?.storeName || org?.brandName || org?.legalName}); nothing was downloaded. The bot cannot switch Amazon sellers yet.`;
  }

  /** GST Monthly Reports: metadata "Done" → the zip Amazon made on the 5th. */
  private async mtr(page: Page, kind: 'MTR_B2B' | 'MTR_B2C', period: string): Promise<{ buf: Buffer; ext: string } | { wait: string }> {
    const q = `reportType=${REPORT_TYPE[kind]}&month=${MONTHS[Number(period.slice(5, 7)) - 1]}&year=${period.slice(0, 4)}`;
    const status = await this.mtrStatus(page, q, kind);
    if (status !== 'Done') return { wait: status ? `Amazon says "${status}"` : 'Amazon has not made it yet' };
    // The download answers 202 while Amazon prepares the file; ask again a few times.
    let file = await fetchInPage(page, `${SC}/fba/gstreports/monthly-download?${q}`);
    for (let i = 0; i < 20 && file.buf.subarray(0, 2).toString() !== 'PK'; i++) {
      const text = file.buf.subarray(0, 2000).toString('utf8').trim();
      const link = /^https?:\/\/\S+$/.test(text) ? text : /"(https?:\/\/[^"]+)"/.exec(text)?.[1];
      await page.waitForTimeout(link ? 0 : 2000);
      file = await fetchInPage(page, link ?? `${SC}/fba/gstreports/monthly-download?${q}`);
    }
    if (file.buf.subarray(0, 2).toString() !== 'PK') throw new Error(`Amazon ${LABEL[kind]} download was not a zip (HTTP ${file.status}, ${file.type}, ${file.buf.length} bytes: ${JSON.stringify(file.buf.subarray(0, 80).toString('utf8'))})`);
    return { buf: file.buf, ext: 'zip' };
  }

  private async mtrStatus(page: Page, q: string, kind: string): Promise<string | null> {
    const meta = await fetchInPage(page, `${SC}/fba/gstreports/monthly-metadata?${q}`);
    try { return JSON.parse(meta.buf.toString('utf8')).reportStatus ?? null; } catch { throw new Error(`Amazon GST report status for ${kind} was not JSON (HTTP ${meta.status})`); }
  }

  /**
   * Seller Fee Invoices, direct (learned 8 Dec 2026): the list page's HTML is fetched (not rendered); each "View" button's
   * data is POSTed to view-seller-fee-invoice-execute, which answers {"url":"/documents/download/…"}; all PDFs are fetched
   * at once and zipped. If the direct way gives nothing, the old way: open the list and click each View.
   */
  private async feeInvoices(page: Page, period: string): Promise<{ buf: Buffer; ext: string } | { wait: string }> {
    type Row = { inv: string; end: string; type: string; filter: string; payee: string; ver: string };
    const listed = await page.evaluate(async (u) => {
      const html = await (await fetch(u, { credentials: 'include' })).text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const rows = Array.from(doc.querySelectorAll('button[data-invoice][data-enddate]')).map((b) => {
        const d = (b as HTMLElement).dataset;
        return { inv: d.invoice ?? '', end: d.enddate ?? '', type: d.filetype ?? '', filter: d.filtername ?? '', payee: d.payeeregistrationnumber ?? '', ver: (b as HTMLButtonElement).value ?? '' };
      });
      return { rows, csrf: (doc.querySelector('input[name="csrfSFI"], #csrfSFI') as HTMLInputElement | null)?.value ?? '' };
    }, FEE_INVOICES).catch(() => ({ rows: [] as Row[], csrf: '' }));
    if (!listed.rows.length) return this.feeInvoicesByClick(page, period);
    const mine = listed.rows.filter((r) => invoiceMonth(r.end) === period);
    if (!mine.length) return { wait: 'no fee invoice of this month yet' };
    const urls = await page.evaluate(async ({ rows, csrf }) => Promise.all(rows.map(async (r) => {
      const e = encodeURIComponent;
      const body = JSON.stringify({ fileType: r.type, vatInvoiceNumber: r.inv, endDate: e(r.end), payeeRegistrationNumber: r.payee, filterName: r.filter, documentVersionId: e(r.ver) });
      const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
      if (csrf) headers['anti-csrftoken-a2z'] = csrf;
      try { const res = await fetch('/tax/view-seller-fee-invoice-execute', { method: 'POST', credentials: 'include', headers, body }); return ((await res.json()) as { url?: string }).url ?? null; } catch { return null; }
    })), { rows: mine, csrf: listed.csrf });
    if (urls.some((u) => !u || !u.includes('/documents/download/'))) {
      this.log.warn(`AMAZON fee invoices: direct link missing for ${urls.filter((u) => !u).length}/${urls.length}; clicking View instead`);
      return this.feeInvoicesByClick(page, period);
    }
    const files = await Promise.all(urls.map((u) => fetchInPage(page, new URL(u!, SC).href)));
    const entries: { name: string; data: Buffer }[] = [];
    files.forEach((file, i) => {
      const r = mine[i];
      if (file.status !== 200 || file.buf.length < 20) throw new Error(`Amazon fee invoice ${r.inv} download failed (HTTP ${file.status})`);
      entries.push({ name: this.entryName(entries, r.inv || `invoice-${i + 1}`, file.buf, r.type), data: file.buf });
    });
    return { buf: zip(entries), ext: 'zip' };
  }

  private entryName(entries: { name: string }[], inv: string, buf: Buffer, type: string) {
    const ext = buf.subarray(0, 4).toString() === '%PDF' ? 'pdf' : (type || 'csv').toLowerCase();
    const base = inv.replace(/[^\w.-]+/g, '-');
    let name = `${base}.${ext}`;
    for (let n = 2; entries.some((e) => e.name === name); n++) name = `${base}-${n}.${ext}`;
    return name;
  }

  /** Fallback: open the list, click each row's View and take Amazon's /documents/download/ link from whatever shows it first. */
  private async feeInvoicesByClick(page: Page, period: string): Promise<{ buf: Buffer; ext: string } | { wait: string }> {
    await page.goto(FEE_INVOICES, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const buttons = page.locator('button[data-invoice][data-enddate]');
    await buttons.first().waitFor({ timeout: 45_000 }).catch(() => undefined);
    const rows = await buttons.evaluateAll((bs) => bs.map((b) => ({ inv: (b as HTMLElement).dataset.invoice ?? '', end: (b as HTMLElement).dataset.enddate ?? '', type: (b as HTMLElement).dataset.filetype ?? '' })));
    const mine = rows.map((r, i) => ({ ...r, i })).filter((r) => invoiceMonth(r.end) === period);
    if (!mine.length) return { wait: rows.length ? 'no fee invoice of this month yet' : 'the Seller Fee Invoices list did not load' };
    const ctx = page.context();
    const entries: { name: string; data: Buffer }[] = [];
    for (const r of mine) {
      const T = 45_000;
      const isDoc = (u: string) => u.includes('/documents/download/');
      const fromResp = page.waitForResponse((x) => x.url().includes('view-seller-fee-invoice-execute'), { timeout: T })
        .then(async (x) => { const t = (await x.text()).replace(/\\\//g, '/'); const m = /(https?:\/\/[^"'\s]*\/documents\/download\/[^"'\s]+|\/documents\/download\/[^"'\s]+)/.exec(t); return m ? new URL(m[1], SC).href : null; });
      const fromDownload = page.waitForEvent('download', { timeout: T }).then((d) => (isDoc(d.url()) ? d.url() : null));
      const fromRequest = ctx.waitForEvent('request', { predicate: (q) => isDoc(q.url()), timeout: T }).then((q) => q.url());
      const fromTab = ctx.waitForEvent('page', { timeout: T }).then(async (p) => { await p.waitForURL((u) => isDoc(u.toString()), { timeout: 20_000 }).catch(() => undefined); return isDoc(p.url()) ? p.url() : null; });
      await buttons.nth(r.i).click({ timeout: 15_000 });
      const url = await firstUrl([fromResp, fromDownload, fromRequest, fromTab]);
      if (!url) throw new Error(`Amazon gave no download link for fee invoice ${r.inv}`);
      for (const p of ctx.pages()) if (p !== page) await p.close().catch(() => undefined);
      const file = await fetchInPage(page, url);
      if (file.status !== 200 || file.buf.length < 20) throw new Error(`Amazon fee invoice ${r.inv} download failed (HTTP ${file.status})`);
      entries.push({ name: this.entryName(entries, r.inv || `invoice-${r.i + 1}`, file.buf, r.type), data: file.buf });
    }
    return { buf: zip(entries), ext: 'zip' };
  }

  /**
   * Manager chat asks for an older month (owner, 25 Nov 2026 rule, now for Amazon too): fetch it, deliver in Notifications.
   * Last month and limits are answered by the Flipkart service before this is called.
   */
  async managerCa(orgId: string, period: string) {
    const have = await this.ca.files(orgId, 'AMAZON', period);
    if (have.every((f) => f.id)) { await this.notifyCa(orgId, period); return `The ${monthLabel(period)} Amazon CA files are ready: a download was put in the client's Notifications. Tell them to download it from the Notifications tab.`; }
    await this.start(null, orgId, period, 'manager-chat');
    return `Fetching the ${monthLabel(period)} Amazon CA files (Merchant Tax Report B2B and B2C, seller fee invoices) from Amazon now; usually within minutes. Tell the client they will get a notification with the download in the Notifications tab.`;
  }

  private async notifyCa(orgId: string, period: string) {
    await this.dispatch.emit({ type: 'ca.files_ready', organizationId: orgId, title: `${monthLabel(period)} Amazon CA files are ready`, body: `Merchant Tax Report (B2B and B2C) and seller fee invoices for ${monthLabel(period)}: one download for your CA.`, link: `/api/reports/ca-files.zip?mp=AMAZON&period=${period}`, data: { period, marketplace: 'AMAZON' } });
  }

  private async caDone(orgId: string, period: string) {
    await this.notifyCa(orgId, period);
    if (period !== lastMonthIst()) await this.agent.enqueue(orgId, `The ${monthLabel(period)} Amazon CA files the client asked for are ready as a download in their Notifications tab. Tell them briefly.`);
    const runs = await this.db.pipelineRun.findMany({ where: { organizationId: orgId, pipeline: 'CA_DOCUMENTATION', branch: 'AMAZON_CA', status: 'ACTIVE' } });
    for (const r of runs.filter((x) => (x.data as Record<string, string>)?.period === period)) {
      await this.pipelines.teamAdvance(null, orgId, r.id, {}).catch((e) => this.log.warn(`CA pipeline ${r.id}: ${(e as Error).message}`));
    }
    await this.audit.log({ action: 'portal_bot.ca_files', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { marketplace: 'AMAZON', period } });
  }

  private async save(orgId: string, period: string, f: FileSpec, buf: Buffer, ext: string) {
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const mime = ext === 'zip' ? 'application/zip' : ext === 'pdf' ? 'application/pdf' : 'text/csv';
    const name = `amazon-${LABEL[f.kind].toLowerCase().replace(/\s+/g, '-')}-${period}.${ext}`;
    const doc = await this.db.$transaction(async (tx) => {
      const fileKey = await this.storage.put(buf, tx);
      return tx.document.create({ data: { organizationId: orgId, kind: DOC_KIND[f.kind], title: `Amazon ${LABEL[f.kind]} ${monthLabel(period)}`, fileName: name, visibility: 'CLIENT', fileKey, sha256, mimeType: mime, sizeBytes: buf.length, uploadedById: 'portal-bot', periodMonth: new Date(`${period}-01T00:00:00Z`) } });
    });
    await this.audit.log({ action: 'document.upload', entity: 'Document', entityId: doc.id, organizationId: orgId, after: { kind: doc.kind, size: buf.length, sha256, by: 'portal-bot' } });
    return doc.id;
  }
}
