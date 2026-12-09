import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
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
      await this.openApply(page(), data.fsn);
      await snap('Apply for Brand Approval');
      // Document type (custom dropdown), then the file.
      await page().getByText(/please select the document/i).first().locator('xpath=following::*[self::select or @role="combobox" or contains(@class,"Select") or contains(@class,"select")][1]').first().click({ timeout: 10_000 });
      await page().getByText(DOC_OPTION[data.doc_type]).last().click({ timeout: 10_000 });
      const buf = await this.storage.get(doc.fileKey);
      await page().locator('input[type="file"]').first().setInputFiles({ name: doc.fileName, mimeType: doc.mimeType, buffer: buf }, { timeout: 15_000 });
      await page().waitForTimeout(4000);
      await snap('Document attached');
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
    await page.getByText(/apply for brand approval/i).first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(2000);
  }
}
