import { BadRequestException, Injectable, Logger, OnModuleInit, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Page } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import type { AuthUser } from '../auth/auth.types';
import { StorageService } from '../documents/storage.service';
import { DispatcherService } from '../connectors/dispatcher.service';
import { PipelineService } from '../chat/pipeline.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { ChatService } from '../chat/chat.service';
import Anthropic from '@anthropic-ai/sdk';
import { PortalBotService } from './portal-bot.service';
import { AGENT_MODEL, PRICE } from '../chat/manager-agent.service';
import { pace } from '../common/pace';
import { quietHour } from './daily-check';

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

const firstThread = (run: { input: unknown; filled: unknown; createdAt: Date }): ThreadMsg[] => {
  const v = (run.input as { values: TicketInput }).values;
  const files = ((run.filled as { field: string; value: string }[] | null) ?? []).find((f) => f.field === 'Files')?.value;
  return [{ from: 'SOLLUNA', at: run.createdAt.toISOString(), text: `${v.subject}\n\n${v.description}`, files: files && files !== 'none' ? files.split(', ') : [] }];
};
/** Runs raised before tracking existed carry the ticket ID only in listingRef. */
const trackOf = (run: { input: unknown; listingRef: string | null }): Track | undefined => (run.input as { track?: Track }).track ?? (/Flipkart ticket (\S+)/.exec(run.listingRef ?? '') ? { ticketId: /Flipkart ticket (\S+)/.exec(run.listingRef ?? '')![1], status: 'Open', lastAgentAt: '', closed: false, slot: '' } : undefined);
interface ThreadMsg { from: 'SOLLUNA' | 'FLIPKART'; at: string; text: string; files?: string[] }
interface Track { ticketId: string; status: string; lastAgentAt: string; closed: boolean; slot: string; notified?: boolean; thread?: ThreadMsg[]; need?: Need; followUpAt?: string; reopen?: boolean; reopens?: number }
/** What Flipkart asked for that only the client has; `sendingAt` while the bot is putting the client's answer on the ticket. */
interface Need { text: string; since: string; sendingAt?: string }
/** A resolved ticket has no reply box; "I still need help with this ticket" opens it again (owner, 1 Jan 2027), as long as Flipkart offers it. */
const STILL = /i still need help with this ticket/i;
const MAX_REOPENS = 3; // by itself; after that the owner decides
const isClosed = (status: string) => /resolved|closed/i.test(status);
/** The latest 10 AM / 6 PM (IST) check that should have happened, e.g. 2027-01-01-10. */
export function ticketSlot(now: Date): string {
  const ist = new Date(now.getTime() + 330 * 60_000), h = ist.getUTCHours();
  return h >= 18 ? `${ist.toISOString().slice(0, 10)}-18` : h >= 10 ? `${ist.toISOString().slice(0, 10)}-10` : `${new Date(ist.getTime() - 86_400_000).toISOString().slice(0, 10)}-18`;
}
export interface TicketInput { subject: string; description: string; documentIds: string[]; pipelineRunId?: string }

/** Owner rule (12 Dec 2026): ticket text never ends with a "Seller account: FLIPKART <store>" line. */
const stripSellerLine = (t: string) => t.replace(/\s*\n?\s*Seller account:[^\n]*$/gim, '').trim();

const MANAGER_FOLLOWS_UP = process.env.TICKET_MANAGER_FOLLOWUP !== 'off';

@Injectable()
export class FlipkartTicketService implements OnModuleInit {
  private readonly log = new Logger('FlipkartTicketBot');
  private readonly bootedAt = new Date();
  private readonly raising = new Set<string>();
  private readonly failedChecks = new Map<string, number>();
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly storage: StorageService,
    private readonly dispatch: DispatcherService, private readonly pipelines: PipelineService, private readonly bot: PortalBotService, private readonly chat: ChatService,
    private readonly agent: ManagerAgentService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('reply_flipkart_ticket', (orgId, input) => this.ownerReply(orgId, input as { ticket_id?: string; message?: string; attach_files?: boolean }));
    this.agent.ownerActions.set('send_to_flipkart_ticket', (orgId, input) => this.clientReply(orgId, input as { ticket_id?: string; message?: string }));
    // The client's manager knows in every turn what Flipkart still waits for.
    this.agent.factProviders.push(async (orgId) => {
      const rows = await this.waiting(orgId);
      const shut = (await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: 'FLIPKART_TICKET', status: 'SUBMITTED', updatedAt: { gte: new Date(Date.now() - 14 * 86_400_000) } }, orderBy: { createdAt: 'desc' }, take: 5 }))
        .map((run) => ({ run, tr: trackOf(run) })).filter((x) => x.tr?.closed && x.tr.reopen === false)
        .map(({ run, tr }) => `Flipkart ticket ${tr!.ticketId} ("${(run.input as unknown as { values: TicketInput }).values.subject}") was closed by Flipkart (${tr!.status}): no answer or file can be put on it any more. If the problem is still there, offer a NEW ticket (MARKETPLACE_SUPPORT) that names this one.`);
      const facts = rows.length ? rows.map(({ run, tr }) => `Flipkart ticket ${tr.ticketId} ("${(run.input as unknown as { values: TicketInput }).values.subject}") waits for the client since ${tr.need!.since.slice(0, 10)}: ${tr.need!.text}${tr.need!.sendingAt ? ' (their answer is being sent to Flipkart now)' : ' When the client gives it (text or files in this chat), use send_to_flipkart_ticket.'}`) : [];
      return [...facts, ...shut].join('\n') || null;
    });
    if (process.env.TICKET_WATCH !== 'off') pace.every(10 * 60_000, () => this.tick().catch((e) => this.log.warn(`ticket watch: ${(e as Error).message}`)));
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
    const since = new Date(pr.createdAt.getTime() - FILE_LOOKBACK_MS);
    const fromClient = await this.db.document.findMany({ where: { organizationId: pr.organizationId, deletedAt: null, createdAt: { gte: since }, uploadedById: { in: clientUsers } }, orderBy: { createdAt: 'asc' }, select: { id: true } });
    // Proof the owner attached in the private owner ↔ manager chat (owner, 11 Dec 2026), e.g. a reconciliation and its reports.
    const owner = await this.db.ownerMessage.findMany({ where: { organizationId: pr.organizationId, sender: 'OWNER', createdAt: { gte: since } }, orderBy: { createdAt: 'asc' }, select: { attachments: true } });
    const ownerIds = owner.flatMap((m) => ((m.attachments ?? []) as { id?: string }[]).map((a) => a.id)).filter((x): x is string => Boolean(x));
    const ok = ownerIds.length ? await this.db.document.findMany({ where: { id: { in: ownerIds }, organizationId: pr.organizationId, deletedAt: null }, select: { id: true } }) : [];
    return [...fromClient, ...ownerIds.filter((id) => ok.some((d) => d.id === id)).map((id) => ({ id }))].filter((d, i, all) => all.findIndex((x) => x.id === d.id) === i);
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
    t = { ...t, description: stripSellerLine(t.description) };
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

  /**
   * Work cut off by a server restart (1 Jan 2027): a ticket not yet sent is filled again (twice at most); one where Proceed was already
   * pressed is never sent again, a person looks. A manager's answer to Flipkart that was cut off starts again, unless a reply went out.
   */
  async recover() {
    const cut = await this.db.portalRun.findMany({ where: { kind: 'FLIPKART_TICKET', status: 'RUNNING', createdAt: { lt: this.bootedAt } } });
    for (const run of cut) {
      if (this.raising.has(run.id)) continue;
      const input = run.input as unknown as { values: TicketInput; proceedAt?: string; tries?: number };
      if (input.proceedAt || (input.tries ?? 0) >= 2) {
        const error = input.proceedAt ? 'The server restarted right after Proceed was pressed. Check Help Center → My Tickets before raising it again.' : 'The server restarted while the ticket was being filled, twice.';
        await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error } });
        await this.notRaised(run.organizationId, input.values.subject, error);
        continue;
      }
      await this.db.portalRun.update({ where: { id: run.id }, data: { input: { ...input, tries: (input.tries ?? 0) + 1 } as unknown as Prisma.InputJsonValue } });
      void this.run(run.id, Boolean(run.approvedById) || process.env.PORTAL_BOT_TICKET_REVIEW !== 'on').catch((e) => this.log.warn(`ticket run ${run.id}: ${(e as Error).message}`));
    }
    const open = await this.db.portalRun.findMany({ where: { kind: 'FLIPKART_TICKET', status: 'SUBMITTED', updatedAt: { gte: new Date(Date.now() - 3 * 86_400_000) } } });
    for (const run of open) {
      const tr = trackOf(run), at = tr?.followUpAt ? new Date(tr.followUpAt) : null;
      if (!at || at >= this.bootedAt || this.raising.has(run.id)) continue;
      const sent = await this.db.portalRun.findFirst({ where: { organizationId: run.organizationId, kind: 'FLIPKART_TICKET_REPLY', createdAt: { gte: at }, input: { path: ['ticketId'], equals: tr!.ticketId } }, select: { id: true } });
      if (sent) await this.setFollowUp(run.id, undefined); else await this.followUp(run.id);
    }
  }
  private async setFollowUp(id: string, followUpAt: string | undefined) {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } }), tr = trackOf(run);
    if (tr) await this.db.portalRun.update({ where: { id }, data: { input: { ...(run.input as object), track: { ...tr, followUpAt } } as unknown as Prisma.InputJsonValue } });
  }
  /** The manager reads Flipkart's latest answer and replies, or, on a ticket Flipkart has closed, says what is next. In the background. */
  private async followUp(id: string): Promise<boolean> {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } }), tr = trackOf(run);
    const last = [...(tr?.thread ?? [])].reverse().find((m) => m.from === 'FLIPKART');
    if (!tr || !last || this.raising.has(id)) return false;
    this.raising.add(id);
    const started = new Date();
    await this.setFollowUp(id, started.toISOString());
    void this.agent.ticketFollowUp(run.organizationId, { ticketId: tr.ticketId, subject: (run.input as unknown as { values: TicketInput }).values.subject, text: last.text, asked: (run.input as unknown as { values: TicketInput }).values.description, status: tr.status,
      closed: isClosed(tr.status) && (!tr.reopen || (tr.reopens ?? 0) >= MAX_REOPENS) ? tr.status : undefined, canReopen: isClosed(tr.status) && Boolean(tr.reopen), reopens: tr.reopens ?? 0 })
      .catch((e) => this.log.warn(`ticket follow-up ${tr.ticketId}: ${(e as Error).message}`))
      .finally(() => { this.raising.delete(id); void this.settle(id, started).catch(() => undefined); });
    return true;
  }
  /** After the manager's work: a resolved ticket nobody wanted to open again is finished. */
  private async settle(id: string, since: Date) {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } }), tr = trackOf(run);
    if (!tr) return;
    const tried = await this.db.portalRun.findFirst({ where: { organizationId: run.organizationId, kind: 'FLIPKART_TICKET_REPLY', createdAt: { gte: since }, input: { path: ['ticketId'], equals: tr.ticketId } }, select: { id: true } });
    await this.db.portalRun.update({ where: { id }, data: { input: { ...(run.input as object), track: { ...tr, followUpAt: undefined, closed: tr.closed || (isClosed(tr.status) && !tried && !tr.need) } } as unknown as Prisma.InputJsonValue } });
  }
  private async notRaised(orgId: string, subject: string, why: string) {
    this.log.warn(`ticket not raised: ${why.slice(0, 200)}`);
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Flipkart ticket "${subject.slice(0, 120)}" was NOT raised: ${why.slice(0, 400)} Screenshots: Admin → Portal bot.` } }).catch(() => undefined);
  }

  private async run(id: string, submit: boolean) {
    this.raising.add(id);
    try { await this.fill(id, submit); } finally { this.raising.delete(id); }
  }
  private async fill(id: string, submit: boolean) {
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
      const opened = await this.bot.openPage('ops-flipkart', run.organizationId, 'TICKETS');
      close = opened.close;
      const page = () => opened.holder.page;
      const snap = async (step: string) => { const png = await page().screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
      await this.bot.flipkartLogin(page(), run.organizationId);
      await this.openForm(page());
      await page().locator('input[name="subject"]').fill(subject, { timeout: 10_000 });
      await page().locator('textarea[name="content"]').fill(description, { timeout: 10_000 });
      await this.setCallback(page());
      if (files.length) await this.attach(page(), files);
      await page().waitForTimeout(1500);
      await snap(submit ? 'Filled (approved)' : 'Filled: waiting for approval (Proceed not clicked)');
      const filled = [{ field: 'Subject', value: subject }, { field: 'Description', value: description }, { field: 'Callback number', value: (process.env.TICKET_CALLBACK_NUMBER ?? '8799133650') }, { field: 'Files', value: files.map((f) => f.name).join(', ') || 'none' }];
      const missing = skipped.map((s) => ({ field: 'File', reason: s }));
      if (!submit) {
        await this.db.portalRun.update({ where: { id }, data: { status: 'READY', filled, missing, shots: shots as unknown as Prisma.InputJsonValue } });
        await this.dispatch.notifyStaff({ roles: ['SUPER_ADMIN'], organizationId: run.organizationId, type: 'portal_bot.ready', title: 'Flipkart ticket ready to raise', body: `"${subject}" is filled on Flipkart. Check the screenshot and approve in Admin → Portal bot.` }).catch(() => undefined);
        return;
      }
      const proceed = page().getByRole('button', { name: /^proceed$/i }).first();
      if (await proceed.isDisabled().catch(() => true)) throw new Error('Flipkart kept Proceed disabled after filling; check the screenshot');
      const input = { ...(run.input as object), proceedAt: new Date().toISOString() }; // from here on it is never sent again by itself
      await this.db.portalRun.update({ where: { id }, data: { input: input as unknown as Prisma.InputJsonValue } });
      await proceed.click({ timeout: 10_000 });
      await page().waitForTimeout(6000);
      await snap('After Proceed');
      const text = (await page().locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
      const ticketId = /(?:ticket|request|reference)\s*(?:id|no\.?|number)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9-]{5,})/i.exec(text)?.[1];
      await this.db.portalRun.update({ where: { id }, data: { status: ticketId ? 'SUBMITTED' : 'FAILED', error: ticketId ? null : 'Proceed clicked, but no ticket ID on the page; check the screenshot and Help Center → My Tickets', listingRef: ticketId ? `Flipkart ticket ${ticketId}` : null, filled, shots: shots as unknown as Prisma.InputJsonValue } });
      await this.audit.log({ action: 'portal_bot.ticket_raised', entity: 'PortalRun', entityId: id, organizationId: run.organizationId, after: { subject, ticketId: ticketId ?? null, files: files.length } });
      if (!ticketId) await this.notRaised(run.organizationId, subject, 'Proceed was pressed but Flipkart showed no ticket ID. Check Help Center → My Tickets before raising it again.');
      if (ticketId) {
        // Updates live in Notifications → Tickets, not in chat (owner, 9 Dec 2026).
        await this.dispatch.emit({ type: 'ticket.created', organizationId: run.organizationId, title: `Flipkart ticket raised · ${ticketId}`, body: `${subject}. Flipkart usually replies within 24 hours. SOLLUNA checks it every day at 10 AM and 6 PM and posts every update here.` }).catch(() => undefined);
        await this.db.portalRun.update({ where: { id }, data: { input: { ...input, track: { ticketId, status: 'Open', lastAgentAt: '', closed: false, slot: '', notified: true, thread: [{ from: 'SOLLUNA', at: new Date().toISOString(), text: `${subject}\n\n${description}`, files: files.map((f) => f.name) }] } } as Prisma.InputJsonValue } });
      }
      if (ticketId && t.pipelineRunId) {
        await this.pipelines.teamAdvance(null, run.organizationId, t.pipelineRunId, { fields: { ticket_id: ticketId } }).catch(() => undefined);
        await this.db.pipelineRun.updateMany({ where: { id: t.pipelineRunId, status: 'ACTIVE' }, data: { status: 'DONE' } });
        for (const l of this.pipelines.clientTurnListeners) await l(run.organizationId, `The Flipkart support ticket "${subject}" was raised. Ticket ID: ${ticketId}. Tell the client in one or two lines: this is their ticket ID, and every update from Flipkart will appear in Notifications → Tickets (not in this chat). Do not promise a result or a date.`).catch(() => undefined);
      }
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 2000);
      await this.db.portalRun.update({ where: { id }, data: { status: 'FAILED', error: msg, shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
      await this.notRaised(run.organizationId, t.subject, msg);
      await this.dispatch.notifyStaff({ roles: ['OPERATIONS_MANAGER'], organizationId: run.organizationId, type: 'pipeline.team_step', title: 'Flipkart ticket: the bot could not fill it', body: `${msg}. Please raise it by hand (client's chat → Pipelines); screenshots in Admin → Portal bot.` }).catch(() => undefined);
    } finally { await close?.(); }
  }

  /** The owner's Help Center page → "Raise Ticket" → the Fill Details form. */
  /** Callback number on every ticket (owner, 11 Dec 2026): SOLLUNA's own number instead of the one Flipkart pre-fills. */
  private async setCallback(page: Page) {
    const want = (process.env.TICKET_CALLBACK_NUMBER ?? '8799133650').replace(/\D/g, '').slice(-10);
    const input = page.locator('input[name="CALLBACK_NUMBER"]').first();
    if (!(await input.isVisible().catch(() => false))) {
      const block = page.locator('div:has(> div > span:has-text("Callback Number"))').last();
      const ok = await block.locator('button:text-is("Edit")').first().evaluate((e) => { (e as HTMLElement).click(); return true; }).catch(() => false);
      if (!ok) throw new Error('Callback Number "Edit" not found on the ticket form');
      await input.waitFor({ timeout: 10_000 });
    }
    await input.fill(want, { timeout: 10_000 });
    const got = (await input.inputValue().catch(() => '')).replace(/\D/g, '');
    if (got !== want) throw new Error(`Callback number not set (wanted ${want}, form shows ${got || 'nothing'})`);
  }

  private async openForm(page: Page) {
    await page.goto(FK_TICKET_PAGE, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(5000);
    await this.bot.dismissPopups(page);
    await page.getByRole('button', { name: /^raise ticket$/i }).first().click({ timeout: 20_000 });
    await page.locator('input[name="subject"]').waitFor({ timeout: 20_000 });
    await page.waitForTimeout(1000);
  }

  /** "Add More Files": a hidden file input if there is one, else the file chooser that "Add" opens. */
  /** Flipkart's file box takes one file at a time (seen 11 Dec 2026): one by one, and each name must show before Proceed. */
  private async attach(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) {
    // Flipkart shows "N Files Added" under Add More Files once each upload is taken.
    const uploadedCount = () => page.evaluate(() => {
      // One file: its name shows after "Add More Files". Two or more: "N Files Added".
      const t = document.body.textContent ?? '';
      const m = t.match(/(\d+)\s+Files?\s+Added/i);
      if (m) return Number(m[1]);
      const i = t.indexOf('Add More Files');
      return i >= 0 && /\.(pdf|jpe?g|png|docx?|csv|xlsx?|xlsm|bmp)/i.test(t.slice(i, i + 300)) ? 1 : 0;
    });
    let n = await uploadedCount();
    for (const f of files) {
      const input = page.locator('input[type="file"]');
      if (await input.count()) await input.last().setInputFiles([f], { timeout: 15_000 });
      else {
        const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 15_000 }), page.getByRole('button', { name: /^add$/i }).first().click()]);
        await chooser.setFiles([f]);
      }
      // Long names are cut on screen, so the upload count is checked: one more uploaded file row each time.
      const before = n;
      await page.waitForTimeout(3000);
      for (let i = 0; i < 20 && (n = await uploadedCount()) <= before; i++) await page.waitForTimeout(1000);
      if (n <= before) {
        const near = await page.evaluate(() => {
          const inp = document.querySelector('input[type="file"]');
          let el: Element | null = inp; for (let i = 0; i < 2 && el?.parentElement; i++) el = el.parentElement;
          const html = (el?.outerHTML ?? '').replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/ class="[^"]*"/g, '').slice(0, 900);
          const txt = (document.querySelector('textarea[name="content"]')?.closest('form') ?? document.body).textContent ?? '';
          return `${html} | text after description: ${txt.slice(txt.indexOf('Add')).slice(0, 600)}`;
        }).catch(() => '');
        throw new Error(`Flipkart did not take file ${files.indexOf(f) + 1}/${files.length} ${f.name} (count ${n}) | upload area: ${near}`);
      }
    }
  }

  // ───────── Ticket replies (owner, 9 Dec 2026): every day at 10 AM and 6 PM IST ─────────

  private watching = false;
  /** In the 10:00 and 18:00 IST hours, once per ticket; a check missed then (server down or restarted) is made up at the next free hour. */
  async tick(now = new Date()) {
    if (!this.bot.configured || process.env.PORTAL_BOT_TICKET === 'off') return;
    await this.recover();
    const h = new Date(now.getTime() + 5.5 * 3_600_000).getUTCHours();
    if (h === 10 || h === 18 || quietHour(now)) await this.checkAll(ticketSlot(now));
  }

  /** Every open Flipkart ticket, one by one. `slot` = once per slot; null = now (admin). */
  async checkAll(slot: string | null) {
    if (this.watching || !this.bot.configured || process.env.PORTAL_BOT_TICKET === 'off') return { checked: 0 };
    this.watching = true;
    let checked = 0;
    try {
      const runs = await this.db.portalRun.findMany({ where: { kind: 'FLIPKART_TICKET', status: 'SUBMITTED' }, orderBy: { createdAt: 'asc' } });
      for (const run of runs) {
        const tr = trackOf(run);
        if (!tr?.ticketId || (slot && tr.slot === slot)) continue;
        // Closed before the bot knew how to open a ticket again, with Flipkart's answer as the last word: looked at once more.
        if (tr.closed && !(tr.reopen === undefined && tr.thread?.[tr.thread.length - 1]?.from === 'FLIPKART' && run.updatedAt > new Date(Date.now() - 14 * 86_400_000))) continue;
        const key = `${run.id}:${slot}`, fails = this.failedChecks.get(key) ?? 0;
        if (slot && fails >= 3) continue;
        await this.checkOne(run.id, slot ?? `manual-${Date.now()}`).catch(async (e) => {
          this.log.warn(`ticket check ${tr.ticketId}: ${(e as Error).message}`);
          this.failedChecks.set(key, fails + 1);
          if (slot && fails === 2) await this.db.ownerMessage.create({ data: { organizationId: run.organizationId, sender: 'MANAGER', kind: 'alert', body: `Flipkart ticket ${tr.ticketId} could not be read, three tries: ${(e as Error).message.split('\n')[0].slice(0, 300)}. Next try at the next check (10 AM / 6 PM).` } }).catch(() => undefined);
        });
        checked++;
      }
    } finally { this.watching = false; }
    return { checked };
  }

  async checkOne(id: string, slot: string) {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } });
    const input = run.input as unknown as { values: TicketInput; track: Track };
    const tr = trackOf(run)!;
    // Flipkart support pipelines end once the ticket is raised; older runs still waiting on a review step are closed here.
    // Raised before Notifications → Tickets existed: post the "raised" update once.
    const firstNote = !(run.input as { track?: Track }).track?.notified;
    if (firstNote) await this.dispatch.emit({ type: 'ticket.created', organizationId: run.organizationId, title: `Flipkart ticket raised · ${tr.ticketId}`, body: `${input.values.subject}. Flipkart usually replies within 24 hours. SOLLUNA checks it every day at 10 AM and 6 PM and posts every update here.` });
    if (input.values.pipelineRunId) await this.db.pipelineRun.updateMany({ where: { id: input.values.pipelineRunId, status: 'ACTIVE' }, data: { status: 'DONE' } });
    const opened = await this.bot.openPage('ops-flipkart', run.organizationId, 'TICKETS');
    const page = () => opened.holder.page;
    let followUp = false;
    try {
      await this.bot.flipkartLogin(page(), run.organizationId);
      const { status, from, at, body, canReply, canReopen } = await this.readTicket(page(), tr.ticketId);
      const shut = isClosed(status) && !canReply && !canReopen;
      const newAgentReply = from.toLowerCase() === 'agent' && at && at !== tr.lastAgentAt;
      const thread: ThreadMsg[] = tr.thread?.length ? [...tr.thread] : firstThread(run);
      const next: Track = { ...tr, thread, notified: true, status, slot, lastAgentAt: newAgentReply ? at : tr.lastAgentAt, closed: shut, ...(isClosed(status) ? { reopen: canReopen } : {}) };
      const lookAgain = isClosed(status) && canReopen && !newAgentReply && (!isClosed(tr.status) || (tr.closed && tr.reopen === undefined));
      if (newAgentReply) {
        thread.push({ from: 'FLIPKART', at, text: body.replace(/\n*Reply to this ticket\*?\s*$/i, '').replace(/\n{3,}/g, '\n\n').trim() });
        const a = await this.understand(run.organizationId, input.values, status, body);
        let replied = false;
        const box = page().locator('textarea.reply-textarea');
        // Owner, 19 Dec 2026: the client's manager investigates the reply with the client's data and answers Flipkart itself (below).
        if (MANAGER_FOLLOWS_UP) followUp = true;
        else if (a.reply_to_flipkart && (await box.count())) {
          const txt = a.reply_to_flipkart.slice(0, 3900);
          await box.fill(txt.slice(0, -1)); await box.press('End'); await box.type(txt.slice(-1));
          await box.evaluate((el) => { for (const t of ['input', 'keyup', 'change', 'blur']) el.dispatchEvent(new Event(t, { bubbles: true })); });
          await page().locator('button:visible', { hasText: /^\s*Submit\s*$/ }).last().click({ timeout: 15_000 });
          await page().waitForTimeout(5000);
          replied = true;
          thread.push({ from: 'SOLLUNA', at: new Date().toISOString(), text: a.reply_to_flipkart.slice(0, 3900) });
          await this.audit.log({ action: 'portal_bot.ticket_replied', entity: 'PortalRun', entityId: id, organizationId: run.organizationId, after: { ticketId: tr.ticketId, reply: a.reply_to_flipkart.slice(0, 500) } });
        }
        const ask = shut ? ` Flipkart has closed this ticket, so nothing more can be added to it.${a.state === 'RESOLVED' ? '' : ' If the problem is still there, tell your manager in Manager Chat and we raise a new ticket.'}` : isClosed(status) && a.state !== 'RESOLVED' && !a.missing_from_client ? ' Flipkart has marked it as resolved. SOLLUNA checks the answer and opens the ticket again if the problem is not solved.' : a.missing_from_client ? ` Flipkart needs from you: ${a.missing_from_client} Please send it in Manager Chat.` : '';
        await this.dispatch.emit({ type: 'ticket.reply', organizationId: run.organizationId, title: `Flipkart replied · ${tr.ticketId} · ${a.state.replace('_', ' ').toLowerCase()}`, body: `${a.client_update}${replied ? ' SOLLUNA has answered Flipkart on the ticket.' : ''}${ask}` });
        next.need = a.missing_from_client && !shut ? { text: a.missing_from_client.slice(0, 600), since: new Date().toISOString() } : undefined;
        if (a.missing_from_client && !shut) await this.dispatch.notifyStaff({ roles: ['OPERATIONS_MANAGER'], organizationId: run.organizationId, type: 'pipeline.team_step', title: `Flipkart ticket ${tr.ticketId} needs client info`, body: `${a.missing_from_client} — the manager puts it on the ticket when the client sends it in chat.` }).catch(() => undefined);
      } else if (status && status !== tr.status) {
        await this.dispatch.emit({ type: 'ticket.status_changed', organizationId: run.organizationId, title: `Flipkart ticket ${tr.ticketId}: ${status}`, body: `Flipkart changed the status of "${input.values.subject}" to ${status}.` });
      }
      if (lookAgain && MANAGER_FOLLOWS_UP) followUp = true;
      await this.db.portalRun.update({ where: { id }, data: { input: { ...input, track: next } as unknown as Prisma.InputJsonValue } });
      return next;
    } finally {
      await opened.close();
      // After the browser is closed: the manager's own checks and its reply open their own browsers.
      if (followUp) await this.followUp(id).catch((e) => this.log.warn(`ticket follow-up ${tr.ticketId}: ${(e as Error).message}`));
    }
  }

  /**
   * Owner chat: reply on a raised Flipkart ticket with the owner's message, plus the files the owner attached in the
   * owner chat in the last 2 hours and the bot's latest match Excel (attach_files). Clicks Submit and checks the reply shows.
   */
  async ownerReply(orgId: string, input: { ticket_id?: string; message?: string; attach_files?: boolean }): Promise<string> {
    const message = stripSellerLine(input.message ?? '');
    if (message.length < 20) return 'Write the full reply for Flipkart first (message).';
    const runs = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: 'FLIPKART_TICKET', status: { in: ['SUBMITTED', 'LIVE'] } }, orderBy: { createdAt: 'desc' } });
    const run = runs.find((x) => !input.ticket_id || trackOf(x)?.ticketId === input.ticket_id.trim());
    if (!run) return `No raised Flipkart ticket ${input.ticket_id ?? ''} for this client.`;
    const tr = trackOf(run)!;
    if (tr.closed && tr.reopen === false) return `Not sent: Flipkart has closed ticket ${tr.ticketId} (${tr.status}); it takes no reply any more. Do not try again. If the problem is still open, raise a NEW ticket (start_pipeline MARKETPLACE_SUPPORT) whose description names ${tr.ticketId} and what is still not solved.`;
    const files: { name: string; mimeType: string; buffer: Buffer }[] = [];
    if (input.attach_files !== false) {
      const msgs = await this.db.ownerMessage.findMany({ where: { organizationId: orgId, createdAt: { gte: new Date(Date.now() - 2 * 3_600_000) } }, orderBy: { createdAt: 'asc' }, select: { sender: true, attachments: true } });
      const ownerIds = msgs.filter((m) => m.sender === 'OWNER').flatMap((m) => ((m.attachments as { id: string }[] | null) ?? []).map((a) => a.id));
      const matchId = msgs.filter((m) => m.sender === 'MANAGER').flatMap((m) => ((m.attachments as { id: string; fileName?: string }[] | null) ?? []).filter((a) => /vs-payment|match/i.test(a.fileName ?? '')).map((a) => a.id)).pop();
      const ids = [...new Set([...ownerIds, ...(matchId ? [matchId] : [])])];
      const docs = ids.length ? await this.db.document.findMany({ where: { id: { in: ids }, organizationId: orgId, deletedAt: null }, select: { fileKey: true, fileName: true, mimeType: true, sizeBytes: true } }) : [];
      for (const d of docs) if (d.sizeBytes <= 9 * 1024 * 1024) files.push({ name: d.fileName, mimeType: d.mimeType, buffer: await this.storage.get(d.fileKey) });
    }
    // Flipkart takes at most 5 files per reply, and after a reply the ticket goes to "Pending Flipkart Action" with no reply box.
    const chosen = files.slice(0, 5); const dropped = files.slice(5);
    void this.postReply(orgId, run.id, tr.ticketId, message.slice(0, 3900), chosen).catch((e) => this.log.warn(`owner reply ${tr.ticketId}: ${(e as Error).message}`));
    return `Replying on Flipkart ticket ${tr.ticketId} now with ${chosen.length} file(s): ${chosen.map((f) => f.name).join(', ') || 'none'}. ${dropped.length ? ` Flipkart allows only 5 files per reply, so these were left out: ${dropped.map((f) => f.name).join(', ')}.` : ''} The result arrives in this chat in 2–4 minutes.`;
  }

  /** Open tickets on which Flipkart waits for something only the client has. */
  private async waiting(orgId: string) {
    const runs = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: 'FLIPKART_TICKET', status: 'SUBMITTED' }, orderBy: { createdAt: 'desc' } });
    return runs.map((run) => ({ run, tr: trackOf(run)! })).filter((x) => x.tr?.need && !x.tr.closed);
  }
  private async setNeed(id: string, change: (n: Need) => Need | undefined) {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } }), tr = trackOf(run);
    if (tr?.need) await this.db.portalRun.update({ where: { id }, data: { input: { ...(run.input as object), track: { ...tr, need: change(tr.need) } } as unknown as Prisma.InputJsonValue } });
  }

  /**
   * Client chat (owner's to-do, 12 Dec 2026): what Flipkart asked for goes on the ticket as soon as the client sends it. The message is
   * written by the manager from the client's words; the files are the ones the client sent in chat after Flipkart asked, newest 5.
   */
  async clientReply(orgId: string, input: { ticket_id?: string; message?: string }): Promise<string> {
    if (!this.bot.configured || process.env.PORTAL_BOT_TICKET === 'off') return 'Not sent: this is not available right now; use escalate_to_team.';
    const open = await this.waiting(orgId);
    const hit = open.find((x) => x.tr.ticketId === (input.ticket_id ?? '').trim());
    const gone = hit ? null : (await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: 'FLIPKART_TICKET', status: 'SUBMITTED' } })).map(trackOf).find((t) => t?.closed && t.reopen === false && t.ticketId === (input.ticket_id ?? '').trim());
    if (gone) return `Not sent: Flipkart has closed ticket ${gone.ticketId} (${gone.status}); nothing can be added to it. Offer a NEW ticket (MARKETPLACE_SUPPORT) that names it.`;
    if (!hit) return `Not sent: Flipkart is not waiting for anything from the client on ticket ${input.ticket_id || '(no number)'}.${open.length ? ` Waiting: ${open.map((x) => x.tr.ticketId).join(', ')}.` : ''}`;
    const { run, tr } = hit, need = tr.need!;
    if (need.sendingAt && Date.now() - new Date(need.sendingAt).getTime() < 15 * 60_000) return 'Already being sent to Flipkart; the result comes by itself.';
    const text = stripSellerLine(input.message ?? '');
    if (text.length < 20) return 'Not sent: write the full answer for Flipkart in English (message).';
    const org = await this.db.organization.findUniqueOrThrow({ where: { id: orgId }, select: { legalName: true } });
    const message = /regards/i.test(text.slice(-200)) ? text : `${text}\n\nRegards,\n${org.legalName ?? ''}`.trim();
    const docs = await this.db.document.findMany({ where: { organizationId: orgId, visibility: 'CLIENT', deletedAt: null, createdAt: { gte: new Date(need.since) }, sizeBytes: { lte: 9 * 1024 * 1024 }, message: { senderType: 'CUSTOMER' } }, orderBy: { createdAt: 'desc' }, select: { fileKey: true, fileName: true, mimeType: true } });
    const chosen = docs.slice(0, 5).reverse();
    if (!chosen.length && /\b(attach|enclosed|find the (file|document|invoice|photo))/i.test(text)) return 'Not sent: the message speaks of an attachment, but the client has not sent a file since Flipkart asked. Ask them to upload it here first.';
    await this.setNeed(run.id, (n) => ({ ...n, sendingAt: new Date().toISOString() }));
    await this.audit.log({ action: 'portal_bot.ticket_client_answer', entity: 'PortalRun', entityId: run.id, organizationId: orgId, after: { ticketId: tr.ticketId, files: chosen.map((d) => d.fileName) } });
    void (async () => {
      const files = await Promise.all(chosen.map(async (d) => ({ name: d.fileName, mimeType: d.mimeType, buffer: await this.storage.get(d.fileKey) })));
      const shown = await this.postReply(orgId, run.id, tr.ticketId, message.slice(0, 3900), files);
      // Not shown = the owner has the alert (postReply); the team finishes it, so nothing is sent twice.
      if (shown) for (const l of this.pipelines.clientTurnListeners) await l(orgId, `The client's answer${files.length ? ` with ${files.length} file(s)` : ''} is now on Flipkart ticket ${tr.ticketId}. Tell them in one short line. Flipkart's next reply appears in Notifications → Tickets. No promise of a result or a date.`).catch(() => undefined);
    })().catch(async (e: Error) => {
      this.log.warn(`client answer ${tr.ticketId}: ${e.message}`);
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `The client's answer for Flipkart ticket ${tr.ticketId} was not sent: ${e.message.slice(0, 300)}` } }).catch(() => undefined);
    });
    return `Started: the answer${chosen.length ? ` with ${chosen.length} file(s) (${chosen.map((d) => d.fileName).join(', ')})` : ' (no files)'} is being put on Flipkart ticket ${tr.ticketId}. Say only that it is being sent; the result comes by itself.`;
  }

  private async postReply(orgId: string, id: string, ticketId: string, message: string, files: { name: string; mimeType: string; buffer: Buffer }[]): Promise<boolean> {
    const opened = await this.bot.openPage('ops-flipkart', orgId, 'TICKETS');
    const page = () => opened.holder.page;
    let pressed = false;
    const shots: { step: string; png: string }[] = [];
    const snap = async (step: string) => { const png = await page().screenshot({ type: 'png', fullPage: true }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
    try {
      await this.bot.flipkartLogin(page(), orgId);
      const t = await this.readTicket(page(), ticketId);
      let box = page().locator('textarea.reply-textarea').first();
      if (!t.canReply) {
        if (!t.canReopen && isClosed(t.status)) {
          const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } });
          await this.db.portalRun.update({ where: { id }, data: { input: { ...(run.input as object), track: { ...trackOf(run)!, status: t.status, closed: true, reopen: false, need: undefined } } as unknown as Prisma.InputJsonValue } });
          throw new Error(`Flipkart has closed ticket ${ticketId} (${t.status}) and does not offer to open it again; a new ticket is needed if the problem is still there`);
        }
        if (!t.canReopen) throw new Error(`Flipkart shows no reply box on ticket ${ticketId} (status ${t.status})`);
        await snap('Resolved ticket');
        box = await this.stillNeedHelp(page());
        await snap('"I still need help with this ticket" chosen');
      }
      // The reply box is an old Backbone widget that reads the text on key / change events, not on "input" (a plain fill left it empty).
      await box.fill(message.slice(0, -1), { timeout: 15_000 });
      await box.press('End');
      await box.type(message.slice(-1));
      await box.evaluate((el) => { for (const t of ['input', 'keyup', 'change', 'blur']) el.dispatchEvent(new Event(t, { bubbles: true })); });
      for (const f of files) {
        const input = page().locator('input[type="file"]');
        if (!(await input.count())) throw new Error('No file upload on the reply box');
        await input.last().setInputFiles([f], { timeout: 15_000 });
        await page().waitForTimeout(3500);
      }
      await snap('Reply filled');
      const body = await page().locator('body').innerText();
      const missing = files.filter((f) => !body.includes(f.name.slice(0, 14)) && !/\d+\s+Files?\s+Added/i.test(body));
      if (missing.length) throw new Error(`Flipkart did not show these files as added: ${missing.map((f) => f.name).join(', ')}`);
      // The reply form's own Submit (the page has other hidden Submit buttons): the last visible one, below the textarea.
      let submit = page().locator('button:visible', { hasText: /^\s*Submit\s*$/ }).last();
      if (!t.canReply) {
        // The button of the box the concern was written in, never another one on the page.
        const ok = await box.evaluate((el) => {
          for (let b = el.parentElement; b && b !== document.body; b = b.parentElement) {
            const hit = Array.from(b.querySelectorAll('button, input[type="submit"]')).filter((x) => /^(submit|re-?open( ticket)?|send|proceed)$/i.test(((x as HTMLElement).innerText || (x as HTMLInputElement).value || '').trim()) && (x as HTMLElement).getClientRects().length);
            if (hit.length) { hit[hit.length - 1].setAttribute('data-solluna-send', '1'); return true; }
          }
          return false;
        });
        if (!ok) throw new Error(`no button to send the concern was found; seen: ${await this.controls(page())}`);
        submit = page().locator('[data-solluna-send]').first();
      }
      await submit.scrollIntoViewIfNeeded().catch(() => undefined);
      if (await submit.isDisabled().catch(() => false)) throw new Error('The reply Submit button is disabled');
      pressed = true;
      await submit.click({ timeout: 15_000 });
      await page().waitForTimeout(4000);
      const ok = page().locator('[role="dialog"] button:visible, .modal button:visible').filter({ hasText: /^\s*(ok|okay|yes|confirm|submit|continue)\s*$/i }).first();
      if (await ok.count()) { await ok.click({ timeout: 10_000 }).catch(() => undefined); await page().waitForTimeout(3000); }
      await snap('Right after Submit');
      const errText = await page().evaluate(() => [...document.querySelectorAll('[class*="error" i], [class*="Error"], [role="alert"], .toast, [class*="toast" i]')].map((e) => (e as HTMLElement).innerText.trim()).filter(Boolean).join(' | ').slice(0, 300)).catch(() => '');
      for (let i = 0; i < 6 && (await box.inputValue({ timeout: 2000 }).catch(() => '')).length > 0; i++) await page().waitForTimeout(2000);
      const after = await this.readTicket(page(), ticketId);
      await snap('After Submit');
      const opened2 = !t.canReply && !isClosed(after.status) && Boolean(after.status);
      const shown = opened2 || after.from.toLowerCase() === 'seller' && after.body.replace(/\s+/g, ' ').includes(message.replace(/\s+/g, ' ').slice(0, 60));
      const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } });
      const input = run.input as unknown as { track: Track };
      const tr = trackOf(run)!;
      const thread: ThreadMsg[] = tr.thread?.length ? [...tr.thread] : firstThread(run);
      thread.push({ from: 'SOLLUNA', at: new Date().toISOString(), text: `${message}${files.length ? `\n\nAttached: ${files.map((f) => f.name).join(', ')}` : ''}` });
      await this.db.portalRun.update({ where: { id }, data: { input: { ...input, track: { ...tr, thread, status: after.status || tr.status, need: shown ? undefined : tr.need, ...(opened2 ? { closed: false, reopens: (tr.reopens ?? 0) + 1 } : {}) } } as unknown as Prisma.InputJsonValue } });
      await this.audit.log({ action: 'portal_bot.ticket_replied', entity: 'PortalRun', entityId: id, organizationId: orgId, after: { ticketId, by: 'owner chat', files: files.map((f) => f.name), confirmed: shown } });
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: 'FLIPKART_TICKET_REPLY', status: 'DONE', input: { ticketId }, shots: shots as unknown as Prisma.InputJsonValue } });
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', body: opened2
        ? `Flipkart ticket ${ticketId} is open again ("I still need help with this ticket"), with our concern${files.length ? ` and ${files.length} file(s)` : ''}. Status now: ${after.status}. Screenshots: Admin → Portal bot.\n\nWhat we wrote:\n${message.slice(0, 1500)}`
        : shown
        ? `Reply sent on Flipkart ticket ${ticketId} with ${files.length} file(s). Flipkart now shows it as the latest reply (status ${after.status}). Screenshots: Admin → Portal bot.`
        : `Submit was clicked on Flipkart ticket ${ticketId}, but the reply did not show as the latest message yet${errText ? ` (Flipkart showed: ${errText})` : ''}. Check the screenshot in Admin → Portal bot.` } });
      if (opened2) await this.dispatch.emit({ type: 'ticket.status_changed', organizationId: orgId, title: `Flipkart ticket ${ticketId} opened again`, body: 'Flipkart had marked it as resolved, but the problem is not solved. SOLLUNA has opened it again with your concern.' }).catch(() => undefined);
      return shown;
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 400);
      await snap('Stopped here');
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: 'FLIPKART_TICKET_REPLY', status: 'FAILED', error: msg, input: { ticketId }, shots: shots as unknown as Prisma.InputJsonValue } });
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: pressed ? `Submit was pressed on Flipkart ticket ${ticketId}, but it is not confirmed: ${msg}. Please look at the ticket on Flipkart before anything is sent again.` : `Reply on Flipkart ticket ${ticketId} was not sent: ${msg}. Nothing was submitted.` } });
      return false;
    } finally { await opened.close(); }
  }

  /** What can be pressed or written in on the page, for the log and for an error. */
  private controls(page: Page) {
    return page.evaluate(() => Array.from(document.querySelectorAll('button, textarea, input, label, a, [role="button"], [role="radio"]')).filter((e) => (e as HTMLElement).getClientRects().length).map((e) => `${e.tagName}${e.getAttribute('type') ? `[${e.getAttribute('type')}]` : ''} ${((e as HTMLElement).innerText || (e as HTMLTextAreaElement).placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 50)}`).filter((t) => / \S/.test(t)).slice(-45).join('; ').slice(0, 2500)).catch(() => '');
  }

  /** Resolved ticket: chooses "I still need help with this ticket" and returns the box that opens for the concern. Sends nothing. */
  async stillNeedHelp(page: Page) {
    // The page has other text boxes (Setu AI chat), so the ones already there are marked first.
    await page.evaluate(() => document.querySelectorAll('textarea').forEach((t) => { if (t.getClientRects().length) t.setAttribute('data-solluna-old', '1'); }));
    this.log.log(`resolved ticket, before: ${await this.controls(page)}`);
    await page.getByText(STILL).last().click({ timeout: 15_000 });
    const fresh = page.locator('textarea.reply-textarea:visible, textarea:visible:not([data-solluna-old])').first();
    const came = (ms: number) => fresh.waitFor({ timeout: ms }).then(() => true, () => false);
    if (!(await came(6000))) {
      // Some forms ask to go on first: only a button that stands in the same box as the option, and never one that could send.
      await page.getByText(STILL).last().evaluate((el) => {
        for (let b = el.parentElement, n = 0; b && b !== document.body && n < 6; b = b.parentElement, n++) {
          const hit = Array.from(b.querySelectorAll('button')).find((x) => /^(continue|proceed|next)$/i.test(x.innerText.trim()) && !x.disabled && x.getClientRects().length);
          if (hit) { hit.click(); return; }
        }
      }).catch(() => undefined);
      await came(10_000);
    }
    this.log.log(`resolved ticket, after "I still need help": ${await this.controls(page)}`);
    if (!(await fresh.count())) throw new Error(`"I still need help with this ticket" was chosen, but no box for the concern came; seen: ${(await this.controls(page)).slice(0, 700)}`);
    await fresh.evaluate((e) => e.setAttribute('data-solluna-reply', '1'));
    return page.locator('textarea[data-solluna-reply]').first();
  }

  private async readTicket(page: Page, ticketId: string) {
    await page.goto(`https://seller.flipkart.com/index.html#dashboard/viewIssueManagementTicket/${ticketId}/SELLER_SELF_SERVE`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.getByText(/reference number/i).first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(3000);
    const text = await page.locator('body').innerText();
    const status = /Status:\s*\n?\s*([^\n]+)/i.exec(text)?.[1]?.trim() ?? '';
    const latest = /Latest Reply\s*\n?\s*From:\s*(Agent|Seller)\s*\|\s*([^\n]+)\n([\s\S]{0,4000}?)(?=\n\s*(Previous Ticket Sessions|Please describe your issue|Upload Attachments|max 4000 characters)|$)/i.exec(text);
    return { status, from: latest?.[1] ?? '', at: latest?.[2]?.trim() ?? '', body: (latest?.[3] ?? '').trim(), canReply: (await page.locator('textarea.reply-textarea').count()) > 0, canReopen: STILL.test(text) };
  }

  /** Client: their raised Flipkart tickets with the whole conversation (Notifications → Tickets). */
  async listForClient(orgId: string | null, userId?: string) {
    const runs = await this.db.portalRun.findMany({ where: { ...(orgId ? { organizationId: orgId } : {}), kind: { in: ['FLIPKART_TICKET', 'AMAZON_TICKET'] }, status: 'SUBMITTED' }, orderBy: { createdAt: 'desc' } });
    const orgs = orgId ? new Map<string, string>() : new Map((await this.db.organization.findMany({ where: { id: { in: [...new Set(runs.map((r) => r.organizationId))] } }, select: { id: true, brandName: true, legalName: true } })).map((o) => [o.id, o.brandName ?? o.legalName ?? '']));
    const seen = new Map(userId ? (await this.db.marketplaceTicketSeen.findMany({ where: { userId, runId: { in: runs.map((r) => r.id) } } })).map((s) => [s.runId, s.messages]) : []);
    return runs.map((run) => {
      const tr = trackOf(run);
      const thread = tr?.thread?.length ? tr.thread : firstThread(run);
      // New = marketplace messages after the part this user has opened; a closed ticket never opened is old news.
      const news = !userId || (tr?.closed && !seen.has(run.id)) ? 0 : thread.slice(seen.get(run.id) ?? 0).filter((m) => m.from !== 'SOLLUNA').length;
      return { ...(orgId ? {} : { client: orgs.get(run.organizationId) ?? '' }), id: run.id, marketplace: run.kind === 'AMAZON_TICKET' ? 'AMAZON' : 'FLIPKART', ticketId: tr?.ticketId ?? '', subject: (run.input as unknown as { values: TicketInput }).values.subject, status: tr?.status || 'Open', closed: !!tr?.closed, createdAt: run.createdAt, updatedAt: run.updatedAt, thread, news };
    });
  }

  /** The client opened this ticket's conversation. `messages` = how many were on screen, so a reply that came meanwhile stays new. */
  async markSeen(user: { id: string; organizationId: string | null }, id: string, messages: unknown) {
    const run = await this.db.portalRun.findFirst({ where: { id, organizationId: user.organizationId!, kind: { in: ['FLIPKART_TICKET', 'AMAZON_TICKET'] } } });
    if (!run) throw new NotFoundException('Ticket not found');
    const n = Math.max(0, Math.min(Number(messages) || 0, trackOf(run)?.thread?.length || 1));
    await this.db.marketplaceTicketSeen.upsert({ where: { runId_userId: { runId: id, userId: user.id } }, create: { runId: id, userId: user.id, messages: n }, update: { messages: n, seenAt: new Date() } });
    return { ok: true };
  }

  /** Admin: run the manager's check-and-reply again on a ticket's latest Flipkart answer (in the background). */
  async followUpLatest(ticketId: string) {
    const runs = await this.db.portalRun.findMany({ where: { kind: 'FLIPKART_TICKET', status: { in: ['SUBMITTED', 'LIVE'] } } });
    const run = runs.find((r) => trackOf(r)?.ticketId === ticketId);
    return run && (await this.followUp(run.id)) ? { started: true } : { started: false, reason: 'No Flipkart answer saved for this ticket, or it is already being worked on' };
  }

  /** Admin: read one ticket only (no Haiku, no reply). */
  async peek(ticketId: string) {
    const opened = await this.bot.openPage('ops-flipkart', undefined, 'TICKETS');
    try { await this.bot.flipkartLogin(opened.holder.page); return await this.readTicket(opened.holder.page, ticketId); } finally { await opened.close(); }
  }

  /** Haiku reads Flipkart's reply: what it means for the client, and whether SOLLUNA can answer it from the ticket's facts. */
  private async understand(orgId: string, t: TicketInput, status: string, reply: string) {
    const system = [
      'You handle a Flipkart seller-support ticket for SOLLUNA, a marketplace management agency acting for the seller.',
      'Read Flipkart support\'s latest reply. Answer ONLY with JSON: {"state":"RESOLVED|NEEDS_INFO|IN_PROGRESS|CLOSED","client_update":"...","reply_to_flipkart":"..." or null,"missing_from_client":"..." or null}.',
      'client_update: 1-3 short sentences in simple English for the seller: what Flipkart said and what happens next. No promises.',
      'reply_to_flipkart: polite English answer to Flipkart ONLY when Flipkart asks a question or for details that the original ticket already contains, or when Flipkart closed or rejected it without solving the issue (then restate the issue and ask them to act). Use ONLY facts from the ticket; never invent an ID, date, document or fact. null when no answer is needed or the facts are not in the ticket.',
      'missing_from_client: what exactly Flipkart asked for that is not in the ticket (e.g. "invoice for order OD…"); otherwise null.',
    ].join('\n');
    const user = `Ticket subject: ${t.subject}\nTicket description:\n${t.description}\n\nFlipkart status: ${status}\nFlipkart latest reply:\n${reply.slice(0, 3500)}`;
    const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 6000, system, messages: [{ role: 'user', content: user }] });
    const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('').trim();
    const cost = res.usage.input_tokens * PRICE.input + res.usage.output_tokens * PRICE.output;
    await this.db.agentRun.create({ data: { organizationId: orgId, status: 'DONE', model: AGENT_MODEL, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens, costMicroUsd: Math.round(cost), note: 'ticket reply', finishedAt: new Date(), trace: { kind: 'ticket_reply', answer: text.slice(0, 1500) } } }).catch(() => undefined);
    // A reply Haiku could not turn into JSON (cut off, or plain text) must not stop the check: fall back to a plain update.
    let j: { state?: string; client_update?: string; reply_to_flipkart?: string | null; missing_from_client?: string | null } = {};
    try { j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { this.log.warn(`ticket reply: could not read Haiku's answer (${text.length} chars)`); }
    return { state: ['RESOLVED', 'NEEDS_INFO', 'IN_PROGRESS', 'CLOSED'].includes(j.state ?? '') ? j.state! : 'IN_PROGRESS', client_update: (j.client_update ?? 'Flipkart replied to your ticket.').trim(), reply_to_flipkart: j.reply_to_flipkart?.trim() || null, missing_from_client: j.missing_from_client?.trim() || null };
  }
}
