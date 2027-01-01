import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { StorageService } from '../documents/storage.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { PortalBotService, nextWaitMs } from './portal-bot.service';

/**
 * Flipkart "Download Listing File" (taught by the owner, 11 Dec 2026), a skill every client's manager has:
 * Listings → Active → Downloads → Download Listing File → Flipkart builds the file → Downloads → View Recent Downloads →
 * newest "Listing" row turns green → download. The file goes to the owner ↔ manager private chat (never to the client).
 */
const LISTINGS = 'https://seller.flipkart.com/index.html#dashboard/listings-management?listingState=ACTIVE';
const MENU = '[data-testid="trigger-menu-download-menu-btn"] button';
const OPT_LISTING = '[data-testid="option-item-Download Listing File-download-menu-btn"]';
const OPT_HISTORY = '[data-testid="option-item-View Recent Downloads-download-menu-btn"]';
const DRAWER = '[data-testid="download-upload-history-drawer"]';
const GIVE_UP_MS = 3 * 3_600_000;
interface Row { i: number; name: string; type: string; requested: string; at: number; done: boolean; button: boolean }
type Shot = { step: string; png: string };

@Injectable()
export class FlipkartListingFileService implements OnModuleInit {
  private readonly log = new Logger('FlipkartListingFile');
  private readonly busy = new Set<string>();
  readonly OPT_LISTING = OPT_LISTING;
  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly bot: PortalBotService,
    private readonly agent: ManagerAgentService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('flipkart_listing_file', (orgId) => this.start(orgId));
    // Checks are scheduled in memory: after a restart, pick up runs still waiting for Flipkart.
    setTimeout(() => {
      this.db.portalRun.findMany({ where: { kind: 'FLIPKART_LISTING_FILE', status: 'RUNNING', updatedAt: { gt: new Date(Date.now() - GIVE_UP_MS) } } })
        .then((runs) => runs.forEach((run, n) => this.later(run.id, run.organizationId, 0, 30_000 * (n + 1))))
        .catch((e) => this.log.warn(`resume: ${(e as Error).message}`));
    }, 60_000).unref();
  }

  /** Owner's wait rule: the browser is closed while Flipkart builds the file; a fresh one looks again later. */
  private later(runId: string, orgId: string, check: number, ms = nextWaitMs(check)) {
    setTimeout(() => {
      if (this.busy.has(orgId)) return this.later(runId, orgId, check, 30_000);
      this.busy.add(orgId);
      void this.run(runId, orgId, check + 1).finally(() => this.busy.delete(orgId));
    }, ms).unref();
  }

  /** Starts the download in the background; the file arrives in the owner chat. */
  async start(orgId: string): Promise<string> {
    if (!this.bot.configured) return 'The portal bot is not set up on this server, so the file cannot be downloaded now.';
    const acct = await this.db.marketplaceAccount.findFirst({ where: { organizationId: orgId, marketplace: 'FLIPKART' }, select: { id: true } });
    if (!acct) return 'This client has no Flipkart seller account recorded, so there is no listing file to download.';
    const waiting = await this.db.portalRun.findFirst({ where: { organizationId: orgId, kind: 'FLIPKART_LISTING_FILE', status: 'RUNNING', updatedAt: { gt: new Date(Date.now() - GIVE_UP_MS) } }, select: { id: true } });
    if (this.busy.has(orgId) || waiting) return 'A Flipkart listing file download is already running for this client; it will arrive here.';
    const run = await this.db.portalRun.create({ data: { organizationId: orgId, kind: 'FLIPKART_LISTING_FILE', status: 'RUNNING', input: { listingState: 'ACTIVE' } } });
    this.busy.add(orgId);
    void this.run(run.id, orgId).finally(() => this.busy.delete(orgId));
    return 'Started: the bot asked Flipkart for the Active listing file. Flipkart usually builds it in 2–10 minutes; the file will be posted here.';
  }

  /** check 0 = ask Flipkart for the file; check n = look at Downloads History once and download if it is ready. */
  private async run(runId: string, orgId: string, check = 0) {
    const shots: Shot[] = [];
    const snap = async (page: Page, step: string) => { const png = await page.screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
    const opened = await this.bot.openPage('ops-flipkart', orgId, 'STOCK_ITEMS');
    const page = opened.holder.page;
    try {
      await this.bot.flipkartLogin(page, orgId);
      await page.goto(LISTINGS, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await page.locator(MENU).first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(4000);
      await this.bot.dismissPopups(page);
      const prev = await this.db.portalRun.findUniqueOrThrow({ where: { id: runId }, select: { input: true, status: true } });
      if (prev.status !== 'RUNNING') return;
      const asked = Number((prev.input as { askedAt?: number }).askedAt ?? 0);
      if (!asked) {
        await this.menu(page, OPT_LISTING);
        await page.waitForTimeout(4000);
        await snap(page, 'Downloads → Download Listing File');
        await this.db.portalRun.update({ where: { id: runId }, data: { input: { listingState: 'ACTIVE', askedAt: Date.now() }, shots: shots as unknown as Prisma.InputJsonValue } });
        this.later(runId, orgId, 0); // first look after 30 seconds, browser closed meanwhile
        return;
      }
      // One look at the history: the newest Listing row requested after our click, green with a Download button.
      const mine = await this.ready(page, asked);
      if (!mine) {
        if (Date.now() - asked > GIVE_UP_MS) throw new Error('Flipkart did not finish the listing file within 3 hours');
        await this.db.portalRun.update({ where: { id: runId }, data: { error: `waiting for Flipkart (check ${check})` } });
        this.later(runId, orgId, check);
        return;
      }
      await snap(page, `Downloads History: ${mine.name} ready`);
      const name = mine.name;
      const { buf } = await this.downloadNamed(page, mine.i);
      const docId = await this.save(orgId, name, buf);
      await this.db.portalRun.update({ where: { id: runId }, data: { status: 'DONE', listingRef: docId, shots: shots as unknown as Prisma.InputJsonValue } });
      const doc = await this.db.document.findUniqueOrThrow({ where: { id: docId }, select: { id: true, fileName: true, mimeType: true } });
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', body: `Flipkart Active listing file ready (${Math.round(buf.length / 1024)} KB).`, attachments: [doc] as unknown as Prisma.InputJsonValue } });
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 1000);
      this.log.warn(`listing file ${orgId}: ${msg}`);
      await snap(page, 'Stopped here');
      await this.db.portalRun.update({ where: { id: runId }, data: { status: 'FAILED', error: msg, shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Flipkart listing file download failed: ${msg}. Screenshots are in Admin → Portal bot.` } }).catch(() => undefined);
    } finally { await opened.close(); }
  }

  /** Opens the Downloads menu and picks one item (a JS click: the menu button does not take Playwright clicks). */
  async menu(page: Page, item: string) {
    await page.locator(MENU).first().evaluate((e) => (e as HTMLElement).click());
    await page.locator(item).first().waitFor({ timeout: 15_000 });
    await page.locator(item).first().evaluate((e) => (e as HTMLElement).click());
  }

  /** The newest Listing row asked for after `asked`, once it is green with a Download button. */
  async ready(page: Page, asked: number): Promise<Row | null> {
    await this.menu(page, OPT_HISTORY);
    await page.locator(DRAWER).first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(3000);
    const mine = (await this.rows(page)).find((r) => /listing/i.test(r.type) && r.at >= asked - 3 * 60_000);
    return mine?.done && mine.button ? mine : null;
  }
  /** What the history drawer says, its upload side when it has one (for the log). */
  async history(page: Page): Promise<string> {
    await this.menu(page, OPT_HISTORY);
    const d = page.locator(DRAWER).first();
    await d.waitFor({ timeout: 30_000 });
    await d.getByText(/^(recent )?uploads?( history)?$/i).first().click({ timeout: 4000 }).catch(() => undefined);
    await page.waitForTimeout(3000);
    return (await d.innerText()).replace(/\s+/g, ' ').slice(0, 600);
  }

  /** Rows of Downloads History, newest first. Each row: document name, file type, "Requested On", green tick, Download button. */
  private rows(page: Page): Promise<Row[]> {
    return page.evaluate((drawerSel) => {
      const drawer = document.querySelector(drawerSel);
      if (!drawer) return [];
      const names = Array.from(drawer.querySelectorAll('div, span')).filter((e) => e.children.length === 0 && /\.(xlsx?|csv|zip)\s*$/i.test(e.textContent ?? ''));
      const out: Row[] = [];
      names.forEach((n, i) => {
        let row: Element | null = n;
        while (row && row !== drawer && row.children.length < 4) row = row.parentElement;
        if (!row || row === drawer) return;
        const cells = Array.from(row.children).map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim());
        const btn = Array.from(row.querySelectorAll('button')).find((b) => /download/i.test(b.querySelector('title')?.textContent ?? b.textContent ?? ''));
        if (btn) btn.setAttribute('data-sb-dl', String(i));
        // "11 December, 02:06 AM": shown in the browser's own time zone and without a year.
        const m = /(\d{1,2})\s+([A-Za-z]+),?\s+(\d{1,2}:\d{2}\s*[AP]M)/i.exec(cells[2] ?? '');
        let at = 0;
        if (m) {
          const y = new Date().getFullYear();
          at = Date.parse(`${m[1]} ${m[2]} ${y} ${m[3]}`) || 0;
          if (at > Date.now() + 86_400_000) at = Date.parse(`${m[1]} ${m[2]} ${y - 1} ${m[3]}`) || 0;
        }
        out.push({ i, name: cells[0] ?? '', type: cells[1] ?? '', requested: cells[2] ?? '', at, done: Boolean(row.querySelector('#CheckCircleSolidIcon')), button: Boolean(btn) });
      });
      return out;
    }, DRAWER);
  }

  /**
   * Clicks the row's Download button and gets the file. Flipkart opens the file link in a new window, which closes the
   * page under automation, so window.open is caught first and the link is fetched with the same signed-in session.
   */
  async downloadNamed(page: Page, i: number): Promise<{ buf: Buffer; name?: string }> {
    let name: string | undefined;
    const fromHeader = (h?: string) => { const m = /filename\*=(?:UTF-8'')?"?([^";]+)|filename="?([^";]+)/i.exec(h ?? ''); if (m) name ??= decodeURIComponent((m[1] ?? m[2]).trim()); };
    const ctx = page.context();
    const seen: string[] = [];
    const onReq = (r: { url(): string; resourceType(): string }) => { if (!/image|font|stylesheet|script/.test(r.resourceType())) seen.push(r.url()); };
    ctx.on('request', onReq);
    await page.evaluate(() => {
      const w = window as unknown as { __sbOpen: string[]; open: (u?: string | URL) => Window | null };
      w.__sbOpen = [];
      w.open = (u?: string | URL) => { w.__sbOpen.push(String(u ?? '')); return null; };
      document.addEventListener('click', (e) => {
        const a = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
        if (a && (a.target === '_blank' || a.hasAttribute('download'))) { w.__sbOpen.push(a.href); e.preventDefault(); }
      }, true);
    });
    const viaDownload = page.waitForEvent('download', { timeout: 20_000 }).then(async (d) => {
      name = d.suggestedFilename();
      const st = await d.createReadStream(); const parts: Buffer[] = []; for await (const c of st) parts.push(c as Buffer); return Buffer.concat(parts);
    }).catch(() => null);
    const viaResponse = ctx.waitForEvent('response', { timeout: 20_000, predicate: (r) => {
      const h = r.headers();
      return r.status() === 200 && (/attachment/i.test(h['content-disposition'] ?? '') || /excel|spreadsheet|octet-stream/i.test(h['content-type'] ?? ''));
    } }).then((r) => { fromHeader(r.headers()['content-disposition']); return r.body(); }).catch(() => null);
    await page.locator(`[data-sb-dl="${i}"]`).first().evaluate((e) => (e as HTMLElement).click());
    let buf = await Promise.race([viaDownload, viaResponse, page.waitForTimeout(8000).then(() => null)]).catch(() => null);
    const opened = await page.evaluate(() => (window as unknown as { __sbOpen?: string[] }).__sbOpen ?? []).catch(() => [] as string[]);
    ctx.off('request', onReq);
    if (!buf) {
      // The link Flipkart tried to open, else any request made after the click that looks like the file.
      const candidates = [...opened, ...seen.filter((u) => /download|\.xlsx?|export|file|s3|amazonaws|storage/i.test(u))].map((u) => { try { return new URL(u, page.url()).href; } catch { return ''; } }).filter((u) => /^https?:/.test(u));
      for (const u of [...new Set(candidates)]) {
        const r = await ctx.request.get(u, { timeout: 60_000 }).catch(() => null);
        if (!r || !r.ok()) continue;
        const b = await r.body();
        if (b.length > 50 && !/^\s*<(!doctype|html)/i.test(b.subarray(0, 200).toString())) { buf = b; fromHeader(r.headers()['content-disposition']); name ??= decodeURIComponent(new URL(u).pathname.split('/').pop() ?? ''); break; }
      }
      if (!buf) throw new Error(`Flipkart gave no listing file when Download was clicked (opened: ${opened.join(' ').slice(0, 300) || 'none'}; requests: ${seen.slice(-6).join(' ').slice(0, 600)})`);
    }
    return { buf, name };
  }

  private async save(orgId: string, flipkartName: string, buf: Buffer) {
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const zip = buf.subarray(0, 2).toString() === 'PK';
    const ext = zip ? (buf.includes(Buffer.from('xl/workbook')) ? 'xlsx' : 'zip') : buf.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0])) ? 'xls' : 'csv';
    const mime = { xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', zip: 'application/zip', xls: 'application/vnd.ms-excel', csv: 'text/csv' }[ext];
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const fileName = `flipkart-active-listings-${day}.${ext}`;
    const doc = await this.db.$transaction(async (tx) => {
      const fileKey = await this.storage.put(buf, tx);
      return tx.document.create({ data: { organizationId: orgId, kind: 'REPORT', title: `Flipkart listing file (Active) ${day}${flipkartName ? ` · ${flipkartName}` : ''}`, fileName, visibility: 'INTERNAL', fileKey, sha256, mimeType: mime, sizeBytes: buf.length, uploadedById: 'portal-bot' } });
    });
    await this.audit.log({ action: 'document.upload', entity: 'Document', entityId: doc.id, organizationId: orgId, after: { kind: 'REPORT', size: buf.length, sha256, by: 'portal-bot', what: 'flipkart_listing_file' } });
    return doc.id;
  }
}
