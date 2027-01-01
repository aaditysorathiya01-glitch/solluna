import { CatalogFormsService } from '../catalog-forms/catalog-forms.service';
import { HOURS_TEXT, isOpen, nextOpen, openLabel } from '../common/business-hours';
import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { FEATURES, FEATURE_KEYS, type FeatureKey } from '../../../../packages/permissions/src/features';
import { PrismaService } from '../common/prisma.service';
import { StorageService } from '../documents/storage.service';
import { readXlsx } from '../reports/xlsx';
import { FLIPKART_PAGES, flipkartMapText } from '../portal/flipkart-map';
import { AuditService } from '../common/audit.service';
import { config } from '../common/config';
import { DispatcherService } from '../connectors/dispatcher.service';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { ChatService, typingMs, type ChatMessage } from './chat.service';
import { systemPrompt, TOOLS } from './manager-prompt';
import { PipelineService } from './pipeline.service';
import { EntitlementsService } from '../features/entitlements.service';
import { PIPELINE_KEYS, accessGuide, stepsOf } from './pipelines';
import { checkInput, checkOutput, flagNotes, rewriteNote, SAFE_FALLBACK, SOFT_VIOLATIONS, type InputFlag, type OutputViolation } from './guardrails';
import { pace } from '../common/pace';

/**
 * Client manager agent (owner decision, 7 Nov 2026). Each client's assigned manager answers in Manager Chat through
 * Claude Haiku 5.5, following SOLLUNA's skills. Isolation: every run loads ONE organization's data, and every tool is
 * bound to that organization on the server — the model never chooses or sees another client.
 * Runs in the background (never inside an HTTP request). On only when ANTHROPIC_API_KEY is set and MANAGER_AGENT≠off.
 * No message limits for now (owner wants to watch the cost first): every run records tokens and estimated cost.
 */
/** A spreadsheet the owner attached, as text the model can read: every sheet's header and first rows, plus per-column sums of number columns. */
function sheetText(name: string, buf: Buffer): string {
  let wb: Record<string, unknown[][]>;
  if (/\.csv$/i.test(name)) wb = { CSV: buf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map((l) => l.split(',')) };
  else { try { wb = readXlsx(buf) as Record<string, unknown[][]>; } catch { return `FILE ${name}: could not be read`; } }
  const out: string[] = [`FILE ${name}`];
  for (const [sheet, rows] of Object.entries(wb)) {
    const body = rows.filter((r) => r.some((c) => c !== null && c !== undefined && String(c).trim() !== ''));
    out.push(`--- sheet "${sheet}" (${body.length} rows)`);
    for (const r of body.slice(0, 60)) out.push(r.map((c) => String(c ?? '').slice(0, 40)).join(' | '));
    if (body.length > 60) out.push(`… ${body.length - 60} more rows`);
  }
  return out.join('\n').slice(0, 40_000);
}
const PROFILE_PREFIX = 'Daily profile check';
const JOB_PREFIXES = ['Ads spend vs payment', 'Flipkart reports ready', 'Flipkart ads spend reports'];
const PROFILE_TASK = `DAILY PROFILE CHECK (scheduled job, not a message from the owner). Do it yourself now, like an account manager starting the day:
1. sales_history: is the latest month up or down vs the best month; which items fell.
2. view_flipkart_page, one page per call, in this order: home (account health, alerts), listings (inactive / blocked / suppressed listings), inventory (out of stock or low stock on selling items), quality (rating, bad reviews, product quality issues), returns_insights and cancellation_insights (top reasons), ads_campaigns (paused / draft / no campaigns), offers (offers we could opt into), pricing (our price above Flipkart's recommendation), nxt_insights (search demand and keywords we miss).
3. Compare with your earlier daily profile checks in this chat: say what is new, what got fixed, what is still open. Do not repeat old findings as new.
4. Write the report in Hinglish, plain text, short lines: PROFILE ISSUES (each with page and numbers), ORDERS BADHANE KE TARIKE (3-5 actions, highest impact first, with the expected effect), and for each action who does it: you or the bot can do it now with a skill (say which), or it needs the owner's / client's approval (price, offers, ad budget, listing changes), or the owner must do it by hand.
Never invent a number; if a page did not open, say so. Do not change anything on Flipkart and do not message the client.`;
const OWNER_RULE = 'owner_rule.';
export const AGENT_MODEL = process.env.MANAGER_AGENT_MODEL ?? 'claude-haiku-5-5';
/** USD per million tokens (Claude Haiku 5.5 list price; cache prices estimated). Override per env when prices change. */
export const PRICE = {
  input: Number(process.env.AGENT_PRICE_INPUT ?? 0.1),
  output: Number(process.env.AGENT_PRICE_OUTPUT ?? 0.5),
  cacheRead: Number(process.env.AGENT_PRICE_CACHE_READ ?? 0.01),
  cacheWrite: Number(process.env.AGENT_PRICE_CACHE_WRITE ?? 0.125),
};
export const USD_INR = Number(process.env.USD_INR ?? 88);
const REPLY_DELAY_SEC = Number(process.env.AGENT_REPLY_DELAY_SEC ?? 15);
const HUMAN_QUIET_MIN = Number(process.env.AGENT_HUMAN_QUIET_MIN ?? 30);
/** Recent messages sent as-is; older ones live in a rolling summary (memory pattern adapted from claude-mem). */
const HISTORY = Number(process.env.AGENT_HISTORY ?? 16);
const CLOSED_PREFIX = 'Thanks for your message.';
const DIGEST_AFTER = Number(process.env.AGENT_DIGEST_AFTER ?? 24);
const DIGEST_SYSTEM = 'You keep the running notes for one client of SOLLUNA (Amazon / Flipkart account management). Update the notes with the new chat lines: what they sell, decisions, requests, pending items, preferences, language. Max 120 words, plain text, no greetings. Never include passwords, OTPs or card numbers.';
const MAX_TURNS = 6;

const MEMORY_KEY = z.string().trim().min(1).max(60).regex(/^[a-z0-9_.-]+$/i);
/** clientAsked: the client's own message is waiting for this turn's reply (not only a system note). */
type Bound = { orgId: string; runId: string; clientAsked?: boolean };
/** Client-chat tools the manager may also run from the owner chat (owner, 11 Dec 2026: every taught skill for every manager). */
const OWNER_WORK_TOOLS = ['set_seller_account', 'start_pipeline', 'pipeline_save', 'pipeline_next', 'get_ca_files'];

@Injectable()
export class ManagerAgentService implements OnModuleInit {
  private readonly log = new Logger('ManagerAgent');
  /** Jobs a manager can start from the owner chat (skills the owner taught), registered by the portal services. */
  readonly ownerActions = new Map<string, (orgId: string, input?: unknown) => Promise<string>>();
  private running = false;
  /** Per client: bubbles still being "typed" (the next reply waits for them). */
  private readonly posting = new Map<string, Promise<void>>();
  /** Other services add short client facts (e.g. SKUs missing a purchase price) without a circular dependency. */
  readonly factProviders: ((orgId: string) => Promise<string | null>)[] = [];

  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
    private readonly dispatch: DispatcherService,
    private readonly orch: OrchestratorService,
    private readonly chat: ChatService,
    private readonly pipelines: PipelineService,
    private readonly storage: StorageService,
    private readonly forms: CatalogFormsService,
    private readonly ent: EntitlementsService,
  ) {
    // Listings & Mapping form submitted: assign the task to the client's manager, move the pipeline to the team step,
    // and let the manager acknowledge it in chat (owner, 19 Nov 2026).
    forms.submittedListeners.push(async (e) => {
      const a = await this.db.managerAssignment.findFirst({ where: { organizationId: e.orgId, isPrimary: true, endedAt: null }, select: { managerId: true } });
      if (a) await this.db.task.updateMany({ where: { requestId: e.requestId, assigneeId: null }, data: { assigneeId: a.managerId } });
      const pipeline = e.kind === 'MAPPING' ? 'CATALOG_MAPPING' : 'NEW_LISTING';
      const field = e.kind === 'MAPPING' ? 'forms_submitted' : 'form_submitted';
      try {
        await this.pipelines.start(e.orgId, pipeline, e.marketplace, true, { [field]: 'yes' });
        await this.pipelines.save(e.orgId, pipeline, e.marketplace, field, 'yes').catch(() => undefined); // a run that was already waiting for the form
        await this.pipelines.next(e.orgId, pipeline, e.marketplace);
      } catch { /* already at the team step */ }
      await this.enqueue(e.orgId, e.byStaff
        ? `SOLLUNA filled the ${e.marketplace === 'FLIPKART' ? 'Flipkart' : 'Amazon'} ${e.kind === 'MAPPING' ? 'mapping' : 'new listing'} form for the client (${e.title}). Tell the client in one or two lines that we have started their listing and will update them.`
        : `The client submitted the ${e.marketplace === 'FLIPKART' ? 'Flipkart' : 'Amazon'} ${e.kind === 'MAPPING' ? 'mapping' : 'new listing'} form (${e.title}). Acknowledge it in one or two lines: the team is working on it and you will update them.`);
    });
    // OTP / password capture runs first and always (even when automatic replies are off), then the reply is queued.
    chat.clientMessageListeners.push((orgId, body) => this.pipelines.capture(orgId, body));
    chat.clientMessageListeners.push((orgId) => this.enqueue(orgId));
    // The team finished a step: the manager updates the client without waiting for them to write.
    pipelines.clientTurnListeners.push((orgId, info) => this.enqueue(orgId, info));
  }

  /** Set by the portal bot's report service (avoids a module cycle): fetch / point to CA files for a month. */
  caFiles?: (orgId: string, mp: 'FLIPKART' | 'AMAZON', period: string) => Promise<string>;
  stockForecast?: (orgId: string, months: number, budget?: number) => Promise<string>;
  stockForecastFile?: (orgId: string, months: number, visibility: 'CLIENT' | 'INTERNAL', budget?: number) => Promise<{ id: string; fileName: string; mimeType: string } | null>;

  get enabled() { return Boolean(process.env.ANTHROPIC_API_KEY) && process.env.MANAGER_AGENT !== 'off'; }

  onModuleInit() {
    pace.every(2000, () => this.tick().catch((e) => this.log.error(e)));
    if (process.env.PROFILE_CHECK !== 'off') pace.every(60_000, () => this.profileTick().catch((e) => this.log.warn(`profile check: ${(e as Error).message}`)));
  }

  /**
   * Flipkart answered a raised ticket (owner, 19 Dec 2026): the client's manager reads the answer, checks every number
   * and claim against the client's own Flipkart data with its tools, and replies to Flipkart itself. The owner sees
   * the check and the reply in the private chat; the client is not messaged from here.
   */
  async ticketFollowUp(orgId: string, t: { ticketId: string; subject: string; text: string; closed?: string; asked?: string; status?: string; canReopen?: boolean; reopens?: number }) {
    if (!this.enabled) return;
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', body: `Flipkart ne ticket ${t.ticketId} pe jawab diya. ${t.closed ? `Ticket ab band hai (${t.closed})${t.reopens ? `, ${t.reopens} baar reopen ho chuka hai` : ''}. Main aage ka kadam bata raha hoon.` : t.canReopen ? 'Flipkart ne ticket Resolved kar diya hai. Main dekh raha hoon ki jo hume chahiye tha wo mila ya nahi; nahi mila to ticket reopen karunga.' : 'Main unke numbers client ke data se check karke khud reply kar raha hoon.'}\n\nFlipkart ka jawab:\n${t.text.slice(0, 2500)}` } });
    // A ticket Flipkart has closed takes no reply (1 Jan 2027: four failed tries in five minutes): one round, and the next step for the owner.
    if (t.closed) {
      const reply = await this.ownerReply(orgId, `FLIPKART CLOSED TICKET ${t.ticketId} ("${t.subject}"), status ${t.closed} — scheduled job, not a message from the owner. Flipkart's last message:
<<<
${t.text.slice(0, 3000)}
>>>
${t.reopens ? `The ticket was already opened again ${t.reopens} times; the owner decides what is next.` : 'Flipkart takes no reply on this closed ticket.'} Do NOT call reply_flipkart_ticket and do not start a pipeline or any other job now. From the facts you have, write for the owner in short, simple Hinglish: 1. Flipkart ne kya kaha. 2. Problem solve hui ya nahi. 3. If not solved: what the client or the owner must decide or give, and a ready subject + description in English (naming ${t.ticketId}) for a NEW ticket, which you raise only when the owner says yes.`).catch((e) => `Ticket ${t.ticketId} Flipkart ne band kar diya (${t.closed}). Flipkart ka jawab upar hai; main ise poora check nahi kar paya: ${(e as Error).message}`);
      await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', body: reply } });
      return;
    }
    const task = `FLIPKART REPLIED ON TICKET ${t.ticketId} ("${t.subject}") — scheduled job, not a message from the owner. This is Flipkart's FULL reply (complete; do not open the tickets page to read it again):
<<<
${t.text.slice(0, 3000)}
>>>
Handle it yourself now, like the account manager who raised it:
1. Read exactly what Flipkart said: their numbers, their explanation, any resolution, any data or document they ask for.
2. Verify every number and claim with this client's own data, using your tools (download_flipkart_reports for Settled Transactions / Orders, download_flipkart_ads_spend + match_flipkart_ads_spend for ads, view_flipkart_page for pages they mention, sales_history, stock). Say what matches, what does not, by how much, and for which month or ID.
Results of reports or matches already in the messages above (last few hours) are current: use them and do NOT start the same download or match again. A match marked IMPORTANT about reversed redeem lines means redeem / 'cut' totals are wallet usage, never deductions: never claim them as wrong cuts or ask them back.
3. If anything in OUR earlier message was wrong, say so honestly in the reply and drop that claim. Never repeat a claim the data does not support.
4. Reply to Flipkart directly with reply_flipkart_ticket (attach_files true): polite English, the verified facts, what we accept, what is still open with exact IDs and amounts, and the precise next action we want from Flipkart. If Flipkart asked for data, give it from the data you fetched. End with "Regards, <client legal name>".
5. Only if Flipkart needs something only the client has (an invoice, a photo, a declaration), do not reply yet: say here exactly what is needed.
Then write a short Hinglish summary here for the owner: Flipkart ne kya kaha, humne kya check kiya (numbers), Flipkart ko kya reply gaya, aage kya.`;
    // Resolved, but it can be opened again (owner, 1 Jan 2027): is what we asked for there?
    const resolved = t.canReopen ? `

THE TICKET IS "${t.status}", so Flipkart thinks it is done. What WE asked for in the ticket:
<<<
${(t.asked ?? '').slice(0, 2500)}
>>>
First decide, from their answer and the client's data: did we get what we asked for?
- SOLVED (they did it, or the data shows our claim was wrong): do NOT call reply_flipkart_ticket. Begin your summary with the word SOLVED.
- NOT SOLVED (refused, only an alternative we did not ask for, a general answer, or a promise without a result): do steps 1-4. reply_flipkart_ticket then chooses "I still need help with this ticket" and opens the ticket again with your message: what we asked for, why their answer does not solve it, and the exact action we want. Never accept an alternative for the client, never promise anything in their name, and never repeat a claim the data does not support.` : '';
    const started = new Date();
    // Sent, or not possible (the owner has the alert with the reason): the same try again does not help.
    const tried = () => this.db.portalRun.findFirst({ where: { organizationId: orgId, kind: 'FLIPKART_TICKET_REPLY', createdAt: { gte: started }, input: { path: ['ticketId'], equals: t.ticketId } }, select: { id: true } });
    // Report and match jobs post their results here a few minutes later: continue the same job when one arrives (up to 3 rounds).
    for (let round = 0; round < 4; round++) {
      let reply: string;
      // Results of the bot jobs (reports, ads match) are pasted into the task: the model does not re-run them.
      const jobs = await this.db.ownerMessage.findMany({ where: { organizationId: orgId, sender: 'MANAGER', createdAt: { gte: new Date(started.getTime() - 3 * 3_600_000) }, OR: JOB_PREFIXES.map((p) => ({ body: { startsWith: p } })) }, orderBy: { createdAt: 'desc' }, take: 4, select: { body: true, createdAt: true } });
      const jobText = jobs.length ? `\n\nRESULTS ALREADY AVAILABLE (newest first; these jobs are DONE, do NOT run them again, use these numbers):\n${jobs.map((j) => `[${j.createdAt.toISOString().slice(0, 16)} UTC]\n${j.body.slice(0, 3500)}`).join('\n\n')}` : '';
      try { reply = await this.ownerReply(orgId, `${task}${resolved}${jobText}${round ? '\nCONTINUE: finish the job now (steps 2-4).' : ''}`); } catch (e) { reply = `Ticket ${t.ticketId} ka reply nahi bhej paya: ${(e as Error).message}`; }
      const solved = Boolean(t.canReopen) && /^\W*SOLVED\b/i.test(reply);
      const mine = await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', body: solved ? reply.replace(/^\W*SOLVED\b\W*/i, 'Solve ho gaya. ') : reply } });
      if (solved || (await tried())) break;
      let next = null;
      for (let w = 0; w < 30 && !next; w++) {
        await new Promise((r) => setTimeout(r, 60_000));
        next = await this.db.ownerMessage.findFirst({ where: { organizationId: orgId, createdAt: { gt: mine.createdAt } }, select: { sender: true } });
      }
      if (!next || next.sender === 'OWNER') break; // nothing arrived, or the owner took over
      // What arrived can be the result of the reply itself: then the job is done, and a second round would answer Flipkart twice (seen 21, 24 and 25 Dec).
      if (await tried()) break;
    }
    await this.audit.log({ action: 'manager.ticket_follow_up', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { ticketId: t.ticketId } }).catch(() => undefined);
  }

  private profileBusy = false;
  /**
   * Daily profile check (owner, 19 Dec 2026): every day from 8 AM IST each client's manager opens the client's
   * Flipkart Seller Hub pages itself (read only), finds what is hurting orders and what can grow them, and posts
   * the findings and a fix plan in the owner's private chat. Fixes that change prices, offers, ads or listings
   * still need approval; the manager never tells the client from here.
   */
  /** Admin: run today's profile check for one client now (in the background). */
  async profileCheckNow(orgId: string) {
    if (!this.enabled || this.profileBusy) return { started: false };
    this.profileBusy = true;
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    void (async () => {
      try {
        await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', body: `${PROFILE_PREFIX} (${day}): client ka Flipkart profile check kar raha hoon, report thodi der me yahin aayegi.` } });
        let reply: string;
        try { reply = await this.ownerReply(orgId, PROFILE_TASK); } catch (e) { reply = `Aaj ka profile check poora nahi hua: ${(e as Error).message}`; }
        await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', body: `${PROFILE_PREFIX} report (${day})\n${reply}` } });
      } finally { this.profileBusy = false; }
    })();
    return { started: true };
  }

  async profileTick() {
    if (!this.enabled || this.profileBusy) return;
    const ist = new Date(Date.now() + 330 * 60_000);
    if (ist.getUTCHours() < 8 || ist.getUTCHours() >= 10) return; // done before the 10 AM checks and 11 AM labels
    const day = ist.toISOString().slice(0, 10);
    const dayStart = new Date(`${day}T00:00:00+05:30`);
    this.profileBusy = true;
    try {
      const orgs = await this.db.organization.findMany({
        where: {
          subscriptions: { some: { status: { in: ['ACTIVE', 'GRACE_PERIOD'] } } },
          marketplaceAccounts: { some: { marketplace: 'FLIPKART' } },
          managerAssignments: { some: { isPrimary: true, endedAt: null, manager: { isActive: true } } },
        },
        select: { id: true },
      });
      for (const o of orgs) {
        // Done = today's report exists, or a check started in the last 30 min (still running). A start message older than
        // that without a report means the server restarted mid-check (e.g. a deploy): run it again (20 Dec 2026).
        const done = await this.db.ownerMessage.findFirst({ where: { organizationId: o.id, sender: 'MANAGER', OR: [
          { createdAt: { gte: dayStart }, body: { startsWith: `${PROFILE_PREFIX} report` } },
          { createdAt: { gte: new Date(Math.max(dayStart.getTime(), Date.now() - 30 * 60_000)) }, body: { startsWith: PROFILE_PREFIX } },
        ] } });
        if (done) continue;
        await this.db.ownerMessage.create({ data: { organizationId: o.id, sender: 'MANAGER', body: `${PROFILE_PREFIX} (${day}): client ka Flipkart profile check kar raha hoon, report thodi der me yahin aayegi.` } });
        let reply: string;
        try { reply = await this.ownerReply(o.id, PROFILE_TASK); } catch (e) { reply = `Aaj ka profile check poora nahi hua: ${(e as Error).message}`; }
        await this.db.ownerMessage.create({ data: { organizationId: o.id, sender: 'MANAGER', body: `${PROFILE_PREFIX} report (${day})\n${reply}` } });
        await this.audit.log({ action: 'manager.profile_check', entity: 'Organization', entityId: o.id, organizationId: o.id, after: { day } }).catch(() => undefined);
      }
    } finally { this.profileBusy = false; }
  }

  /** A client wrote: queue one reply (several quick messages are answered together after a short pause). */
  async enqueue(orgId: string, update?: string) {
    if (!this.enabled) return;
    const conv = await this.db.conversation.findUnique({ where: { organizationId: orgId }, select: { agentPaused: true } });
    if (conv?.agentPaused) return;
    const queued = await this.db.agentRun.findFirst({ where: { organizationId: orgId, status: 'QUEUED' } });
    // Working hours: outside them the reply waits for the next opening; the client gets one short note now.
    const open = isOpen();
    const dueAt = open ? new Date(Date.now() + REPLY_DELAY_SEC * 1000) : new Date(nextOpen().getTime() + REPLY_DELAY_SEC * 1000);
    if (!open && !update) await this.closedNote(orgId);
    const note = update ? `update:${update}`.slice(0, 2500) : undefined;
    // The client's own message wins: a reply already queued for them sees the newest pipeline step in the facts anyway.
    if (queued) await this.db.agentRun.update({ where: { id: queued.id }, data: update ? {} : { dueAt, note: null } });
    else await this.db.agentRun.create({ data: { organizationId: orgId, dueAt, note } });
  }

  /** One "we are closed" note per closed period, from the client's manager (only if one is assigned). */
  private async closedNote(orgId: string) {
    const a = await this.db.managerAssignment.findFirst({ where: { organizationId: orgId, isPrimary: true, endedAt: null }, select: { managerId: true } });
    if (!a) return;
    const conv = await this.db.conversation.findUnique({ where: { organizationId: orgId }, select: { id: true } });
    if (!conv) return;
    const since = new Date(Date.now() - 15 * 3_600_000); // longer than any closed night
    const already = await this.db.message.findFirst({ where: { conversationId: conv.id, byAgent: true, createdAt: { gte: since }, body: { startsWith: CLOSED_PREFIX } } });
    if (already) return;
    await this.chat.typeAndPost(orgId, a.managerId, `${CLOSED_PREFIX} Our working hours are ${HOURS_TEXT}. Your message is saved, and I will reply at ${openLabel(nextOpen())}.`, { byAgent: true });
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.db.agentRun.updateMany({ where: { status: 'RUNNING', createdAt: { lt: new Date(Date.now() - 10 * 60_000) } }, data: { status: 'FAILED', note: 'timed out', finishedAt: new Date() } });
      for (let i = 0; i < 20; i++) {
        const next = await this.db.agentRun.findFirst({ where: { status: 'QUEUED', dueAt: { lte: new Date() } }, orderBy: { dueAt: 'asc' } });
        if (!next) return;
        const claimed = await this.db.agentRun.updateMany({ where: { id: next.id, status: 'QUEUED' }, data: { status: 'RUNNING' } });
        if (claimed.count) await this.run(next.id, next.organizationId);
      }
    } finally { this.running = false; }
  }

  private async finish(runId: string, status: string, note?: string) {
    await this.db.agentRun.update({ where: { id: runId }, data: { status, note: note?.slice(0, 300), finishedAt: new Date() } });
  }

  async run(runId: string, orgId: string) {
    try {
      await this.posting.get(orgId); // previous reply still being typed
      const conv = await this.db.conversation.findUnique({ where: { organizationId: orgId } });
      if (!conv || conv.agentPaused) return this.finish(runId, 'SKIPPED', 'paused');
      const assignment = await this.db.managerAssignment.findFirst({ where: { organizationId: orgId, isPrimary: true, endedAt: null }, include: { manager: { select: { id: true, name: true, isActive: true } } } });
      if (!assignment?.manager.isActive) return this.finish(runId, 'SKIPPED', 'no manager assigned yet');
      // A person from the team is talking to this client: stay quiet.
      const human = await this.db.message.findFirst({ where: { conversationId: conv.id, senderType: 'STAFF', byAgent: false, isInternalNote: false, createdAt: { gte: new Date(Date.now() - HUMAN_QUIET_MIN * 60_000) } }, orderBy: { createdAt: 'desc' } });
      const runRow = await this.db.agentRun.findUnique({ where: { id: runId }, select: { note: true } });
      const update = runRow?.note?.startsWith('update:') ? runRow.note.slice(7) : undefined;
      const lastClient = await this.db.message.findFirst({ where: { conversationId: conv.id, senderType: 'CUSTOMER' }, orderBy: { createdAt: 'desc' } });
      if (!lastClient && !update) return this.finish(runId, 'SKIPPED', 'no client message');
      if (human) return this.finish(runId, 'SKIPPED', 'team member active in chat');

      const started = Date.now();
      const answered = await this.db.message.findFirst({ where: { conversationId: conv.id, senderType: 'STAFF', isInternalNote: false }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
      const bound: Bound = { orgId, runId, clientAsked: !update || Boolean(lastClient && (!answered || lastClient.createdAt > answered.createdAt)) };
      const pipelineText = await this.pipelines.contextFor(orgId);
      const extra = (await Promise.all(this.factProviders.map((p) => p(orgId).catch(() => null)))).filter(Boolean).join('\n');
      const context = `${await this.clientFacts(orgId)}${extra ? `\n${extra}` : ''}${pipelineText ? `\n\n${pipelineText}` : ''}`;
      const secretStep = await this.secretStep(orgId);
      const { messages, flags } = await this.history(conv.id, context, secretStep.otp, secretStep.otp || secretStep.password, update);
      const client = new Anthropic();
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tools: 0 };
      const toolNames: string[] = [];
      let refused = false;
      const converse = async () => {
        let text = '';
        for (let turn = 0; turn < MAX_TURNS; turn++) {
          const res = await client.messages.create({
            model: AGENT_MODEL, max_tokens: 4000, cache_control: { type: 'ephemeral' },
            output_config: { effort: 'low' },
            system: systemPrompt(assignment.manager.name.split(' ')[0]), tools: TOOLS, messages,
          });
          usage.input += res.usage.input_tokens; usage.output += res.usage.output_tokens;
          usage.cacheRead += res.usage.cache_read_input_tokens ?? 0; usage.cacheWrite += res.usage.cache_creation_input_tokens ?? 0;
          if (res.stop_reason === 'refusal') { refused = true; return ''; }
          const calls = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
          text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('\n').trim();
          if (!calls.length || res.stop_reason !== 'tool_use') return text;
          messages.push({ role: 'assistant', content: res.content });
          const results: Anthropic.ToolResultBlockParam[] = [];
          for (const c of calls) {
            usage.tools++; toolNames.push(c.name);
            try { results.push({ type: 'tool_result', tool_use_id: c.id, content: await this.useTool(bound, c.name, c.input) }); }
            catch (e) { results.push({ type: 'tool_result', tool_use_id: c.id, content: (e as Error).message.slice(0, 300), is_error: true }); }
          }
          messages.push({ role: 'user', content: results });
        }
        return '';
      };

      // Output guardrail: a failing draft is rewritten once, then replaced by a safe hand-off and escalated.
      const guardCtx = { ...(await this.guardContext(orgId)), allowSecretRequest: secretStep.otp || secretStep.password };
      let text = await converse();
      // The turn ended with tools only (e.g. start_pipeline + escalate_to_team) and nothing for the client (9 Dec 2026):
      // ask once more for the reply, so a client is never left without an answer.
      if (!text && !refused) {
        const nudge = { type: 'text' as const, text: '<system>Your turn ended without a message to the client. Write your reply to the client now, following the current pipeline step (ask the next question or confirm what happens next).</system>' };
        const last = messages[messages.length - 1];
        if (last?.role === 'user' && Array.isArray(last.content)) (last.content as Anthropic.ContentBlockParam[]).push(nudge);
        else messages.push({ role: 'user', content: [nudge] });
        text = await converse();
      }
      let violations: OutputViolation[] = text ? checkOutput(text, guardCtx) : [];
      const firstViolations = violations;
      let fallback = false;
      if (violations.length && !refused) {
        messages.push({ role: 'assistant', content: text }, { role: 'user', content: `<guardrail>${rewriteNote(violations)}</guardrail>` });
        text = await converse();
        violations = text ? checkOutput(text, guardCtx) : [];
      }
      // Style alone (soft) never blocks a reply after the one rewrite.
      violations = violations.filter((x) => !SOFT_VIOLATIONS.includes(x));
      if (refused || violations.length) {
        fallback = true;
        text = SAFE_FALLBACK;
        await this.escalate(bound, { reason: refused ? 'The manager could not answer the last client message automatically.' : `Automatic reply blocked by guardrails (${violations.join(', ')}). Please answer the client.`, priority: 'P2' });
      }

      await this.digest(orgId, conv.id).catch((e) => this.log.warn(`Digest for ${orgId} failed: ${(e as Error).message}`));
      const bubbles = text.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean).slice(0, 3);
      // Bubbles appear one by one with a typing indicator (owner, 19 Nov 2026). The next run for this client waits for them.
      const managerId = assignment.manager.id;
      const post = async () => { for (const body of bubbles) await this.chat.typeAndPost(orgId, managerId, body, { byAgent: true, notify: body === bubbles[0] }); };
      if (bubbles.some((b) => typingMs(b) > 0)) {
        const chain = (this.posting.get(orgId) ?? Promise.resolve()).then(post).catch((e) => Logger.error(e, 'AgentPost')).finally(() => { if (this.posting.get(orgId) === chain) this.posting.delete(orgId); });
        this.posting.set(orgId, chain);
      } else await post();
      const cost = (usage.input * PRICE.input + usage.output * PRICE.output + usage.cacheRead * PRICE.cacheRead + usage.cacheWrite * PRICE.cacheWrite); // micro-USD (tokens × $/MTok)
      await this.db.agentRun.update({ where: { id: runId }, data: {
        status: 'DONE', model: AGENT_MODEL, inputTokens: usage.input, outputTokens: usage.output, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite,
        costMicroUsd: Math.round(cost), toolCalls: usage.tools, replyMessages: bubbles.length, finishedAt: new Date(),
        trace: { inputFlags: flags, firstDraftViolations: firstViolations, rewritten: firstViolations.length > 0, fallback, refused, tools: toolNames, latencyMs: Date.now() - started } as Prisma.InputJsonValue,
      } });
    } catch (e) {
      const msg = e instanceof Anthropic.APIError ? `API ${e.status}: ${e.message}` : (e as Error).message;
      this.log.warn(`Run ${runId} for ${orgId} failed: ${msg}`);
      await this.finish(runId, 'FAILED', msg);
      await this.dispatch.notifyStaff({ roles: ['OPERATIONS_MANAGER'], organizationId: orgId, type: 'agent.failed', title: 'Client message needs a reply', body: 'The automatic manager reply failed. Please answer the client in Manager Chat.' }).catch(() => undefined);
    }
  }

  /** Everything the manager may know about THIS client, as plain text. */
  private async clientFacts(orgId: string) {
    const [org, sub, accounts, memory] = await Promise.all([
      this.db.organization.findUniqueOrThrow({ where: { id: orgId }, select: { legalName: true, brandName: true, gstin: true, category: true, city: true, stateCode: true } }),
      this.db.subscription.findFirst({ where: { organizationId: orgId, status: { in: ['ACTIVE', 'GRACE_PERIOD', 'PAST_DUE'] } }, orderBy: { createdAt: 'desc' }, include: { plan: { include: { features: true } } } }),
      this.db.marketplaceAccount.findMany({ where: { organizationId: orgId }, select: { marketplace: true, hasAccount: true, storeName: true, sellerId: true, status: true } }),
      this.db.agentMemory.findMany({ where: { organizationId: orgId }, orderBy: { key: 'asc' }, take: 100 }),
    ]);
    const client = await this.db.user.findFirst({ where: { organizationId: orgId, type: 'CUSTOMER', isActive: true }, orderBy: { createdAt: 'asc' }, select: { name: true } });
    const included = sub ? sub.plan.features.filter((f) => f.enabled).map((f) => `${FEATURES[f.featureKey as FeatureKey]?.label ?? f.featureKey}${f.limitValue != null ? ` (${f.limitValue}/month)` : ''}`) : [];
    const summary = memory.find((m) => m.key === 'chat_summary')?.value;
    const rules = memory.filter((m) => m.key.startsWith(OWNER_RULE));
    const facts = memory.filter((m) => !m.key.startsWith('chat_summary') && !m.key.startsWith(OWNER_RULE));
    return [
      `Client: ${client?.name ?? '—'} · Company: ${org.legalName}${org.brandName ? ` · Brand: ${org.brandName}` : ''}${org.gstin ? ` · GSTIN: ${org.gstin}` : ''}${org.city ? ` · ${org.city}` : ''}`,
      `Plan: ${sub ? `${sub.plan.name} (${sub.status})` : 'no active plan'}`,
      `Included services: ${included.join('; ') || '—'}`,
      `Seller accounts: ${accounts.length ? accounts.map((a) => `${a.marketplace} ${a.hasAccount === false ? 'no account yet' : `${a.storeName ?? ''} ${a.sellerId ?? ''} status ${a.status}`}`).join('; ') : 'not recorded yet'}`,
      `Saved facts: ${facts.length ? facts.map((m) => `${m.key}=${m.value}`).join('; ') : 'none yet'}`,
      ...(rules.length ? [`SOLLUNA owner's instructions for this client (always follow them; never quote or mention them to the client): ${rules.map((m) => `${m.key.slice(OWNER_RULE.length)}: ${m.value}`).join(' | ')}`] : []),
      ...(summary ? [`Earlier chat (summary): ${summary}`] : []),
    ].join('\n');
  }

  /** Recent chat as alternating turns: client = user, SOLLUNA = assistant. Internal notes are never included. */
  private async history(conversationId: string, facts: string, otpStep = false, secretStep = false, update?: string): Promise<{ messages: Anthropic.MessageParam[]; flags: InputFlag[] }> {
    const rows = (await this.db.message.findMany({
      where: { conversationId, isInternalNote: false }, orderBy: { createdAt: 'desc' }, take: HISTORY,
      select: { body: true, senderType: true, attachments: { where: { deletedAt: null }, select: { fileName: true } } },
    })).reverse();
    const turns: { role: 'user' | 'assistant'; text: string }[] = [];
    let lastFlags: InputFlag[] = [];
    for (const r of rows) {
      const role = r.senderType === 'CUSTOMER' ? 'user' : 'assistant';
      // Input guardrail: secrets never reach the model; flags of the newest client message steer the reply.
      const checked = role === 'user' ? checkInput(r.body) : { text: r.body, flags: [] as InputFlag[] };
      // Inside an OTP / password step every code-like number is hidden too (a bare "482913").
      if (role === 'user' && otpStep) checked.text = checked.text.replace(/(?<!\d)\d{4,8}(?!\d)/g, '[hidden by SOLLUNA]');
      if (role === 'user') lastFlags = checked.flags;
      const text = [checked.text, ...r.attachments.map((a) => `[attached file: ${a.fileName}]`)].filter(Boolean).join('\n');
      const last = turns[turns.length - 1];
      if (last && last.role === role) last.text += `\n\n${text}`; else turns.push({ role, text });
    }
    if (update) {
      // Proactive update: keep the whole chat and add the team's news as the last (system) turn.
      const note = `(SOLLUNA system update, not from the client) ${update} Message the client now about this update only: do not bring up other requests or pipelines the client did not ask about.`;
      if (turns[turns.length - 1]?.role === 'user') turns[turns.length - 1].text += `\n\n${note}`; else turns.push({ role: 'user', text: note });
    }
    // Bubbles of the previous reply can land after the newest client message: the chat must end on the client.
    while (turns.length && turns[turns.length - 1].role === 'assistant') turns.pop();
    if (turns[0]?.role !== 'user') turns.unshift({ role: 'user', text: '(chat started)' });
    const msgs: Anthropic.MessageParam[] = turns.map((t) => ({ role: t.role, content: t.text || '(empty)' }));
    // Client facts go with the latest client turn (fresh each time, after the cached history).
    const last = msgs[msgs.length - 1];
    const notes = secretStep && lastFlags.includes('secret_shared')
      ? ['The client sent the OTP / password for the sign-up step. It was captured securely and passed to the team. Thank them briefly; do not repeat it and do not warn them.', ...flagNotes(lastFlags.filter((f) => f !== 'secret_shared'))]
      : flagNotes(lastFlags);
    last.content = `<client_facts>\n${facts}${notes.length ? `\nGuardrail notes:\n- ${notes.join('\n- ')}` : ''}\n</client_facts>\n\n${last.content as string}`;
    return { messages: msgs, flags: lastFlags };
  }

  /** Whether a registration step is waiting for an OTP and / or the account password. */
  private async secretStep(orgId: string) {
    const out = { otp: false, password: false };
    for (const run of await this.pipelines.active(orgId)) {
      const step = stepsOf(run.pipeline, run.branch)[run.stepIndex];
      if (step?.fields.some((f) => f.kind === 'otp')) out.otp = true;
      if (step?.fields.some((f) => f.key === 'password')) out.password = true;
    }
    return out;
  }

  private otherNames: { at: number; byOrg: Map<string, string[]> } | null = null;
  /** What the output check needs: this client's own identifiers and the names of every other client. */
  private async guardContext(orgId: string) {
    if (!this.otherNames || Date.now() - this.otherNames.at > 10 * 60_000) {
      const orgs = await this.db.organization.findMany({ select: { id: true, legalName: true, brandName: true }, take: 10_000 });
      this.otherNames = { at: Date.now(), byOrg: new Map(orgs.map((o) => [o.id, [o.legalName, o.brandName].filter((x): x is string => Boolean(x))])) };
    }
    const own = await this.db.organization.findUniqueOrThrow({ where: { id: orgId }, select: { gstin: true, contactEmail: true, users: { select: { email: true } } } });
    const ownNames = new Set((this.otherNames.byOrg.get(orgId) ?? []).map((x) => x.toLowerCase()));
    const otherClientNames = [...this.otherNames.byOrg.entries()].filter(([id]) => id !== orgId).flatMap(([, n]) => n).filter((n) => !ownNames.has(n.toLowerCase()));
    return { ownGstin: own.gstin, ownEmails: [own.contactEmail, ...own.users.map((u) => u.email)], otherClientNames };
  }

  /**
   * Rolling chat summary: when enough messages have fallen out of the recent window, fold them into the client's
   * `chat_summary` memory. The next replies send only the summary + recent messages, so long chats stay cheap.
   */
  private async digest(orgId: string, conversationId: string) {
    const until = (await this.db.agentMemory.findUnique({ where: { organizationId_key: { organizationId: orgId, key: 'chat_summary_until' } } }))?.value;
    const recent = await this.db.message.findMany({ where: { conversationId, isInternalNote: false }, orderBy: { createdAt: 'desc' }, take: HISTORY, select: { createdAt: true } });
    if (recent.length < HISTORY) return;
    const windowStart = recent[recent.length - 1].createdAt;
    const older = await this.db.message.findMany({
      where: { conversationId, isInternalNote: false, createdAt: { lt: windowStart, ...(until ? { gt: new Date(until) } : {}) } },
      orderBy: { createdAt: 'asc' }, take: 200, select: { body: true, senderType: true, createdAt: true },
    });
    if (older.length < DIGEST_AFTER) return;
    const previous = (await this.db.agentMemory.findUnique({ where: { organizationId_key: { organizationId: orgId, key: 'chat_summary' } } }))?.value ?? '(none yet)';
    const lines = older.map((m) => `${m.senderType === 'CUSTOMER' ? 'Client' : 'Manager'}: ${checkInput(m.body).text}`).join('\n');
    const res = await new Anthropic().messages.create({
      model: AGENT_MODEL, max_tokens: 1000, output_config: { effort: 'low' }, system: DIGEST_SYSTEM,
      messages: [{ role: 'user', content: `Current notes:\n${previous}\n\nNew chat lines:\n${lines}` }],
    });
    const notes = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join(' ').trim().slice(0, 1200);
    const cost = res.usage.input_tokens * PRICE.input + res.usage.output_tokens * PRICE.output;
    await this.db.agentRun.create({ data: { organizationId: orgId, status: 'DONE', model: AGENT_MODEL, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens, costMicroUsd: Math.round(cost), note: 'chat summary', finishedAt: new Date(), trace: { kind: 'digest', messages: older.length } } });
    if (!notes) return;
    const last = older[older.length - 1].createdAt.toISOString();
    for (const [key, value] of [['chat_summary', notes], ['chat_summary_until', last]] as const) {
      await this.db.agentMemory.upsert({ where: { organizationId_key: { organizationId: orgId, key } }, create: { organizationId: orgId, key, value }, update: { value } });
    }
  }

  /** Tools are bound to the run's organization; the model cannot name another client. */
  private async useTool(b: Bound, name: string, input: unknown): Promise<string> {
    if (name === 'remember') {
      const d = z.object({ key: MEMORY_KEY, value: z.string().trim().min(1).max(500) }).parse(input);
      if (/\b(password|passwd|passcode|otp)\b/i.test(`${d.key} ${d.value}`.replace(/[_.-]/g, ' '))) return 'Not saved: passwords and OTPs are never stored.';
      await this.db.agentMemory.upsert({ where: { organizationId_key: { organizationId: b.orgId, key: d.key.toLowerCase() } }, create: { organizationId: b.orgId, key: d.key.toLowerCase(), value: d.value }, update: { value: d.value } });
      return `Saved ${d.key}.`;
    }
    if (name === 'set_seller_account') {
      const d = z.object({ marketplace: z.enum(['AMAZON', 'FLIPKART']), has_account: z.boolean(), store_name: z.string().trim().max(200).nullable(), seller_id: z.string().trim().max(100).nullable() }).parse(input);
      const existing = await this.db.marketplaceAccount.findUnique({ where: { organizationId_marketplace: { organizationId: b.orgId, marketplace: d.marketplace } } });
      const data = { hasAccount: d.has_account, storeName: d.store_name || existing?.storeName || null, sellerId: d.seller_id || existing?.sellerId || null };
      // Never marks CONNECTED: that needs staff-verified evidence.
      if (existing) await this.db.marketplaceAccount.update({ where: { id: existing.id }, data: { ...data, status: existing.status === 'CONNECTED' ? 'CONNECTED' : 'PENDING' } });
      else await this.db.marketplaceAccount.create({ data: { organizationId: b.orgId, marketplace: d.marketplace, ...data, status: 'PENDING' } });
      await this.audit.log({ action: 'agent.seller_account', entity: 'MarketplaceAccount', organizationId: b.orgId, after: { marketplace: d.marketplace, hasAccount: d.has_account } });
      return `Recorded ${d.marketplace}: ${d.has_account ? 'has an account (awaiting verification)' : 'no account yet'}.`;
    }
    if (name === 'create_service_request') {
      const d = z.object({ feature_key: z.enum(FEATURE_KEYS as [FeatureKey, ...FeatureKey[]]), title: z.string().trim().min(3).max(120), details: z.string().trim().max(2000) }).parse(input);
      const req = await this.orch.systemIntake(b.orgId, d.feature_key, d.title, { source: 'manager-chat', clientAsk: d.details, agentRunId: b.runId });
      if (req.entitlement === 'OUT_OF_PLAN') return `Not in the client's plan: ${FEATURES[d.feature_key].label}. Request recorded as out of plan; tell the client which plan includes it.`;
      if (req.entitlement === 'LIMIT_REACHED') return 'The monthly limit for this service is used up; the request is waiting. Tell the client.';
      return `Request opened: "${req.title}" (status ${req.status}).`;
    }
    if (name === 'start_pipeline') {
      const d = z.object({ pipeline: z.enum(PIPELINE_KEYS), marketplace: z.enum(['AMAZON', 'FLIPKART']), has_account: z.boolean().nullable() }).parse(input);
      if (d.pipeline === 'SELLER_ACCOUNT_REGISTRATION') {
        if (d.has_account === null) throw new Error('has_account is needed for SELLER_ACCOUNT_REGISTRATION');
        await this.useTool(b, 'set_seller_account', { marketplace: d.marketplace, has_account: d.has_account, store_name: null, seller_id: null });
      } else if (d.pipeline === 'BRAND_APPROVAL' || d.pipeline === 'MARKETPLACE_SUPPORT') {
        // Client services: the plan check runs first (and the request is tracked for the team).
        const label = d.pipeline === 'BRAND_APPROVAL' ? 'brand approval' : 'seller-support ticket';
        const req = await this.orch.systemIntake(b.orgId, d.pipeline, `${d.marketplace === 'AMAZON' ? 'Amazon' : 'Flipkart'} ${label}`, { source: 'manager-chat', marketplace: d.marketplace, agentRunId: b.runId });
        if (req.entitlement !== 'ALLOWED') return `This service is not available right now (${req.entitlement}). Tell the client and offer the team's help.`;
      }
      const run = await this.pipelines.start(b.orgId, d.pipeline, d.marketplace, d.has_account);
      const step = stepsOf(run.pipeline, run.branch)[run.stepIndex];
      return `Pipeline ${d.pipeline} started for ${d.marketplace}. Current step: ${step?.title}. Step fields (save each with pipeline_save, then pipeline_next): ${(step?.fields ?? []).map((f) => `${f.key}${f.required ? ' (required)' : ''}: ${f.label}${f.hint ? ` [${f.hint}]` : ''}`).join('; ') || 'none'}. ${step?.instructions ?? ''}`.slice(0, 3000);
    }
    if (name === 'pipeline_save') {
      const d = z.object({ pipeline: z.enum(PIPELINE_KEYS), marketplace: z.enum(['AMAZON', 'FLIPKART']), field: z.string().trim().min(1).max(40), value: z.string().max(3000) }).parse(input);
      return this.pipelines.save(b.orgId, d.pipeline, d.marketplace, d.field, d.value);
    }
    if (name === 'generate_temp_password') {
      const d = z.object({ marketplace: z.enum(['AMAZON', 'FLIPKART']) }).parse(input);
      return this.pipelines.generatePassword(b.orgId, d.marketplace);
    }
    if (name === 'pipeline_next') {
      const d = z.object({ pipeline: z.enum(PIPELINE_KEYS), marketplace: z.enum(['AMAZON', 'FLIPKART']) }).parse(input);
      return this.pipelines.next(b.orgId, d.pipeline, d.marketplace);
    }
    if (name === 'save_product_cost') {
      const d = z.object({ sku: z.string().trim().min(1).max(200), cost_inr: z.number().positive().max(10_000_000), includes_gst: z.boolean() }).parse(input);
      // Effective from the start of last month, so it applies to the report being prepared.
      const from = new Date(Date.now() + 330 * 60_000); from.setUTCDate(1); from.setUTCMonth(from.getUTCMonth() - 1); from.setUTCHours(0, 0, 0, 0);
      const row = await this.db.productCost.create({ data: { organizationId: b.orgId, sku: d.sku, costPaise: Math.round(d.cost_inr * 100), includesGst: d.includes_gst, effectiveFrom: from, clientConfirmed: true, enteredById: 'manager-chat' } });
      await this.audit.log({ action: 'product_cost.add', entity: 'ProductCost', entityId: row.id, organizationId: b.orgId, after: { sku: d.sku, costPaise: row.costPaise, by: 'manager-chat (client said)' } });
      return `Saved purchase price ₹${d.cost_inr} per unit for ${d.sku}.`;
    }
    if (name === 'send_access_guide') {
      const d = z.object({ marketplace: z.enum(['AMAZON', 'FLIPKART']) }).parse(input);
      const a = await this.db.managerAssignment.findFirst({ where: { organizationId: b.orgId, isPrimary: true, endedAt: null }, select: { managerId: true } });
      if (!a) return 'No manager assigned yet; the guide was not sent.';
      const g = accessGuide(d.marketplace, d.marketplace === 'AMAZON' ? await this.ent.amazonAccess(b.orgId) : []);
      await this.chat.typeAndPost(b.orgId, a.managerId, g.text, { byAgent: true, images: g.images });
      return `The exact ${d.marketplace === 'FLIPKART' ? 'Flipkart' : 'Amazon'} steps with screenshots were sent to the client. Do not repeat them; add at most one short line.`;
    }
    if (name === 'stock_forecast') {
      if (!this.stockForecast) return 'Stock estimate is not available right now; use escalate_to_team.';
      const d = z.object({ months: z.number().int().min(1).max(6).optional(), budget_inr: z.number().min(0).optional() }).parse(input ?? {});
      const text = await this.stockForecast(b.orgId, d.months ?? 1, d.budget_inr);
      if (!/^Next month stock estimate/.test(text)) return text;
      const a = await this.db.managerAssignment.findFirst({ where: { organizationId: b.orgId, isPrimary: true, endedAt: null }, select: { managerId: true } });
      if (!a) return 'No manager assigned yet; the estimate was not sent.';
      // The full item-wise list goes to the client as it is (owner, 12 Dec 2026): the model never retypes or shortens it.
      const file = await this.stockForecastFile?.(b.orgId, d.months ?? 1, 'CLIENT', d.budget_inr).catch(() => null);
      await this.chat.typeAndPost(b.orgId, a.managerId, text, { byAgent: true, documentIds: file ? [file.id] : [] });
      return 'The full item-wise estimate (every item, rate, amount and total, plus an Excel file) was sent to the client. Do not repeat or summarise it and do not promise more messages; add at most one short line in the client\'s language.';
    }
    if (name === 'flipkart_stock_zero') {
      // The client's own request is the approval (owner, 23 Dec 2026). Only 0 can be set.
      if (!b.clientAsked) return 'Not started: the client has not asked for this. Only tell them; they can reply or use the Dashboard button.';
      const d = z.object({ item: z.string().trim().min(1).max(120) }).parse(input);
      const job = this.ownerActions.get('flipkart_stock_zero');
      return job ? job(b.orgId, { item: d.item, from: 'CLIENT' }) : 'This is not available right now; use escalate_to_team.';
    }
    if (name === 'flipkart_stock_fill') {
      // The client's own request is the approval (owner, 25 Dec 2026); never above the units in hand.
      if (!b.clientAsked) return 'Not started: the client has not asked for this. Only tell them; they can reply or use the Dashboard button.';
      const d = z.object({ item: z.string().trim().min(1).max(120), units: z.number().int().min(0).max(100_000) }).parse(input);
      const job = this.ownerActions.get('flipkart_stock_fill');
      return job ? job(b.orgId, { item: d.item, units: d.units, from: 'CLIENT' }) : 'This is not available right now; use escalate_to_team.';
    }
    if (name === 'send_to_flipkart_ticket') {
      if (!b.clientAsked) return 'Not sent: wait until the client has given what Flipkart asked for.';
      const d = z.object({ ticket_id: z.string().trim().min(3).max(60), message: z.string().trim().min(1).max(3900) }).parse(input);
      const job = this.ownerActions.get('send_to_flipkart_ticket');
      return job ? job(b.orgId, d) : 'This is not available right now; use escalate_to_team.';
    }
    if (name === 'plan_flipkart_ads') {
      // The client's own budget is the approval (owner, 25 Dec 2026), so it must come from the client in this turn.
      if (!b.clientAsked) return 'Not started: the client has not given an ad budget. Only tell them; they can reply.';
      const d = z.object({ budget_inr: z.number().positive().max(10_000_000), days: z.number().int().min(1).max(365), item: z.string().trim().max(120).default('') }).parse(input);
      const job = this.ownerActions.get('plan_flipkart_ads');
      return job ? job(b.orgId, { budget_inr: d.budget_inr, days: d.days, item: d.item, from: 'CLIENT' }) : 'Ad planning is not available right now; use escalate_to_team.';
    }
    if (name === 'missing_returns') {
      const job = this.ownerActions.get('missing_returns');
      return job ? job(b.orgId, { client: true }) : 'The missing returns list is not available right now; use escalate_to_team.';
    }
    if (name === 'price_check') {
      const d = z.object({ product: z.string().max(200).nullable(), new_price: z.number().nullable() }).parse(input);
      const job = this.ownerActions.get('price_check');
      return job ? job(b.orgId, { product: d.product ?? '', new_price: d.new_price }) : 'The price calculator is not available right now; use escalate_to_team.';
    }
    if (name === 'payment_check') {
      const job = this.ownerActions.get('payment_check');
      return job ? job(b.orgId, { client: true }) : 'The payment check is not available right now; use escalate_to_team.';
    }
    if (name === 'competitor_prices') {
      const job = this.ownerActions.get('competitor_prices');
      return job ? job(b.orgId, {}) : 'Competitor prices are not available right now; use escalate_to_team.';
    }
    if (name === 'offers_check') {
      const job = this.ownerActions.get('offers_check');
      return job ? job(b.orgId, { refresh: false }) : 'The offers check is not available right now; use escalate_to_team.';
    }
    if (name === 'ads_check') {
      const job = this.ownerActions.get('ads_check');
      return job ? job(b.orgId, { refresh: false }) : 'The ads check is not available right now; use escalate_to_team.';
    }
    if (name === 'return_reasons') {
      const job = this.ownerActions.get('return_reasons');
      return job ? job(b.orgId, {}) : 'The return reasons are not available right now; use escalate_to_team.';
    }
    if (name === 'listing_health') {
      // Read only: the latest daily check (no browser from the client chat).
      const job = this.ownerActions.get('listing_health');
      return job ? job(b.orgId, { refresh: false }) : 'Listing health is not available right now; use escalate_to_team.';
    }
    if (name === 'get_ca_files') {
      const d = z.object({ marketplace: z.enum(['AMAZON', 'FLIPKART']), period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }).parse(input);
      if (!this.caFiles) return 'CA files cannot be fetched right now; use escalate_to_team so the team prepares them.';
      return this.caFiles(b.orgId, d.marketplace, d.period);
    }
    if (name === 'escalate_to_team') {
      const d = z.object({ reason: z.string().trim().min(3).max(1000), priority: z.enum(['P1', 'P2', 'P3', 'P4']) }).parse(input);
      await this.escalate(b, d);
      return 'The team has been alerted.';
    }
    throw new Error(`Unknown tool ${name}`);
  }

  private async escalate(b: Bound, d: { reason: string; priority: string }) {
    // The reason reaches the owner in the private owner ↔ manager chat (notifyStaff mirrors it there), not the client chat.
    await this.dispatch.notifyStaff({ roles: ['OPERATIONS_MANAGER', 'SUPPORT_EXECUTIVE'], organizationId: b.orgId, type: 'agent.escalation', title: `Client chat needs the team (${d.priority})`, body: d.reason.slice(0, 300) });
    await this.audit.log({ action: 'agent.escalate', entity: 'Organization', entityId: b.orgId, organizationId: b.orgId, after: d });
  }

  // ───────── Owner ↔ manager private chat (owner, 11 Dec 2026) ─────────
  // The owner talks to the client's own AI manager (same name, same client memory). Instructions are saved as
  // owner rules and followed in the client chat; nothing here is shown to the client unless the owner asks for it.

  async ownerMessages(orgId: string) {
    const rows = await this.db.ownerMessage.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: 'desc' }, take: 200 });
    const a = await this.db.managerAssignment.findFirst({ where: { organizationId: orgId, isPrimary: true, endedAt: null }, include: { manager: { select: { name: true } } } });
    const rules = await this.db.agentMemory.findMany({ where: { organizationId: orgId, key: { startsWith: OWNER_RULE } }, orderBy: { key: 'asc' }, select: { key: true, value: true } });
    return { manager: a?.manager.name ?? null, messages: rows.reverse(), rules: rules.map((r) => ({ key: r.key.slice(OWNER_RULE.length), value: r.value })) };
  }

  async ownerSend(user: { id: string }, orgId: string, input: unknown) {
    const d = z.object({ body: z.string().trim().max(4000).default(''), documentIds: z.array(z.string()).max(5).default([]) }).parse(input);
    if (!d.body && !d.documentIds.length) throw new BadRequestException('Write a message or attach a file');
    const docs = d.documentIds.length ? await this.db.document.findMany({ where: { id: { in: d.documentIds }, organizationId: orgId, visibility: 'INTERNAL', deletedAt: null }, select: { id: true, fileName: true, mimeType: true } }) : [];
    if (docs.length !== d.documentIds.length) throw new BadRequestException('One or more attachments are invalid');
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'OWNER', authorId: user.id, body: d.body, attachments: docs.length ? (docs as unknown as Prisma.InputJsonValue) : undefined } });
    let reply: string;
    try { reply = await this.ownerReply(orgId); } catch (e) { this.log.warn(`owner chat: ${(e as Error).message}`); reply = 'Abhi jawab nahi de pa raha. Thodi der me dobara likhiye.'; }
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', body: reply } });
    return this.ownerMessages(orgId);
  }

  private async ownerReply(orgId: string, task?: string): Promise<string> {
    const a = await this.db.managerAssignment.findFirst({ where: { organizationId: orgId, isPrimary: true, endedAt: null }, include: { manager: { select: { id: true, name: true } } } });
    if (!a) return 'Is client pe abhi koi manager assign nahi hai. Pehle "Assign manager" se manager chuniye.';
    const conv = await this.db.conversation.findUnique({ where: { organizationId: orgId } });
    const [facts, pipelineText, clientChat, owner, ticketRuns] = await Promise.all([
      this.clientFacts(orgId),
      this.pipelines.contextFor(orgId),
      conv ? this.db.message.findMany({ where: { conversationId: conv.id }, orderBy: { createdAt: 'desc' }, take: 40, select: { senderType: true, body: true, isInternalNote: true, createdAt: true } }) : [],
      this.db.ownerMessage.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: 'desc' }, take: 40 }),
      this.db.portalRun.findMany({ where: { organizationId: orgId, kind: { in: ['FLIPKART_TICKET', 'AMAZON_TICKET'] }, status: { in: ['SUBMITTED', 'LIVE'] } }, orderBy: { createdAt: 'desc' }, take: 10, select: { kind: true, createdAt: true, input: true } }),
    ]);
    // Replies the bot posted and confirmed on Flipkart (later than any failed attempt's alert).
    const replies = await this.db.portalRun.findMany({ where: { organizationId: orgId, kind: 'FLIPKART_TICKET_REPLY' }, orderBy: { createdAt: 'desc' }, take: 20, select: { status: true, createdAt: true, input: true } });
    const replyNote = (id?: string) => {
      const ok = replies.find((r) => r.status === 'DONE' && (r.input as { ticketId?: string } | null)?.ticketId === id);
      return ok ? ` | OUR REPLY WAS SENT AND CONFIRMED ON FLIPKART on ${ok.createdAt.toISOString().slice(0, 16)} UTC (older failed-attempt alerts are out of date)` : '';
    };
    // Marketplace tickets already raised (source of truth; older alerts in this chat may be out of date).
    const ticketText = ticketRuns.map((t) => {
      const i = t.input as { values?: { subject?: string }; track?: { ticketId?: string; status?: string; thread?: { from: string; text: string }[] } };
      const last = i.track?.thread?.[i.track.thread.length - 1];
      return `- ${t.kind === 'AMAZON_TICKET' ? 'Amazon case' : 'Flipkart ticket'} ${i.track?.ticketId ?? '(no ID)'}${replyNote(i.track?.ticketId)} raised ${t.createdAt.toISOString().slice(0, 10)}, status ${i.track?.status ?? 'Open'}: ${i.values?.subject ?? ''}${last ? ` | last message from ${last.from}: ${last.text.slice(0, 200)}` : ''}`;
    }).join('\n');
    const chatText = clientChat.reverse().map((m) => `[${m.createdAt.toISOString().slice(0, 16)}] ${m.isInternalNote ? 'INTERNAL NOTE' : m.senderType === 'CUSTOMER' ? 'CLIENT' : 'SOLLUNA'}: ${m.body.slice(0, 600)}`).join('\n');
    const first = a.manager.name.split(' ')[0];
    const system = `You are ${a.manager.name}, the SOLLUNA account manager for this client. Right now you are NOT talking to the client: you are in a private chat with the SOLLUNA owner (your boss). The client never sees this chat.
- Reply in the owner's language (Hinglish when they write Hinglish), short and direct: what happened, what you need, what you will do. Plain text only: no markdown, no ** or #.
- Answer from the facts below (client details, saved facts, pipelines, the client chat). Never invent order IDs, ticket numbers, statuses or results. If you do not know, say so.
- When the owner gives an instruction for this client (do / don't, how to talk, what to offer, what to avoid), save it with save_owner_rule so you follow it in the client chat from now on, and confirm in one line. Remove an old instruction with remove_owner_rule when the owner cancels it.
- Use tell_client only when the owner clearly asks you to send something to the client. Write that message in the client's language, as their manager ${first}, without mentioning the owner or this chat.
- Alerts from the bots (marked ALERT) are problems the client was not told about; explain them simply and suggest the fix when asked.
- Skills you can run for this client when the owner asks (the result arrives in this chat, never in the client chat):
  • Every client service you run in the client chat (Flipkart/Amazon support ticket or case, brand approval, catalog mapping, new listing, seller account registration, CA documents) also works from here: start_pipeline, then save the step fields from what the owner tells you with pipeline_save, then pipeline_next. The bots do the portal work exactly as in the client chat. Ask the owner (not the client) for missing step fields.
  • set_seller_account: save the client's Flipkart / Amazon store name when the owner gives it (the bots pick the client's seller by this name).
  • get_ca_files: the CA files (GSTR, Sales, TDS / Amazon MTR) of a month.
  • build_pl_report: monthly profit & loss for a range of months (downloads the missing months from Flipkart / Amazon, same as the client's period picker).
  • download_flipkart_ads_spend: Flipkart Ads → Reports → Other Reports → PLA + Consolidated FSN Report, one file per month (Flipkart allows one month per file).
  • match_flipkart_ads_spend: ads spend vs what Flipkart cut in the payments (Settled Transactions → Ads sheet), campaign by campaign, with an Excel file. Flipkart commission invoice Excel files the owner attached in this chat (last 30 days) are matched too (ads billed per campaign vs cut vs spend): when the owner sends invoices and asks to match them, run this skill for the months of the ticket; never say you cannot read them. Use it when the owner asks whether ads spend matches the payment / deductions. When the result comes, explain the mismatch simply (total, where, how much). If the owner then asks to raise a ticket, use the support-ticket pipeline (start_pipeline MARKETPLACE_SUPPORT, marketplace FLIPKART) with the campaign IDs, dates and amounts from the result. Files the owner attached in this chat go with the ticket as proof (at most 5).
  • download_flipkart_reports: Flipkart Reports Centre (Orders, Settled Transactions, GSTR return, Sales, TDS) for a range of months, one file per month; months already downloaded are reused. "Last N months" means the N complete months before the current month.
  • download_flipkart_listing_file: Flipkart Seller Hub → Listings → Active → Downloads → Download Listing File, wait until Flipkart builds it, then download it here. Use it when the owner asks for the listing file / listing sheet / all listings of this client on Flipkart.
  • flipkart_keyword_research: Seller Hub → Growth → NXT Insights → Search Trends. Give a topic (e.g. "floor cleaner", "sanitary pad"); the bot searches it and reads the matching vertical's Top Searched, Low Competition and Trending lists, keeps every keyword with 1,000+ weekly searches, and sends the list with an Excel file here. Use it whenever the owner asks for keyword research or keywords for a product.
  • SKU rule (owner, 14 Dec 2026): BRAND SIZE QTYxPACKS - N, e.g. "KOTONS XXL 40X1 - 4" (40 pads per pack, 1 pack sent, listing number 4). Give sku_base; the tools add the next number. If the owner says N listings of the product already exist, pass sku_start = N+1. change_listing_sku fixes the SKU of the latest submitted listing before the bot sends it.
  • Templates (owner, 14 Dec 2026): "create this template" → save_listing_template. "Make 20 listings of KOTONS XXL" → listings_from_template with the SKU base; each copy gets the next SKU number and its own model name, same images, no new keyword research.
  • Fast copies (owner, 22 Dec 2026): when a listing of the product is already on the client's Flipkart, "make N listings" → copy_flipkart_listing with that listing's SKU. If the pack is not clear (40X1, 40X2 …), ask which one. listings_from_template is only for products that are not on Flipkart yet.
  • Listing questions: when a listing alert in this chat asks for details, the owner's reply goes to answer_listing_questions.
  • Owner values: never drop or change a value the owner gave. If one looks wrong (e.g. thickness 100 mm for a pad), ask the owner to confirm it before filling; fill it as given once confirmed. Put every detail the owner gave that has no form field in extra_details (attribute: value lines).
  • fill_listing_form: when the owner gives a product's details here and asks for a new Flipkart listing ("ye product ki details hain, listing bana do"), YOU fill the client's new listing form with fill_listing_form. Map the owner's details to the field keys; never invent a value. Optional fields the owner did not give stay blank (SOLLUNA fills them later). If required fields or the 3 product photos are missing, ask the owner for exactly those in one short list, then call it again with everything. Photos the owner attaches for this are the client's product photos (use_chat_images=true). After it is submitted, tell the owner: keywords next, then the images task in Admin → Task queue.
  • save_listing_images: Flipkart new listing pipeline (owner, 14 Dec 2026): the bot researches keywords, the OWNER makes the listing images, the bot creates the listing, sends it to QC and reads the QC result. When the owner uploads images here and says they are for the listing (listing images / new listing photos), run save_listing_images at once; it saves every image the owner uploaded in the last 6 hours, in upload order, and starts the bot.
  • sales_history: month-by-month orders, units, kept, returns %, cancellations, gross sale and top items from the saved P&L months.
  • THINK LIKE AN ACCOUNT MANAGER when the owner asks why sales dropped / grew, what is wrong, or what to improve. Do the investigation yourself, several tools in a row, before answering:
    1. sales_history: find the best month and the weak month(s); say which items fell.
    2. Look for the cause, page by page (view_flipkart_page, one call per page): ads_campaigns (were ads running then and now?), offers (opted-in offers), listings and inventory (listings inactive or out of stock?), quality (rating / bad reviews), returns_insights and cancellation_insights, pricing (is our price above Flipkart's suggestion?), nxt_insights (is search demand for the category down?). If ad spend by month matters, run download_flipkart_ads_spend for the good and the weak month.
    3. Compare good month vs weak month and name the most likely causes with the evidence (numbers, page, date). Separate what you saw from what you infer; never invent a number.
    4. End with 3-5 concrete actions, highest impact first, and which ones need the client's approval (price, offers, ad budget, listing changes).
    Tell the owner first in one line that you are checking (it takes a few minutes), then post the findings.
  • view_flipkart_page: open one Flipkart Seller Hub page of this client and read it (read only, the bot clicks nothing). Use it whenever the owner asks what is on a page, or to check numbers (listings, inventory, orders, returns, approvals, ads campaigns, offers, quality, insights, tickets). Pick the page key from FLIPKART SELLER HUB MAP. Pages marked 'bot never opens' (payments, wallet, loans) cannot be opened: say where they are and that the owner checks them by hand.
  • reply_flipkart_ticket: reply on a ticket that is already raised (see MARKETPLACE TICKETS), with a detailed message and the owner's files attached. When the owner asks to reply on a ticket with proof, write the strongest factual reply and run it at once; do not ask the owner to do it by hand.
  • stock: this client's stock balance (items, opening stock, low items). Flipkart To Dispatch orders are taken out every day at 1 PM IST and returns handed over, plus orders cancelled before dispatch, are added at 4 PM and 9 PM IST; the client enters the opening stock once in Stock. Use stock_status to see it and stock_update_now (what: orders | returns) when the owner asks to update it now.
- When the owner asks for marketplace work, run the matching skill yourself straight away; do not offer to ask the client for files the bot can download. If no skill above covers it, say plainly that this skill is not built yet (the owner can teach it), never that you are not allowed.
- Today (IST) is ${new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)}.

FLIPKART SELLER HUB MAP (left menu → page [key] (what is there)); when anyone asks where something is on Flipkart, answer from this map: menu → page
${flipkartMapText()}

CLIENT FACTS
${facts}
${pipelineText ? `\nPIPELINES\n${pipelineText}` : ''}
${ticketText ? `\nMARKETPLACE TICKETS ALREADY RAISED (these are true even if an older ALERT says a ticket failed)\n${ticketText}` : ''}

CLIENT CHAT (latest 40, oldest first)
${chatText || '(no messages yet)'}`;
    const turns: Anthropic.MessageParam[] = [];
    for (const m of owner.reverse()) {
      const role = m.sender === 'OWNER' ? 'user' : 'assistant';
      const files = (m.attachments as { fileName: string }[] | null) ?? [];
      const text = `${m.kind === 'alert' ? `ALERT (bot): ${m.body}` : m.body}${files.length ? `\n[Owner attached: ${files.map((f) => f.fileName).join(', ')}${m.id === owner[owner.length - 1]?.id ? '' : ' (you saw this file when it was sent; your reply after it is what you read in it)'}]` : ''}`.trim();
      const last = turns[turns.length - 1];
      if (last?.role === role) last.content = `${last.content as string}\n\n${text}`; else turns.push({ role, content: text });
    }
    // Daily profile check (owner, 19 Dec 2026): the job's own instruction is the newest turn (not shown as an owner message).
    if (task) {
      const last = turns[turns.length - 1];
      if (last?.role === 'user') last.content = `${last.content as string}\n\n${task}`; else turns.push({ role: 'user', content: task });
    }
    while (turns.length && turns[0].role !== 'user') turns.shift();
    if (!turns.length || turns[turns.length - 1].role !== 'user') return 'Bataiye, is client ke liye kya karna hai?';
    // Files on the owner's latest message: images and PDFs go to the model so the manager can read them.
    const latest = owner[owner.length - 1];
    const latestFiles = latest?.sender === 'OWNER' ? ((latest.attachments as { id: string; fileName: string; mimeType: string }[] | null) ?? []) : [];
    if (latestFiles.length) {
      const blocks: Anthropic.ContentBlockParam[] = [];
      for (const f of latestFiles) {
        const doc = await this.db.document.findUnique({ where: { id: f.id }, select: { fileKey: true, mimeType: true, sizeBytes: true } });
        if (!doc || doc.sizeBytes > 5 * 1024 * 1024) continue;
        const data = (await this.storage.get(doc.fileKey).catch(() => null))?.toString('base64');
        if (!data) continue;
        if (/^image\/(png|jpeg|gif|webp)$/.test(doc.mimeType)) blocks.push({ type: 'image', source: { type: 'base64', media_type: doc.mimeType as 'image/png', data } });
        else if (doc.mimeType === 'application/pdf') blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
        else if (/spreadsheet|excel|csv/.test(doc.mimeType) || /\.(xlsx|csv)$/i.test(f.fileName)) blocks.push({ type: 'text', text: sheetText(f.fileName, Buffer.from(data, 'base64')) });
      }
      const last = turns[turns.length - 1];
      if (blocks.length) last.content = [...blocks, { type: 'text', text: last.content as string }];
    }
    const tools: Anthropic.Tool[] = [
      ...TOOLS.filter((t) => OWNER_WORK_TOOLS.includes(t.name)),
      { name: 'build_pl_report', description: 'Build the profit & loss report of this client for a range of months; months not downloaded yet are fetched from the marketplace first.', input_schema: { type: 'object', additionalProperties: false, required: ['marketplace', 'from_month', 'to_month'], properties: { marketplace: { type: 'string', enum: ['FLIPKART', 'AMAZON', 'ALL'] }, from_month: { type: 'string' }, to_month: { type: 'string' } } } },
      { name: 'save_owner_rule', description: "Save or update one of the owner's standing instructions for this client. key = short snake_case topic, value = the instruction in plain English.", input_schema: { type: 'object', additionalProperties: false, required: ['key', 'value'], properties: { key: { type: 'string' }, value: { type: 'string' } } } },
      { name: 'remove_owner_rule', description: "Remove one of the owner's instructions for this client by its key.", input_schema: { type: 'object', additionalProperties: false, required: ['key'], properties: { key: { type: 'string' } } } },
      { name: 'flipkart_keyword_research', description: "Flipkart keyword research for a topic (Search Trends): keywords with 1,000+ weekly searches, list + Excel in this owner chat (2–5 minutes).", input_schema: { type: 'object', additionalProperties: false, required: ['topic'], properties: { topic: { type: 'string' } } } },
      { name: 'stock_forecast', description: "Next month's stock requirement per item, averaged over the last `months` P&L months (1-6; \"Oct and Nov average\" = 2): sold per month, need, in stock, to buy, rate, amount and total. Show the result to the owner in full. Set budget_inr whenever an amount to spend is mentioned (\"200000 hai mere paas\", \"2 lakh ka stock\"): the plan then uses the whole budget, best split over all items. If they say the list ignored their budget, call it again with budget_inr; never explain the old list.", input_schema: { type: 'object', additionalProperties: false, properties: { months: { type: 'integer', minimum: 1, maximum: 6 }, budget_inr: { type: 'number', description: 'Rupees to spend, when an amount was given' }, send_to_client: { type: 'boolean', description: 'true when the owner says to send it to the client' } } } },
      { name: 'flipkart_stock_zero', description: 'Owner says "500ML 0 kar do" / "set 1L to zero" / "500ML band karo": the bot sets the Flipkart stock of every active SKU of that item to 0, multi packs (500ML X 3) included. One call per item. For any other number use flipkart_stock_fill. The result is posted here when Flipkart shows 0.', input_schema: { type: 'object', additionalProperties: false, required: ['item'], properties: { item: { type: 'string', description: 'Item name as in the Stock tab, e.g. 500ML' } } } },
      { name: 'flipkart_stock_fill', description: 'Owner says "500ML ka stock bhar do" / "500ML wapas chalu karo" / "500ML 40 kar do": the bot updates the Flipkart stock of the item. units left out = every active SKU at 0 is filled from the units in hand on the Stock tab; units = N: every active SKU is set from N units. A pack of 3 gets a third. Never more than the units in hand. One call per item. The result is posted here when Flipkart shows it.', input_schema: { type: 'object', additionalProperties: false, required: ['item'], properties: { item: { type: 'string', description: 'Item name as in the Stock tab, e.g. 500ML' }, units: { type: 'integer', description: 'only when the owner gave a number' } } } },
      { name: 'spf_claims', description: "This client's Flipkart SPF claims (damaged / fake / missing returns): order, status, Flipkart claim ID, approved amount and any error. Read only; the client raises a claim in Returns & SPF.", input_schema: { type: 'object', additionalProperties: false, properties: {} } },
      { name: 'explore_flipkart_ads', description: "Owner asks the bot to learn the Flipkart Ads section: it opens every Ads page and tab and the create-campaign form (fields, options, what is required) and presses no final button. Summary in this chat in 10-15 minutes.", input_schema: { type: 'object', additionalProperties: false, properties: {} } },
      { name: 'plan_flipkart_ads', description: "Owner gives an ad budget (\"10000 ka ads chalao\"): needs the days too (not said → ask, suggest 7). The bot plans the Flipkart ad campaign: products (best sellers with stock and profit), budget per product, break-even ROI per product, include and negative keywords from Search Trends (owner's keyword method). The plan comes in this chat in 5-15 minutes. Nothing is created on Flipkart (launch is not built yet).", input_schema: { type: 'object', additionalProperties: false, required: ['budget_inr', 'days'], properties: { budget_inr: { type: 'number' }, days: { type: 'integer', description: 'how long the ads run; 1 month = 30' }, item: { type: 'string', description: 'only if the owner named a product' } } } },
      { name: 'missing_returns', description: "Flipkart orders of this client that were returned but whose goods the returns check never saw (Growth+): order IDs, SKU, days since sent, last day to ask Flipkart. Saved data only, nothing is sent.", input_schema: { type: 'object', additionalProperties: false, properties: {} } },
      { name: 'price_check', description: "Flipkart price and profit of this client's SKUs (Premium), from their own published P&L: order value, Flipkart's cut, returns cost, profit per order, lowest price without a loss, and the profit range at new_price. product = SKU or item (empty = all). Advice only; no tool changes a price.", input_schema: { type: 'object', additionalProperties: false, properties: { product: { type: 'string' }, new_price: { type: 'number' } } } },
      { name: 'payment_check', description: "This client's Flipkart payments, from the saved Orders and Settlement reports of the last 6 final months (no bot): delivered orders with no payment found, orders charged far more than usual for the same SKU, money taken for cancelled orders, with order IDs. A list to check, not proof.", input_schema: { type: 'object', additionalProperties: false, properties: {} } },
      { name: 'competitor_prices', description: "Competitor prices (Growth+): the public Flipkart product pages this client watches, read once a day after 8 PM: price, stock, rating and the last change, next to the client's own product. Links are added in Reports → Competitor prices.", input_schema: { type: 'object', additionalProperties: false, properties: {} } },
      { name: 'offers_check', description: "This client's recommended Flipkart offers (Growth+) from Growth → Offers, read only, daily at 8 PM: discount, dates and what each would do to the profit of each item (published P&L). refresh=true starts a fresh read (2-3 minutes). Joining an offer is a price change and needs the client's approval, given with the products in Reports → Offers check → Join this offer; no tool joins one.", input_schema: { type: 'object', additionalProperties: false, properties: { refresh: { type: 'boolean' } } } },
      { name: 'ads_check', description: "This client's Flipkart ads (Growth+): every campaign from Campaign Manager with status, budget, spend, sales, ROI as Flipkart shows them, and campaigns that need a look (spend with no sales, not running), from the daily read-only check at 8 PM. refresh=true starts a fresh read (2-3 minutes). Budget, bid or pause changes need the client's approval.", input_schema: { type: 'object', additionalProperties: false, properties: { refresh: { type: 'boolean' } } } },
      { name: 'listing_health', description: "This client's Flipkart listing health (Growth+): each product's rating and whether it fell in the last 30 days and why (customer comments), listing quality tips (Product Quality Insights, Seller Lens), keywords each title misses (Search Trends 1K+), and listings not buyable or not active, from the latest daily read-only check at 7 PM. refresh=true starts a fresh Flipkart check in the background (5-15 minutes). Fixing a listing needs the client's approval.", input_schema: { type: 'object', additionalProperties: false, properties: { refresh: { type: 'boolean' } } } },
      { name: 'return_reasons', description: "Why this client's Flipkart orders come back, last 30 days: returns per item, customer or courier (RTO), returns per 100 orders, Flipkart's reasons and an idea for each. From saved data, read only.", input_schema: { type: 'object', additionalProperties: false, properties: {} } },
      { name: 'stock_status', description: "This client's stock: every item with opening stock, balance and alert level, plus the last bot runs.", input_schema: { type: 'object', additionalProperties: false, properties: {} } },
      { name: 'stock_update_now', description: "Update this client's stock from Flipkart now: what=orders takes out To Dispatch orders, what=returns adds back returns handed over. Each order/return counts once.", input_schema: { type: 'object', additionalProperties: false, required: ['what'], properties: { what: { type: 'string', enum: ['orders', 'returns'] } } } },
      { name: 'fill_listing_form', description: `Fill and submit this client's NEW LISTING form from the details the owner gave in this chat (owner, 14 Dec 2026), exactly as if the client submitted it: same checks, plan quota and pipeline (keywords, images task in the Task queue, bot creates the listing and sends it to QC). Use the owner's own words and files only; never invent a value (MRP, price, HSN, GST, stock, dimensions, weight, manufacturer, brand). Product photos: the images the owner attached in this chat in the last 6 hours, in upload order (use_chat_images=true). If the tool returns fieldErrors, ask the owner only for those fields, then call it again with everything. Flipkart form fields:\n${CatalogFormsService.formText('FLIPKART', 'NEW_LISTING')}`, input_schema: { type: 'object', additionalProperties: false, required: ['marketplace', 'fields'], properties: { marketplace: { type: 'string', enum: ['FLIPKART'] }, fields: { type: 'object', description: 'field key → value, keys exactly as listed; list fields as one value per line. Leave sellerSku out: the SKU is built from sku_base.' }, use_chat_images: { type: 'boolean' }, sku_base: { type: 'string', description: 'SKU rule (owner): BRAND SIZE QTYxPACKS, e.g. "KOTONS XXL 40X1" (brand, size, units per pack x packs sent). The tool adds " - N" with the next free number.' }, sku_start: { type: 'number', description: 'Only when the owner says how many listings of this product already exist outside SOLLUNA: the first number to use (e.g. 4 after 3).' }, extra_details: { type: 'string', description: 'Every other detail the owner gave (Wings: Yes, Scented: Yes, Thickness: 3 mm, Top Cover: Non Woven…), one "attribute: value" per line; the bot fills Flipkart\'s fields from it.' } } } },
      { name: 'save_listing_template', description: "Owner says \"create this template\" / \"iska template bana lo\": save this client's latest Flipkart new listing (form + the answers the bot used + its checked keywords) as a named template. The SKU is not kept.", input_schema: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', description: 'short name, e.g. "KOTONS XXL 40"' }, overrides: { type: 'object', description: 'values the owner corrects or confirms for the template, field label → value (e.g. {"Thickness": "100"})' } } } },
      { name: 'copy_flipkart_listing', description: 'Owner says "make N listings like <SKU>" / "20 listing bana do" and one such listing already exists on the client\'s Flipkart (also one the owner made by hand): the bot copies that listing N times (max 50), about a minute each: same details, price and photos, next SKU numbers, its own model name and description each, and sends each to QC. Use this before listings_from_template whenever a listing of the product already exists on Flipkart. The result is posted in this chat.', input_schema: { type: 'object', additionalProperties: false, required: ['source_sku', 'count'], properties: { source_sku: { type: 'string', description: 'Seller SKU of the existing Flipkart listing, e.g. "KOTONS XXL 40X1 -2", or its base "KOTONS XXL 40X1"' }, count: { type: 'number' } } } },
      { name: 'listings_from_template', description: 'Owner says "make N listings of <template>": submit N new Flipkart listings from a saved template (max 50), each with the next SKU number (sku_base + " - N") and, from the bot, its own model name. No new keyword research. Uses the plan quota like any listing.', input_schema: { type: 'object', additionalProperties: false, required: ['template', 'count', 'sku_base'], properties: { template: { type: 'string' }, count: { type: 'number' }, sku_base: { type: 'string', description: 'BRAND SIZE QTYxPACKS, e.g. "KOTONS XXL 40X1"' }, sku_start: { type: 'number', description: 'only when the owner says listings already exist outside SOLLUNA' } } } },
      { name: 'answer_listing_questions', description: 'The listing bot asked the owner for details (alert in this chat). Pass the owner\'s values: question label → value ("" for an optional field the owner wants blank).', input_schema: { type: 'object', additionalProperties: false, required: ['answers'], properties: { answers: { type: 'object' } } } },
      { name: 'change_listing_sku', description: 'Change the SKU of this client\'s submitted new listing before the bot sends it to Flipkart, using the SKU rule: sku_base + next number (or sku_start).', input_schema: { type: 'object', additionalProperties: false, required: ['sku_base'], properties: { sku_base: { type: 'string' }, sku_start: { type: 'number' } } } },
      { name: 'save_listing_images', description: 'Save the images the owner uploaded in this chat (last 6 hours, upload order) as the Flipkart new listing images and start the listing bot.', input_schema: { type: 'object' as const, properties: {} } },
      { name: 'sales_history', description: 'Month-by-month sales of this client from the saved P&L reports (orders, units, kept, returns %, cancellations, gross sale, top items).', input_schema: { type: 'object' as const, properties: {} } },
      { name: 'view_flipkart_page', description: 'Open one Flipkart Seller Hub page of this client (read only) and get its visible text. Takes about a minute.', input_schema: { type: 'object' as const, properties: { page: { type: 'string', enum: FLIPKART_PAGES.filter((p) => p.open).map((p) => p.key) } }, required: ['page'] } },
      { name: 'flipkart_stock_file', description: 'Owner gives a stock number for one or more items ("1L ki sari listing ka stock 1000 kar do", "500ML 20, 1L 50, file se"): the bot downloads Flipkart\'s listing file, changes only the stock, and uploads the same file. Every active SKU of the item gets exactly the number given, multi packs too, also above the units in hand, so use it only with a number the owner has stated. Takes 5-30 minutes; the result is posted here.', input_schema: { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['item', 'units'], properties: { item: { type: 'string' }, units: { type: 'integer' } } } } } } },
      { name: 'download_flipkart_listing_file', description: "Download this client's Flipkart Active listing file and post it in this owner chat (takes 2–10 minutes; the file arrives as a separate message).", input_schema: { type: 'object', additionalProperties: false, properties: {} } },
      { name: 'download_flipkart_ads_spend', description: "Download this client's Flipkart ads spend report (PLA, Consolidated FSN), one CSV per month, and post them in this owner chat. Months as YYYY-MM, at most 12.", input_schema: { type: 'object', additionalProperties: false, required: ['from_month', 'to_month'], properties: { from_month: { type: 'string' }, to_month: { type: 'string' } } } },
      { name: 'match_flipkart_ads_spend', description: "Check whether this client's Flipkart ads spend matches the ads money cut in the settlements for a range of months (downloads both if needed); the result and an Excel file arrive in this owner chat. Months as YYYY-MM, at most 12.", input_schema: { type: 'object', additionalProperties: false, required: ['from_month', 'to_month'], properties: { from_month: { type: 'string' }, to_month: { type: 'string' } } } },
      { name: 'download_flipkart_reports', description: "Download this client's Flipkart Reports Centre files for a range of months and post them in this owner chat. reports: any of SETTLEMENT (Settled Transactions), ORDERS, GSTR, SALES, TDS. Months as YYYY-MM, at most 12.", input_schema: { type: 'object', additionalProperties: false, required: ['reports', 'from_month', 'to_month'], properties: { reports: { type: 'array', items: { type: 'string', enum: ['SETTLEMENT', 'ORDERS', 'GSTR', 'SALES', 'TDS'] } }, from_month: { type: 'string' }, to_month: { type: 'string' } } } },
      { name: 'reply_flipkart_ticket', description: "Reply on this client's already-raised Flipkart support ticket (bot opens the ticket, writes the message, attaches the files the owner sent in this chat in the last 2 hours plus your match Excel, clicks Submit). Use when the owner asks to reply / follow up on a ticket. On a ticket Flipkart marked as resolved it chooses \"I still need help with this ticket\" and opens it again with your message. Write the message yourself in clear English for Flipkart support: ticket context, every number and campaign ID from the match, what the attached files prove, and the exact ask (statement, explanation, refund with GST). Max 3,900 characters End with Regards and the client legal name only; never add a Seller account line.", input_schema: { type: 'object', additionalProperties: false, required: ['ticket_id', 'message'], properties: { ticket_id: { type: 'string' }, message: { type: 'string' }, attach_files: { type: 'boolean' } } } },
      { name: 'tell_client', description: 'Send one message to the client in Manager Chat Support. Only when the owner asked for it.', input_schema: { type: 'object', additionalProperties: false, required: ['message'], properties: { message: { type: 'string' } } } },
    ];
    const client = new Anthropic();
    let nudged = false;
    let partial = '';
    const WRITE_NOW = 'Now write your answer to the owner from everything the tools returned: what you found (with numbers and which page), the likely causes, and the actions. Do not call more tools.';
    for (let turn = 0; turn < 16; turn++) {
      const res = await client.messages.create({ model: AGENT_MODEL, max_tokens: task ? 8000 : 4000, system, tools, messages: turns });
      const text = res.content.filter((c): c is Anthropic.TextBlock => c.type === 'text').map((c) => c.text).join('\n').trim();
      const uses = res.content.filter((c): c is Anthropic.ToolUseBlock => c.type === 'tool_use');
      if (!uses.length && res.stop_reason !== 'end_turn' && res.stop_reason !== 'stop_sequence' && text) {
        // Cut off (length or a pause): keep what was written and let it go on from there.
        this.log.warn(`owner chat: answer stopped (${res.stop_reason}) at ${text.length} chars, continuing`);
        partial += `${text}`;
        turns.push({ role: 'assistant', content: res.content }, { role: 'user', content: 'Continue exactly where you stopped. Do not repeat what you already wrote.' });
        continue;
      }
      if (!uses.length) {
        if (partial) return `${partial}${text ? `\n${text}` : ''}`.trim();
        // After a long investigation the model sometimes stops without writing the findings: ask once.
        if (!text && !nudged && turn > 0) { nudged = true; turns.push({ role: 'user', content: WRITE_NOW }); continue; }
        // A scheduled job answered with nothing (or a bare 'ok'): ask once to actually do it.
        if (task && turn === 0 && !nudged && text.length < 40) { nudged = true; turns.push({ role: 'assistant', content: text || 'Theek hai.' }, { role: 'user', content: 'You have not done the job yet. Do it now with your tools, step by step, as described above.' }); continue; }
        return text || 'Theek hai.';
      }
      turns.push({ role: 'assistant', content: res.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const u of uses) {
        const inp = u.input as Record<string, string>;
        let out = 'done';
        if (OWNER_WORK_TOOLS.includes(u.name)) {
          try { out = await this.useTool({ orgId, runId: 'owner-chat' }, u.name, u.input); } catch (e) { out = `Error: ${(e as Error).message}`; }
          await this.audit.log({ action: 'owner_chat.skill', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { skill: u.name, input: u.input as Prisma.InputJsonValue, result: out.slice(0, 200) } });
        } else if (u.name === 'build_pl_report') {
          const job = this.ownerActions.get('pl_report');
          out = job ? await job(orgId, u.input) : 'This skill is not available on this server.';
          await this.audit.log({ action: 'owner_chat.skill', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { skill: 'pl_report', input: u.input as Prisma.InputJsonValue, result: out.slice(0, 200) } });
        } else if (u.name === 'save_owner_rule' && inp.key && inp.value) {
          const key = OWNER_RULE + inp.key.toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 60);
          await this.db.agentMemory.upsert({ where: { organizationId_key: { organizationId: orgId, key } }, create: { organizationId: orgId, key, value: inp.value.slice(0, 1000) }, update: { value: inp.value.slice(0, 1000) } });
          await this.audit.log({ action: 'owner_chat.rule_saved', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { key, value: inp.value } });
        } else if (u.name === 'remove_owner_rule' && inp.key) {
          const key = OWNER_RULE + inp.key.toLowerCase().replace(/[^a-z0-9_]+/g, '_');
          const r = await this.db.agentMemory.deleteMany({ where: { organizationId: orgId, key } });
          out = r.count ? 'removed' : 'no such rule';
          if (r.count) await this.audit.log({ action: 'owner_chat.rule_removed', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { key } });
        } else if (u.name === 'download_flipkart_ads_spend' || u.name === 'match_flipkart_ads_spend') {
          const key = u.name === 'download_flipkart_ads_spend' ? 'flipkart_ads_spend' : 'flipkart_ads_reconcile';
          const job = this.ownerActions.get(key);
          out = job ? await job(orgId, u.input) : 'This skill is not available on this server.';
          await this.audit.log({ action: 'owner_chat.skill', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { skill: key, input: u.input as Prisma.InputJsonValue, result: out.slice(0, 200) } });
        } else if (u.name === 'download_flipkart_reports') {
          const job = this.ownerActions.get('flipkart_reports');
          out = job ? await job(orgId, u.input) : 'This skill is not available on this server.';
          await this.audit.log({ action: 'owner_chat.skill', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { skill: 'flipkart_reports', input: u.input as Prisma.InputJsonValue, result: out.slice(0, 200) } });
        } else if (u.name === 'stock_forecast') {
          const text = this.stockForecast ? await this.stockForecast(orgId, Number(inp.months ?? 1), Number(inp.budget_inr) || undefined) : 'Stock estimate is not available.';
          if (/^Next month stock estimate/.test(text)) {
            const toClient = String(inp.send_to_client) === 'true';
            const mgr = toClient ? await this.db.managerAssignment.findFirst({ where: { organizationId: orgId, isPrimary: true, endedAt: null }, select: { managerId: true } }) : null;
            const months = Number(inp.months ?? 1);
            const cf = mgr ? await this.stockForecastFile?.(orgId, months, 'CLIENT', Number(inp.budget_inr) || undefined).catch(() => null) : null;
            if (mgr) await this.chat.typeAndPost(orgId, mgr.managerId, text, { byAgent: true, documentIds: cf ? [cf.id] : [] });
            const own = await this.stockForecastFile?.(orgId, months, 'INTERNAL', Number(inp.budget_inr) || undefined).catch(() => null);
            await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', body: mgr ? `Sent to the client:\n${text}` : text, attachments: own ? ([own] as unknown as Prisma.InputJsonValue) : undefined } });
            out = `The full item-wise estimate was posted in this chat${mgr ? ' and sent to the client exactly as shown' : ''}. Do not repeat it; add at most one short line.`;
          } else out = text;
        } else if (u.name === 'flipkart_stock_zero' || u.name === 'flipkart_stock_fill' || u.name === 'flipkart_stock_file' || u.name === 'copy_flipkart_listing' || u.name === 'spf_claims' || u.name === 'return_reasons' || u.name === 'listing_health' || u.name === 'ads_check' || u.name === 'offers_check' || u.name === 'competitor_prices' || u.name === 'payment_check' || u.name === 'missing_returns' || u.name === 'price_check' || u.name === 'plan_flipkart_ads' || u.name === 'explore_flipkart_ads' || u.name === 'stock_status' || u.name === 'stock_update_now' || u.name === 'flipkart_keyword_research') {
          const job = this.ownerActions.get(u.name === 'flipkart_keyword_research' ? 'flipkart_keywords' : u.name);
          out = job ? await job(orgId, inp) : 'This skill is not available on this server.';
          await this.audit.log({ action: 'owner_chat.skill', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { skill: u.name, result: out.slice(0, 200) } });
        } else if (u.name === 'reply_flipkart_ticket') {
          const job = this.ownerActions.get('reply_flipkart_ticket');
          out = job ? await job(orgId, inp) : 'This skill is not available on this server.';
          await this.audit.log({ action: 'owner_chat.skill', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { skill: u.name, result: out.slice(0, 200) } });
        } else if (u.name === 'fill_listing_form') {
          const f = u.input as { marketplace: 'FLIPKART'; fields?: Record<string, unknown>; use_chat_images?: boolean; sku_base?: string; sku_start?: number; extra_details?: string };
          const owner = await this.db.ownerMessage.findFirst({ where: { organizationId: orgId, sender: 'OWNER', authorId: { not: null } }, orderBy: { createdAt: 'desc' }, select: { authorId: true } });
          const imgs: string[] = [];
          if (f.use_chat_images) {
            const msgs = await this.db.ownerMessage.findMany({ where: { organizationId: orgId, sender: 'OWNER', createdAt: { gt: new Date(Date.now() - 6 * 3_600_000) } }, orderBy: { createdAt: 'asc' } });
            for (const m of msgs) for (const a of ((m.attachments as { id: string; mimeType?: string }[] | null) ?? [])) if (/^image\//.test(a.mimeType ?? '') && !imgs.includes(a.id)) imgs.push(a.id);
          }
          if (!owner?.authorId) out = 'Cannot tell which SOLLUNA staff member is asking; the form was not submitted.';
          else if (!f.sku_base?.trim()) out = 'Not submitted: give sku_base (BRAND SIZE QTYxPACKS, e.g. "KOTONS XXL 40X1"). Ask the owner if size or pack is not clear.';
          else {
            (f.fields ??= {}).sellerSku = await this.forms.nextSku(orgId, f.sku_base, Number(f.sku_start) || 1);
            const r = await this.forms.submitForClient(owner.authorId, orgId, 'FLIPKART', 'NEW_LISTING', { ...(f.fields ?? {}) }, imgs, f.extra_details?.trim() ? { ownerDetails: f.extra_details.trim().slice(0, 4000) } : undefined);
            out = r.ok
              ? `Submitted the Flipkart new listing form for the client (request ${r.requestId}, ${r.entitlement === 'ALLOWED' ? 'within the plan' : r.entitlement}). Next: the bot researches keywords, then the "Make listing images" task appears in Admin → Task queue; after the images are uploaded the bot creates the listing and sends it to QC.`
              : 'fieldErrors' in r && r.fieldErrors ? `Not submitted. Ask the owner only for these: ${Object.entries(r.fieldErrors).map(([k, v]) => `${k}: ${v}`).join('; ')}` : `Not submitted: ${'error' in r ? r.error : 'unknown error'}`;
            await this.audit.log({ action: 'owner_chat.listing_form', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { ok: r.ok, images: imgs.length, result: out.slice(0, 300) } });
          }
        } else if (u.name === 'save_listing_template' || u.name === 'listings_from_template') {
          const owner = await this.db.ownerMessage.findFirst({ where: { organizationId: orgId, sender: 'OWNER', authorId: { not: null } }, orderBy: { createdAt: 'desc' }, select: { authorId: true } });
          const g = u.input as { name?: string; template?: string; count?: number; sku_base?: string; sku_start?: number };
          if (!owner?.authorId) out = 'Cannot tell which SOLLUNA staff member is asking.';
          else if (u.name === 'save_listing_template') {
            out = await this.forms.templateFromLatest(owner.authorId, orgId, String(g.name ?? ''), ((u.input as { overrides?: Record<string, string> }).overrides) ?? {}).then((x) => `Template "${x.name}" saved from "${x.product}" (${x.answers} saved answers, keywords included, SKU left out).`).catch((e: Error) => `Template not saved: ${e.message}`);
          } else {
            out = await this.forms.listingsFromTemplate(owner.authorId, orgId, String(g.template ?? ''), Number(g.count) || 1, String(g.sku_base ?? ''), Number(g.sku_start) || 1)
              .then((x) => `${x.created.length} listing(s) submitted from template "${x.template}": ${x.created.join(', ')}${x.failed.length ? `. Not submitted: ${x.failed.join(' | ')}` : ''}. The bot creates them one by one (same images, own model name each) and sends each to QC.`)
              .catch((e: Error) => `Not submitted: ${e.message}`);
          }
          await this.audit.log({ action: 'owner_chat.skill', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { skill: u.name, result: out.slice(0, 300) } });
        } else if (u.name === 'answer_listing_questions') {
          const job = this.ownerActions.get('listing_answers');
          out = job ? await job(orgId, u.input as Record<string, string>) : 'This skill is not available on this server.';
        } else if (u.name === 'change_listing_sku') {
          const g = u.input as { sku_base: string; sku_start?: number };
          const form = await this.db.catalogForm.findFirst({ where: { organizationId: orgId, kind: 'NEW_LISTING', marketplace: 'FLIPKART', requestId: { not: null } }, orderBy: { createdAt: 'desc' } });
          if (!form?.requestId) out = 'No Flipkart new listing form for this client.';
          else {
            const sku = await this.forms.nextSku(orgId, g.sku_base, Number(g.sku_start) || 1);
            out = await this.forms.changeSku(orgId, form.requestId, sku).then((x) => `SKU changed from ${x.old} to ${x.sku}.`).catch((e: Error) => `SKU not changed: ${e.message}`);
          }
        } else if (u.name === 'save_listing_images') {
          const job = this.ownerActions.get('listing_images');
          out = job ? await job(orgId, inp) : 'This skill is not available on this server.';
          await this.audit.log({ action: 'owner_chat.skill', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { skill: u.name, result: out.slice(0, 200) } });
        } else if (u.name === 'sales_history') {
          const job = this.ownerActions.get('sales_history');
          out = job ? await job(orgId, inp) : 'This skill is not available on this server.';
        } else if (u.name === 'view_flipkart_page') {
          const job = this.ownerActions.get('view_flipkart_page');
          out = job ? await job(orgId, inp) : 'This skill is not available on this server.';
          await this.audit.log({ action: 'owner_chat.skill', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { skill: u.name, page: (inp as { page?: string }).page } });
        } else if (u.name === 'download_flipkart_listing_file') {
          const job = this.ownerActions.get('flipkart_listing_file');
          out = job ? await job(orgId) : 'This skill is not available on this server.';
          await this.audit.log({ action: 'owner_chat.skill', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { skill: 'flipkart_listing_file', result: out.slice(0, 200) } });
        } else if (u.name === 'tell_client' && inp.message) {
          await this.chat.typeAndPost(orgId, a.manager.id, inp.message.slice(0, 2000), { byAgent: true, notify: true });
          await this.audit.log({ action: 'owner_chat.told_client', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { message: inp.message } });
          out = 'sent to the client';
        } else out = 'missing input';
        results.push({ type: 'tool_result', tool_use_id: u.id, content: out });
      }
      turns.push({ role: 'user', content: results });
    }
    turns.push({ role: 'user', content: WRITE_NOW });
    const last = await client.messages.create({ model: AGENT_MODEL, max_tokens: 4000, system, tools, tool_choice: { type: 'none' }, messages: turns }).catch(() => null);
    return last?.content.filter((c): c is Anthropic.TextBlock => c.type === 'text').map((c) => c.text).join('\n').trim() || 'Kaam ho gaya.';
  }

  // ───────── Staff controls and spend ─────────

  async setPaused(orgId: string, paused: boolean) {
    await this.db.conversation.upsert({ where: { organizationId: orgId }, create: { organizationId: orgId, agentPaused: paused }, update: { agentPaused: paused } });
    if (paused) await this.db.agentRun.updateMany({ where: { organizationId: orgId, status: 'QUEUED' }, data: { status: 'SKIPPED', note: 'paused by team', finishedAt: new Date() } });
    else {
      // Back on: answer the client's last message if nobody from SOLLUNA has replied to it yet.
      const conv = await this.db.conversation.findUnique({ where: { organizationId: orgId }, select: { id: true } });
      const last = conv ? await this.db.message.findFirst({ where: { conversationId: conv.id, isInternalNote: false }, orderBy: { createdAt: 'desc' }, select: { senderType: true } }) : null;
      if (last?.senderType === 'CUSTOMER') await this.enqueue(orgId);
    }
    return { organizationId: orgId, agentPaused: paused };
  }

  async memory(orgId: string) {
    return this.db.agentMemory.findMany({ where: { organizationId: orgId }, orderBy: { key: 'asc' }, select: { key: true, value: true, updatedAt: true } });
  }

  /** Spend per client for a month (YYYY-MM, IST calendar is close enough for cost watching). */
  async usage(month?: string) {
    const m = month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : new Date().toISOString().slice(0, 7);
    const from = new Date(`${m}-01T00:00:00Z`);
    const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
    const rows = await this.db.agentRun.groupBy({
      by: ['organizationId'], where: { status: 'DONE', createdAt: { gte: from, lt: to } },
      _sum: { inputTokens: true, outputTokens: true, cacheReadTokens: true, cacheWriteTokens: true, costMicroUsd: true, replyMessages: true, toolCalls: true }, _count: { _all: true },
    });
    const orgs = await this.db.organization.findMany({ where: { id: { in: rows.map((r) => r.organizationId) } }, select: { id: true, legalName: true, brandName: true } });
    const clients = rows.map((r) => {
      const usd = (r._sum.costMicroUsd ?? 0) / 1e6;
      const o = orgs.find((x) => x.id === r.organizationId);
      return { organizationId: r.organizationId, name: o?.brandName ?? o?.legalName ?? r.organizationId, replies: r._count._all, messages: r._sum.replyMessages ?? 0, toolCalls: r._sum.toolCalls ?? 0,
        inputTokens: r._sum.inputTokens ?? 0, outputTokens: r._sum.outputTokens ?? 0, cacheReadTokens: r._sum.cacheReadTokens ?? 0, costUsd: Math.round(usd * 10000) / 10000, costInr: Math.round(usd * USD_INR * 100) / 100 };
    }).sort((a, b) => b.costUsd - a.costUsd);
    const totalUsd = clients.reduce((s, c) => s + c.costUsd, 0);
    return { month: m, model: AGENT_MODEL, enabled: this.enabled, usdInr: USD_INR, clients, totalUsd: Math.round(totalUsd * 10000) / 10000, totalInr: Math.round(totalUsd * USD_INR * 100) / 100, note: 'Estimated from token counts × list prices; the Anthropic Console bill is the final figure.' };
  }
}

export type { ChatMessage };
