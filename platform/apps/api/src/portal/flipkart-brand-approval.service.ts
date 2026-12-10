import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { AuthUser } from '../auth/auth.types';
import { Prisma } from '@prisma/client';
import type { Page } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { StorageService } from '../documents/storage.service';
import { DispatcherService } from '../connectors/dispatcher.service';
import { PipelineService } from '../chat/pipeline.service';
import { PortalBotService } from './portal-bot.service';

/**
 * Flipkart brand approval by the portal bot (owner, 29 Nov 2026). The whole conversation stays in Manager Chat Support:
 * the manager collects brand, FSN and document type, the client uploads the document in chat and confirms Flipkart's
 * requirements (BRAND_APPROVAL pipeline). When the run reaches the team's "apply" step, the bot applies on Seller Hub
 * the way the owner taught it: Listings → Add New Listings → search the FSN → Apply for Approval → document type →
 * upload → Apply, then saves Flipkart's request ID (the manager tells the client). Anything unexpected: the team is told
 * and does the step by hand. NOT YET TESTED LIVE (bot browser minutes ran out on 28 Nov 2026).
 */
const LISTINGS = 'https://seller.flipkart.com/index.html#dashboard/listingsInProgress';
const DOC_OPTION: Record<string, RegExp> = { TMC: /trade ?mark/i, BAL: /authori[sz]ation/i, INVOICE: /invoice/i };
const DOC_NAME: Record<string, string> = { TMC: 'Trademark Certificate', BAL: 'Brand Authorisation Letter', INVOICE: 'Invoice' };

@Injectable()
export class FlipkartBrandApprovalService implements OnModuleInit {
  private readonly log = new Logger('FlipkartBrandApprovalBot');
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly storage: StorageService,
    private readonly dispatch: DispatcherService, private readonly pipelines: PipelineService, private readonly bot: PortalBotService,
  ) {}

  onModuleInit() {
    this.pipelines.teamStepListeners.push(async (run, stepKey) => {
      if (run.pipeline !== 'BRAND_APPROVAL' || run.branch !== 'FLIPKART_BRAND' || stepKey !== 'apply') return;
      if (!this.bot.configured || process.env.PORTAL_BOT_BRAND === 'off') return;
      await this.apply(run.id).catch((e) => this.log.warn(`brand approval ${run.id}: ${(e as Error).message}`));
    });
  }

  async apply(pipelineRunId: string) {
    const pr = await this.db.pipelineRun.findUniqueOrThrow({ where: { id: pipelineRunId } });
    const data = pr.data as Record<string, string>;
    // The client's document: the newest file they uploaded in chat since this run started.
    const clientUsers = (await this.db.user.findMany({ where: { organizationId: pr.organizationId }, select: { id: true } })).map((u) => u.id);
    const doc = await this.db.document.findFirst({ where: { organizationId: pr.organizationId, deletedAt: null, createdAt: { gte: new Date(pr.createdAt.getTime() - 30 * 60_000) }, uploadedById: { in: clientUsers } }, orderBy: { createdAt: 'desc' } });
    const run = await this.db.portalRun.create({ data: { organizationId: pr.organizationId, kind: 'FLIPKART_BRAND_APPROVAL', status: 'RUNNING', input: { mp: 'FLIPKART', sku: '', title: `Brand approval: ${data.brand_name ?? ''}`, fsn: data.fsn, values: { brand: data.brand_name, docType: data.doc_type, documentId: doc?.id ?? '' } } as Prisma.InputJsonValue } });
    const shots: { step: string; png: string }[] = [];
    let close: (() => Promise<void>) | undefined;
    try {
      if (!doc) throw new Error('No document from the client in this run');
      if (!DOC_OPTION[data.doc_type]) throw new Error(`Unknown document type ${data.doc_type}`);
      const opened = await this.bot.openPage('ops-flipkart');
      close = opened.close;
      const page = () => opened.holder.page;
      const snap = async (step: string) => { const png = await page().screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
      await this.bot.flipkartLogin(page());
      await this.fillForm(page(), data.fsn, data.doc_type, { name: doc.fileName, mimeType: doc.mimeType, buffer: await this.storage.get(doc.fileKey) }, snap);
      await page().getByRole('button', { name: /^apply$/i }).first().click({ timeout: 15_000 });
      await page().waitForTimeout(6000);
      await snap('After Apply');
      const text = (await page().locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
      const requestId = /Request Id\s*(\d{5,})/i.exec(text)?.[1];
      if (!requestId) throw new Error('Applied, but Flipkart\'s request ID was not found on the page; check the screenshot');
      if (/draft/i.test(/Approval Status\s*(\w+)/i.exec(text)?.[1] ?? '')) throw new Error(`Request ${requestId} is still a Draft after Apply; check the screenshot`);
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'SUBMITTED', listingRef: `Brand approval request ${requestId}`, shots: shots as unknown as Prisma.InputJsonValue, filled: [{ field: 'Brand', value: data.brand_name }, { field: 'Document', value: `${DOC_NAME[data.doc_type]} (${doc.fileName})` }, { field: 'Request ID', value: requestId }] } });
      await this.audit.log({ action: 'portal_bot.brand_approval_applied', entity: 'PipelineRun', entityId: pr.id, organizationId: pr.organizationId, after: { brand: data.brand_name, requestId, docType: data.doc_type } });
      await this.pipelines.teamAdvance(null, pr.organizationId, pr.id, { fields: { request_id: requestId } });
      for (const l of this.pipelines.clientTurnListeners) await l(pr.organizationId, `Brand approval for "${data.brand_name}" was applied on Flipkart with the client's ${DOC_NAME[data.doc_type]}. Flipkart request ID: ${requestId}. Tell the client it is now under Flipkart's review and you will update them when Flipkart decides. Do not promise approval or a date.`).catch(() => undefined);
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 400);
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: msg, shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
      await this.dispatch.notifyStaff({ roles: ['OPERATIONS_MANAGER'], organizationId: pr.organizationId, type: 'pipeline.team_step', title: 'Brand approval: the bot could not apply', body: `${msg}. Please apply by hand (client's chat → Pipelines) — screenshots in Admin → Portal bot.` });
    } finally { await close?.(); }
  }

  /**
   * Dry run (admin test): the same steps on a real FSN with a placeholder PDF, stopping BEFORE "Apply".
   * Nothing is sent to Flipkart; the run ends READY with screenshots and cannot be approved.
   */
  async test(u: AuthUser, b: { organizationId?: string; fsn?: string; docType?: string; brand?: string }) {
    if (!b?.organizationId || !/^[A-Z0-9]{16}$/.test(b.fsn ?? '') || !DOC_OPTION[b.docType ?? '']) throw new BadRequestException('organizationId, a 16-character FSN and docType (TMC | BAL | INVOICE) are required');
    const run = await this.db.portalRun.create({ data: { organizationId: b.organizationId, kind: 'FLIPKART_BRAND_APPROVAL', status: 'RUNNING', input: { mp: 'FLIPKART', sku: '', title: `Brand approval DRY RUN: ${b.brand ?? b.fsn}`, fsn: b.fsn, values: { brand: b.brand ?? '', docType: b.docType, dryRun: true } } as Prisma.InputJsonValue } });
    await this.audit.log({ actor: u, action: 'portal_bot.brand_approval_test', entity: 'PortalRun', entityId: run.id, organizationId: b.organizationId, after: { fsn: b.fsn, docType: b.docType } });
    void (async () => {
      const shots: { step: string; png: string }[] = [];
      let close: (() => Promise<void>) | undefined;
      try {
        const opened = await this.bot.openPage('ops-flipkart');
        close = opened.close;
        const page = () => opened.holder.page;
        const snap = async (step: string) => { const png = await page().screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
        await this.bot.flipkartLogin(page());
        await this.fillForm(page(), b.fsn!, b.docType!, { name: 'solluna-dry-run.pdf', mimeType: 'application/pdf', buffer: await placeholderPdf() }, snap);
        const apply = page().getByRole('button', { name: /^apply$/i }).first();
        const ready = await apply.isVisible({ timeout: 5000 }).catch(() => false);
        await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'READY', error: ready ? 'Dry run: stopped before Apply (nothing sent to Flipkart)' : 'Dry run: form filled, but the Apply button was not found; check the screenshot', shots: shots as unknown as Prisma.InputJsonValue, filled: [{ field: 'FSN', value: b.fsn }, { field: 'Document type', value: DOC_NAME[b.docType!] }, { field: 'File', value: 'solluna-dry-run.pdf (placeholder)' }, { field: 'Apply button', value: ready ? 'found, NOT clicked' : 'not found' }] } });
      } catch (e) {
        await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: (e as Error).message.split('\n')[0].slice(0, 400), shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
      } finally { await close?.(); }
    })().catch((e) => this.log.warn(`brand dry run ${run.id}: ${(e as Error).message}`));
    return { id: run.id, status: 'RUNNING' };
  }

  /** FSN → Apply for Approval → document type → upload. Stops before "Apply". */
  private async fillForm(page: Page, fsn: string, docType: string, file: { name: string; mimeType: string; buffer: Buffer }, snap: (step: string) => Promise<void>) {
    await this.openApply(page, fsn);
    await snap('Apply for Brand Approval');
    // Document type (custom dropdown), then the file.
    await page.getByText(/please select the document/i).first().locator('xpath=following::*[self::select or @role="combobox" or contains(@class,"Select") or contains(@class,"select")][1]').first().click({ timeout: 10_000 });
    await snap('Document type list');
    await page.getByText(DOC_OPTION[docType]).last().click({ timeout: 10_000 });
    await page.locator('input[type="file"]').first().setInputFiles(file, { timeout: 15_000 });
    await page.waitForTimeout(4000);
    await snap('Document attached');
  }

  /** Listings in Progress → the FSN → "Apply for Approval" (as the owner taught). */
  private async openApply(page: Page, fsn: string) {
    await page.goto(LISTINGS, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(8000);
    await this.bot.dismissPopups(page);
    const search = page.locator('input[placeholder^="Search by Brand, FSN"]').first();
    await search.click({ timeout: 15_000 });
    await search.fill('');
    await search.pressSequentially(fsn, { delay: 50 });
    await page.keyboard.press('Enter');
    await page.waitForTimeout(7000);
    await this.bot.dismissPopups(page);
    const apply = page.getByRole('button', { name: /apply for (brand )?approval/i }).or(page.getByText(/apply for (brand )?approval/i)).first();
    if (!(await apply.isVisible({ timeout: 10_000 }).catch(() => false))) {
      if (await page.getByText(/start selling/i).first().isVisible().catch(() => false)) throw new Error(`FSN ${fsn} shows START SELLING: the brand looks approved already for this seller`);
      throw new Error(`"Apply for Approval" not found for FSN ${fsn}`);
    }
    await apply.click({ timeout: 10_000 });
    // Flipkart opens either the brand form or, for gated categories (e.g. edible oil), "Apply for Vertical Approval"
    // with category-specific questions. The bot handles only the brand form.
    const brand = page.getByText(/apply for brand approval/i).first();
    const vertical = page.getByText(/apply for vertical approval/i).first();
    await brand.or(vertical).first().waitFor({ timeout: 30_000 });
    if (await vertical.isVisible().catch(() => false)) {
      const v = /\bVertical\s+(?!approval)([a-z][a-z_ ]{1,40}?)(?=\s+[A-Z]|$)/.exec((await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' '))?.[1]?.trim();
      throw new Error(`FSN ${fsn} needs CATEGORY approval${v ? ` (${v})` : ''}, not brand approval: Flipkart asks category questions and documents. Please do it by hand`);
    }
    await page.waitForTimeout(2000);
  }
}

/** One-page placeholder PDF for dry runs (never submitted). */
async function placeholderPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const pg = doc.addPage([595, 842]);
  pg.drawText('SOLLUNA dry run - not a real document', { x: 60, y: 760, size: 16, font: await doc.embedFont(StandardFonts.Helvetica) });
  return Buffer.from(await doc.save());
}
