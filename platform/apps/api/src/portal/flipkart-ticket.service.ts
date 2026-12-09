import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Page } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import type { AuthUser } from '../auth/auth.types';
import { StorageService } from '../documents/storage.service';
import { DispatcherService } from '../connectors/dispatcher.service';
import { PipelineService } from '../chat/pipeline.service';
import { ChatService } from '../chat/chat.service';
import { PortalBotService } from './portal-bot.service';

/**
 * Flipkart seller-support ticket by the portal bot (owner, 9 Dec 2026). The manager understands the issue in Manager
 * Chat Support, collects what is needed (order ID, SKU, FSN, payment reference, screenshots) and drafts the ticket
 * (MARKETPLACE_SUPPORT pipeline, fields ticket_subject + ticket_description). At the team "raise" step the bot opens the
 * Help Center page the owner chose → Raise Ticket → fills Subject and Description → adds the client's chat files under
 * "Add More Files" → screenshot → Proceed (owner, 9 Dec 2026: no per-ticket approval). PORTAL_BOT_TICKET_REVIEW=on stops before
 * Proceed (status READY) until the owner approves in Admin → Portal bot. `PORTAL_BOT_TICKET=off` disables it.
 */
export const FK_TICKET_PAGE = 'https://seller.flipkart.com/index.html#dashboard/assistance/node/I_WANT_TO_RESCHEDULE_MY_PICK_UP';
const MAX_FILE = 9 * 1024 * 1024; // Flipkart: max 9 MB
const MAX_FILES = 5;
// The client often attaches the file to the very message that starts the request, i.e. before the run exists.
const FILE_LOOKBACK_MS = 30 * 60_000;
const FILE_WORDS = /attach|enclos|\bNOC\b|declaration|screenshot|photo|image|document|proof|invoice|letter|certificate/i;

export interface TicketInput { subject: string; description: string; documentIds: string[]; pipelineRunId?: string }

@Injectable()
export class FlipkartTicketService implements OnModuleInit {
  private readonly log = new Logger('FlipkartTicketBot');
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly storage: StorageService,
    private readonly dispatch: DispatcherService, private readonly pipelines: PipelineService, private readonly bot: PortalBotService, private readonly chat: ChatService,
  ) {}

  onModuleInit() {
    this.pipelines.teamStepListeners.push(async (run, stepKey) => {
      if (run.pipeline !== 'MARKETPLACE_SUPPORT' || run.branch !== 'FLIPKART_SUPPORT' || stepKey !== 'raise') return;
      if (!this.bot.configured || process.env.PORTAL_BOT_TICKET === 'off') return;
      await this.fromPipeline(run.id).catch((e) => this.log.warn(`ticket ${run.id}: ${(e as Error).message}`));
    });
    // The file the ticket needs arrived in chat: raise it now.
    this.chat.clientMessageListeners.push(async (orgId) => {
      const runs = await this.db.pipelineRun.findMany({ where: { organizationId: orgId, pipeline: 'MARKETPLACE_SUPPORT', branch: 'FLIPKART_SUPPORT', status: 'ACTIVE' } });
      for (const pr of runs) {
        if ((pr.data as Record<string, string>).ticket_waiting_file !== 'yes') continue;
        if (!(await this.clientDocs(pr)).length) continue;
        await this.db.pipelineRun.update({ where: { id: pr.id }, data: { data: { ...(pr.data as object), ticket_waiting_file: 'no' } } });
        await this.fromPipeline(pr.id).catch((e) => this.log.warn(`ticket ${pr.id}: ${(e as Error).message}`));
      }
    });
  }

  private async clientDocs(pr: { organizationId: string; createdAt: Date }) {
    const clientUsers = (await this.db.user.findMany({ where: { organizationId: pr.organizationId }, select: { id: true } })).map((u) => u.id);
    return this.db.document.findMany({ where: { organizationId: pr.organizationId, deletedAt: null, createdAt: { gte: new Date(pr.createdAt.getTime() - FILE_LOOKBACK_MS) }, uploadedById: { in: clientUsers } }, orderBy: { createdAt: 'asc' }, select: { id: true } });
  }

  /** The pipeline's draft + every file the client uploaded in chat since the run started. */
  async fromPipeline(pipelineRunId: string) {
    const pr = await this.db.pipelineRun.findUniqueOrThrow({ where: { id: pipelineRunId } });
    const d = pr.data as Record<string, string>;
    const docs = await this.clientDocs(pr);
    // The draft speaks of a file (NOC, screenshot, invoice…) but the client uploaded none: ask for it, never raise without it.
    if (!docs.length && FILE_WORDS.test(`${d.ticket_description ?? ''} ${d.issue_summary ?? ''}`)) {
      await this.db.pipelineRun.update({ where: { id: pr.id }, data: { data: { ...d, ticket_waiting_file: 'yes' } } });
      for (const l of this.pipelines.clientTurnListeners) await l(pr.organizationId, 'The Flipkart ticket mentions a file (document, NOC, screenshot or invoice), but the client has NOT uploaded any file here in chat since this request started, so nothing can be attached. If you said the files are attached, correct it now. Ask the client to upload that file here in chat (the paperclip). The ticket is raised automatically as soon as the file arrives.').catch(() => undefined);
      return { waitingForFile: true };
    }
    return this.prepare(pr.organizationId, { subject: d.ticket_subject ?? '', description: d.ticket_description ?? '', documentIds: docs.map((x) => x.id), pipelineRunId });
  }

  /** Admin test: any organisation, subject and description (nothing is submitted). */
  async test(u: AuthUser, b: { organizationId?: string; subject?: string; description?: string; documentIds?: string[] }) {
    if (!b?.organizationId || !b.subject?.trim() || !b.description?.trim()) throw new BadRequestException('organizationId, subject and description are required');
    const run = await this.prepare(b.organizationId, { subject: b.subject, description: b.description, documentIds: Array.isArray(b.documentIds) ? b.documentIds : [] });
    await this.audit.log({ actor: u, action: 'portal_bot.ticket_test', entity: 'PortalRun', entityId: run.id, organizationId: b.organizationId });
    return run;
  }

  /** Fill the form and stop before Proceed. */
  async prepare(organizationId: string, t: TicketInput) {
    const run = await this.db.portalRun.create({ data: { organizationId, kind: 'FLIPKART_TICKET', status: 'RUNNING', input: { mp: 'FLIPKART', sku: '', title: `Ticket: ${t.subject.slice(0, 80)}`, values: { ...t } } as unknown as Prisma.InputJsonValue } });
    // Auto-submit (owner, 9 Dec 2026): the bot clicks Proceed itself. PORTAL_BOT_TICKET_REVIEW=on restores the stop before Proceed.
    void this.run(run.id, process.env.PORTAL_BOT_TICKET_REVIEW !== 'on').catch((e) => this.log.warn(`ticket run ${run.id}: ${(e as Error).message}`));
    return { id: run.id, status: 'RUNNING' };
  }

  /** Owner approved the screenshots: fill again and click Proceed. */
  async approve(u: AuthUser, id: string) {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } });
    if (run.kind !== 'FLIPKART_TICKET') throw new BadRequestException('Not a ticket run');
    if (run.status !== 'READY') throw new BadRequestException(`Run is ${run.status}, not READY`);
    await this.db.portalRun.update({ where: { id }, data: { status: 'RUNNING', approvedById: u.id } });
    await this.audit.log({ actor: u, action: 'portal_bot.ticket_approved', entity: 'PortalRun', entityId: id, organizationId: run.organizationId });
    void this.run(id, true).catch((e) => this.log.warn(`ticket submit ${id}: ${(e as Error).message}`));
    return { id, status: 'RUNNING' };
  }

  private async run(id: string, submit: boolean) {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } });
    const t = (run.input as unknown as { values: TicketInput }).values;
    const shots: { step: string; png: string }[] = [];
    let close: (() => Promise<void>) | undefined;
    try {
      const subject = t.subject.replace(/\s+/g, ' ').trim();
      const description = t.description.trim();
      if (!subject || !description) throw new Error('Subject and description are required (the manager drafts them in chat)');
      const docs = (await this.db.document.findMany({ where: { id: { in: t.documentIds }, organizationId: run.organizationId, deletedAt: null } }));
      const files: { name: string; mimeType: string; buffer: Buffer }[] = [];
      const skipped: string[] = [];
      for (const d of docs) {
        if (files.length >= MAX_FILES) { skipped.push(`${d.fileName} (more than ${MAX_FILES} files)`); continue; }
        const buffer = await this.storage.get(d.fileKey);
        if (buffer.length > MAX_FILE) { skipped.push(`${d.fileName} (over 9 MB)`); continue; }
        files.push({ name: d.fileName, mimeType: d.mimeType, buffer });
      }
      const opened = await this.bot.openPage('ops-flipkart');
      close = opened.close;
      const page = () => opened.holder.page;
      const snap = async (step: string) => { const png = await page().screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
      await this.bot.flipkartLogin(page());
      await this.openForm(page());
      await page().locator('input[name="subject"]').fill(subject, { timeout: 10_000 });
      await page().locator('textarea[name="content"]').fill(description, { timeout: 10_000 });
      if (files.length) await this.attach(page(), files);
      await page().waitForTimeout(1500);
      await snap(submit ? 'Filled (approved)' : 'Filled: waiting for approval (Proceed not clicked)');
      const filled = [{ field: 'Subject', value: subject }, { field: 'Description', value: description }, { field: 'Files', value: files.map((f) => f.name).join(', ') || 'none' }];
      const missing = skipped.map((s) => ({ field: 'File', reason: s }));
      if (!submit) {
        await this.db.portalRun.update({ where: { id }, data: { status: 'READY', filled, missing, shots: shots as unknown as Prisma.InputJsonValue } });
        await this.dispatch.notifyStaff({ roles: ['SUPER_ADMIN'], organizationId: run.organizationId, type: 'portal_bot.ready', title: 'Flipkart ticket ready to raise', body: `"${subject}" is filled on Flipkart. Check the screenshot and approve in Admin → Portal bot.` }).catch(() => undefined);
        return;
      }
      const proceed = page().getByRole('button', { name: /^proceed$/i }).first();
      if (await proceed.isDisabled().catch(() => true)) throw new Error('Flipkart kept Proceed disabled after filling; check the screenshot');
      await proceed.click({ timeout: 10_000 });
      await page().waitForTimeout(6000);
      await snap('After Proceed');
      const text = (await page().locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
      const ticketId = /(?:ticket|request|reference)\s*(?:id|no\.?|number)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9-]{5,})/i.exec(text)?.[1];
      await this.db.portalRun.update({ where: { id }, data: { status: ticketId ? 'SUBMITTED' : 'FAILED', error: ticketId ? null : 'Proceed clicked, but no ticket ID on the page; check the screenshot and Help Center → My Tickets', listingRef: ticketId ? `Flipkart ticket ${ticketId}` : null, filled, shots: shots as unknown as Prisma.InputJsonValue } });
      await this.audit.log({ action: 'portal_bot.ticket_raised', entity: 'PortalRun', entityId: id, organizationId: run.organizationId, after: { subject, ticketId: ticketId ?? null, files: files.length } });
      if (ticketId && t.pipelineRunId) {
        await this.pipelines.teamAdvance(null, run.organizationId, t.pipelineRunId, { fields: { ticket_id: ticketId } });
        for (const l of this.pipelines.clientTurnListeners) await l(run.organizationId, `The Flipkart support ticket "${subject}" was raised. Ticket ID: ${ticketId}. Tell the client it is with Flipkart and you will update them when Flipkart replies. Do not promise a result or a date.`).catch(() => undefined);
      }
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 400);
      await this.db.portalRun.update({ where: { id }, data: { status: 'FAILED', error: msg, shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
      await this.dispatch.notifyStaff({ roles: ['OPERATIONS_MANAGER'], organizationId: run.organizationId, type: 'pipeline.team_step', title: 'Flipkart ticket: the bot could not fill it', body: `${msg}. Please raise it by hand (client's chat → Pipelines); screenshots in Admin → Portal bot.` }).catch(() => undefined);
    } finally { await close?.(); }
  }

  /** The owner's Help Center page → "Raise Ticket" → the Fill Details form. */
  private async openForm(page: Page) {
    await page.goto(FK_TICKET_PAGE, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(5000);
    await this.bot.dismissPopups(page);
    await page.getByRole('button', { name: /^raise ticket$/i }).first().click({ timeout: 20_000 });
    await page.locator('input[name="subject"]').waitFor({ timeout: 20_000 });
    await page.waitForTimeout(1000);
  }

  /** "Add More Files": a hidden file input if there is one, else the file chooser that "Add" opens. */
  private async attach(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) {
    const input = page.locator('input[type="file"]');
    if (await input.count()) await input.last().setInputFiles(files, { timeout: 15_000 });
    else {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 15_000 }), page.getByRole('button', { name: /^add$/i }).first().click()]);
      await chooser.setFiles(files);
    }
    await page.waitForTimeout(3000 + 1500 * files.length);
  }
}
