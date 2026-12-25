import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Frame, Page } from 'playwright-core';
import Anthropic from '@anthropic-ai/sdk';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import type { AuthUser } from '../auth/auth.types';
import { StorageService } from '../documents/storage.service';
import { DispatcherService } from '../connectors/dispatcher.service';
import { PipelineService } from '../chat/pipeline.service';
import { AGENT_MODEL, PRICE } from '../chat/manager-agent.service';
import { PortalBotService } from './portal-bot.service';

/**
 * Amazon seller-support case by the portal bot (owner, 9 Dec 2026). Same chat flow as Flipkart: the manager understands
 * the issue and drafts the case (MARKETPLACE_SUPPORT, AMAZON_SUPPORT: ticket_subject for our card, ticket_description =
 * "What do you need help with?", ticket_steps = "What steps have you taken already?", references). At the team "raise"
 * step the bot opens Help → Get help and resources (the page renders in an iframe) → "My issue is not listed" → fills the
 * three fields → attaches the client's chat files (max 5, 10 MB) → Continue. Amazon's next screens change (its AI rewrites
 * the text, asks for an order ID, offers contact options), so from there Haiku reads the screen and fills it step by step
 * until Amazon shows the case ID. Bank / payment pages stay blocked by the bot's URL guard. `PORTAL_BOT_TICKET_REVIEW=on`
 * (or a dry run) stops before the step that sends the case.
 */
const HELP = 'https://sellercentral.amazon.in/help/center?redirectSource=Hill';
const MAX_FILE = 10 * 1024 * 1024;
const MAX_FILES = 5;
const MAX_TURNS = 14;
const FILE_LOOKBACK_MS = 30 * 60_000;

interface CaseInput { subject: string; description: string; steps: string; references: string; documentIds: string[]; pipelineRunId?: string }
interface Control { i: number; tag: string; text: string; value: string }
interface Act { action: 'click' | 'fill' | 'done' | 'stop'; index?: number; value?: string; sends_case?: boolean; reason?: string; needs_from_client?: string }

@Injectable()
export class AmazonTicketService implements OnModuleInit {
  private readonly log = new Logger('AmazonTicketBot');
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly storage: StorageService,
    private readonly dispatch: DispatcherService, private readonly pipelines: PipelineService, private readonly bot: PortalBotService,
  ) {}

  onModuleInit() {
    this.pipelines.teamStepListeners.push(async (run, stepKey) => {
      if (run.pipeline !== 'MARKETPLACE_SUPPORT' || run.branch !== 'AMAZON_SUPPORT' || stepKey !== 'raise') return;
      if (!this.bot.configured || process.env.PORTAL_BOT_TICKET === 'off') return;
      await this.fromPipeline(run.id).catch((e) => this.log.warn(`amazon case ${run.id}: ${(e as Error).message}`));
    });
  }

  async fromPipeline(pipelineRunId: string) {
    const pr = await this.db.pipelineRun.findUniqueOrThrow({ where: { id: pipelineRunId } });
    const d = pr.data as Record<string, string>;
    const clientUsers = (await this.db.user.findMany({ where: { organizationId: pr.organizationId }, select: { id: true } })).map((u) => u.id);
    const docs = await this.db.document.findMany({ where: { organizationId: pr.organizationId, deletedAt: null, createdAt: { gte: new Date(pr.createdAt.getTime() - FILE_LOOKBACK_MS) }, uploadedById: { in: clientUsers } }, orderBy: { createdAt: 'asc' }, select: { id: true } });
    return this.prepare(pr.organizationId, { subject: d.ticket_subject ?? d.issue_summary ?? '', description: d.ticket_description ?? '', steps: d.ticket_steps ?? '', references: d.references ?? '', documentIds: docs.map((x) => x.id), pipelineRunId }, process.env.PORTAL_BOT_TICKET_REVIEW === 'on');
  }

  /** Admin test: always a dry run (stops before the step that sends the case). */
  async test(u: AuthUser, b: { organizationId?: string; subject?: string; description?: string; steps?: string; references?: string; documentIds?: string[] }) {
    if (!b?.organizationId || !b.description?.trim()) throw new BadRequestException('organizationId and description are required');
    const run = await this.prepare(b.organizationId, { subject: b.subject ?? b.description.slice(0, 80), description: b.description, steps: b.steps ?? '', references: b.references ?? '', documentIds: Array.isArray(b.documentIds) ? b.documentIds : [] }, true);
    await this.audit.log({ actor: u, action: 'portal_bot.amazon_case_test', entity: 'PortalRun', entityId: run.id, organizationId: b.organizationId });
    return run;
  }

  async prepare(organizationId: string, c: CaseInput, dryRun: boolean) {
    const run = await this.db.portalRun.create({ data: { organizationId, kind: 'AMAZON_TICKET', status: 'RUNNING', input: { mp: 'AMAZON', sku: '', title: `Case: ${c.subject.slice(0, 80)}`, values: { ...c } } as unknown as Prisma.InputJsonValue } });
    void this.run(run.id, !dryRun).catch((e) => this.log.warn(`amazon case run ${run.id}: ${(e as Error).message}`));
    return { id: run.id, status: 'RUNNING' };
  }

  /** Owner approved a dry run: run again and send the case. */
  async approve(u: AuthUser, id: string) {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } });
    if (run.kind !== 'AMAZON_TICKET' || run.status !== 'READY') throw new BadRequestException('Only a READY Amazon case run can be approved');
    await this.db.portalRun.update({ where: { id }, data: { status: 'RUNNING', approvedById: u.id } });
    await this.audit.log({ actor: u, action: 'portal_bot.amazon_case_approved', entity: 'PortalRun', entityId: id, organizationId: run.organizationId });
    void this.run(id, true).catch((e) => this.log.warn(`amazon case submit ${id}: ${(e as Error).message}`));
    return { id, status: 'RUNNING' };
  }

  private async run(id: string, send: boolean) {
    const run = await this.db.portalRun.findUniqueOrThrow({ where: { id } });
    const c = (run.input as unknown as { values: CaseInput }).values;
    const shots: { step: string; png: string }[] = [];
    const steps: { field: string; value: string }[] = [];
    let close: (() => Promise<void>) | undefined;
    try {
      if (!c.description.trim()) throw new Error('The case text is empty (the manager drafts it in chat)');
      const docs = await this.db.document.findMany({ where: { id: { in: c.documentIds }, organizationId: run.organizationId, deletedAt: null } });
      const files: { name: string; mimeType: string; buffer: Buffer }[] = [];
      for (const d of docs.slice(0, MAX_FILES)) { const b = await this.storage.get(d.fileKey); if (b.length <= MAX_FILE) files.push({ name: d.fileName, mimeType: d.mimeType, buffer: b }); }
      const opened = await this.bot.openPage('ops-amazon', run.organizationId, 'TICKETS');
      close = opened.close;
      const page = () => opened.holder.page;
      const snap = async (step: string) => { const png = await page().screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
      await this.bot.amazonLogin(page());
      await page().goto(HELP, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      const frame = await this.helpFrame(page());
      // Fixed first screen (owner's path): "My issue is not listed" → the three fields → files → Continue.
      await frame.locator('kat-button:has-text("My issue is not listed")').first().click({ timeout: 20_000 });
      await frame.locator('kat-textarea textarea').first().waitFor({ timeout: 20_000 });
      await frame.locator('kat-textarea textarea').first().fill(c.description.slice(0, 9500));
      if (c.steps.trim()) await frame.locator('kat-input input').nth(0).fill(c.steps.slice(0, 900));
      if (c.references.trim()) await frame.locator('kat-input input').nth(1).fill(c.references.slice(0, 900));
      if (files.length) { await frame.locator('input[type="file"]').first().setInputFiles(files, { timeout: 15_000 }); await page().waitForTimeout(2500 + 1500 * files.length); }
      steps.push({ field: 'What do you need help with?', value: c.description }, { field: 'Steps taken', value: c.steps || '—' }, { field: 'References', value: c.references || '—' }, { field: 'Files', value: files.map((f) => f.name).join(', ') || 'none' });
      await snap('Form filled');
      await frame.locator('kat-button:has-text("Continue")').last().click({ timeout: 15_000 });
      await page().waitForTimeout(6000);
      await snap('After Continue');
      // From here Amazon's screens vary: Haiku drives.
      let caseId: string | undefined;
      for (let turn = 0; turn < MAX_TURNS; turn++) {
        const f = await this.helpFrame(page());
        const text = (await f.locator('body').innerText().catch(() => '')).replace(/\n{3,}/g, '\n\n');
        caseId = /case\s*(?:id|number)?\s*[:#]?\s*(\d{8,})/i.exec(text)?.[1];
        if (caseId) break;
        const controls = await this.controls(f);
        const act = await this.decide(run.organizationId, c, text, controls, steps);
        steps.push({ field: `Step ${turn + 1}: ${act.action}${act.index !== undefined ? ` #${act.index}` : ''}`, value: `${act.value ?? ''} ${act.reason ? `(${act.reason})` : ''}`.trim() });
        if (act.action === 'done') break;
        if (act.action === 'stop' && act.needs_from_client && c.pipelineRunId) {
          // Amazon asks for something the case lacks (e.g. an order ID): the manager asks the client, then the bot runs again.
          await snap('Needs information from the client');
          await this.db.portalRun.update({ where: { id }, data: { status: 'FAILED', error: `Waiting for the client: ${act.needs_from_client}`, filled: steps, shots: shots as unknown as Prisma.InputJsonValue } });
          await this.askClient(run.organizationId, c.pipelineRunId, act.needs_from_client);
          return;
        }
        if (act.action === 'stop') throw new Error(`Stopped: ${act.reason ?? 'Haiku could not continue'}${act.needs_from_client ? ` (needs: ${act.needs_from_client})` : ''}`);
        if (act.sends_case && !send) {
          await snap('Ready to send (not sent)');
          await this.db.portalRun.update({ where: { id }, data: { status: 'READY', filled: steps, shots: shots as unknown as Prisma.InputJsonValue } });
          return;
        }
        const el = f.locator(`[data-sb="${act.index}"]`).first();
        if (act.action === 'fill') {
          const inner = f.locator(`[data-sb="${act.index}"] textarea, [data-sb="${act.index}"] input, textarea[data-sb="${act.index}"], input[data-sb="${act.index}"]`).first();
          await inner.fill((act.value ?? '').slice(0, 9500), { timeout: 10_000 });
        } else await el.click({ timeout: 15_000 }).catch(() => el.evaluate((e) => (e as HTMLElement).click()));
        await page().waitForTimeout(act.sends_case ? 8000 : 3500);
        await snap(`Step ${turn + 1}`);
      }
      if (!caseId) throw new Error('No Amazon case ID on the page after the steps; check the screenshots and Help → Case log');
      await snap('Case created');
      await this.raised(run, c, caseId, files.map((x) => x.name), steps, shots);
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 400);
      await this.db.portalRun.update({ where: { id }, data: { status: 'FAILED', error: msg, filled: steps, shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
      await this.dispatch.notifyStaff({ roles: ['OPERATIONS_MANAGER'], organizationId: run.organizationId, type: 'pipeline.team_step', title: 'Amazon case: the bot could not raise it', body: `${msg}. Please raise it by hand (client's chat → Pipelines); screenshots in Admin → Portal bot.` }).catch(() => undefined);
    } finally { await close?.(); }
  }

  private async raised(run: { id: string; organizationId: string; input: unknown }, c: CaseInput, caseId: string, files: string[], steps: { field: string; value: string }[], shots: { step: string; png: string }[]) {
    const track = { ticketId: caseId, status: 'Open', lastAgentAt: '', closed: false, slot: '', notified: true, thread: [{ from: 'SOLLUNA', at: new Date().toISOString(), text: `${c.subject}\n\n${c.description}${c.steps ? `\n\nSteps taken: ${c.steps}` : ''}${c.references ? `\nReferences: ${c.references}` : ''}`, files }] };
    await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'SUBMITTED', error: null, listingRef: `Amazon case ${caseId}`, filled: steps, shots: shots as unknown as Prisma.InputJsonValue, input: { ...(run.input as object), track } as Prisma.InputJsonValue } });
    await this.audit.log({ action: 'portal_bot.amazon_case_raised', entity: 'PortalRun', entityId: run.id, organizationId: run.organizationId, after: { caseId, files: files.length } });
    await this.dispatch.emit({ type: 'ticket.created', organizationId: run.organizationId, title: `Amazon case raised · ${caseId}`, body: `${c.subject}. Amazon usually replies within 24–48 hours. Every update appears here.` }).catch(() => undefined);
    if (c.pipelineRunId) {
      await this.pipelines.teamAdvance(null, run.organizationId, c.pipelineRunId, { fields: { ticket_id: caseId } }).catch(() => undefined);
      await this.db.pipelineRun.updateMany({ where: { id: c.pipelineRunId, status: 'ACTIVE' }, data: { status: 'DONE' } });
      for (const l of this.pipelines.clientTurnListeners) await l(run.organizationId, `The Amazon support case "${c.subject}" was raised. Case ID: ${caseId}. Tell the client in one or two lines: this is their case ID, and every update will appear in Notifications → Tickets (not in this chat). Do not promise a result or a date.`).catch(() => undefined);
    }
  }

  /** Back to the chat step: the manager asks for the missing item, saves it, and pipeline_next raises the case again. */
  private async askClient(orgId: string, pipelineRunId: string, need: string) {
    const pr = await this.db.pipelineRun.findUnique({ where: { id: pipelineRunId } });
    if (!pr) return;
    await this.db.pipelineRun.update({ where: { id: pr.id }, data: { stepIndex: 0, status: 'ACTIVE', data: { ...(pr.data as object), amazon_needs: need } } });
    for (const l of this.pipelines.clientTurnListeners) await l(orgId, `Amazon needs one more detail before the support case can be raised: ${need}. Ask the client for exactly this (one short question). When they answer, add it to references and to ticket_description, save, and call pipeline_next; SOLLUNA then raises the case. Never invent it.`).catch(() => undefined);
  }

  /** The help page renders inside a same-origin iframe; wait for the one that has the support form. */
  private async helpFrame(page: Page): Promise<Frame> {
    for (let i = 0; i < 30; i++) {
      for (const f of page.frames()) if (f !== page.mainFrame() && /\/help\/center/.test(f.url()) && (await f.locator('kat-button').count().catch(() => 0))) return f;
      await page.waitForTimeout(1000);
    }
    throw new Error('Amazon help form did not load');
  }

  /** Interactive controls of the frame (custom kat-* elements as one control), tagged data-sb=<n> for the next action. */
  private async controls(f: Frame): Promise<Control[]> {
    return f.evaluate(() => {
      const out: { i: number; tag: string; text: string; value: string }[] = [];
      const SEL = 'kat-button,kat-input,kat-textarea,kat-radiobutton,kat-checkbox,kat-dropdown,kat-link,kat-option,button,a[href],input:not([type=hidden]),textarea,select,[role=button],[role=radio],[role=option]';
      const walk = (root: Document | ShadowRoot) => {
        root.querySelectorAll('*').forEach((el) => {
          if (el.matches(SEL)) {
            const r = (el as HTMLElement).getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && !el.closest('[aria-hidden=true]')) {
              const i = out.length; el.setAttribute('data-sb', String(i));
              const text = ((el.getAttribute('label') ?? '') + ' ' + ((el as HTMLElement).innerText ?? el.textContent ?? '') + ' ' + (el.getAttribute('placeholder') ?? '') + ' ' + (el.getAttribute('aria-label') ?? '')).replace(/\s+/g, ' ').trim().slice(0, 120);
              const v = (el as HTMLInputElement).value ?? el.getAttribute('value') ?? '';
              out.push({ i, tag: el.tagName.toLowerCase(), text, value: String(v).slice(0, 80) });
            }
          }
          if (el.shadowRoot && !el.tagName.toLowerCase().startsWith('kat-')) walk(el.shadowRoot);
        });
      };
      walk(document);
      return out.slice(0, 120);
    });
  }

  /** Haiku: the next single action on Amazon's support screen. */
  private async decide(orgId: string, c: CaseInput, screen: string, controls: Control[], done: { field: string; value: string }[]): Promise<Act> {
    const system = [
      'You operate Amazon Seller Central (India) support pages for SOLLUNA, an agency acting for the seller, to open ONE support case with the facts below.',
      'Each turn you get the visible text of the support screen and its numbered controls. Reply ONLY with JSON: {"action":"click|fill|done|stop","index":<control number>,"value":"text for fill","sends_case":true|false,"reason":"short","needs_from_client":"only with stop: the exact detail Amazon asks for that the case lacks, e.g. \"Order ID of an order whose pickup was missed\""}.',
      'Rules: one action per turn. Use only facts from the case; never invent an order ID, ASIN, date or document. If Amazon rewrote the text and inserted a placeholder such as [Enter Order ID] that the case cannot fill, click "Use original text". If Amazon asks how to be contacted, choose email / write to us (never phone or chat). Fill required fields from the case; skip optional ones you cannot fill.',
      'Never click anything about bank accounts, payments, disbursements, account settings, user permissions, deactivation, or closing the account. Never accept a self-help answer as solving the issue: continue to contacting support.',
      'Set sends_case=true ONLY on the click that finally sends / submits the case to Amazon. action "done" when the screen shows the case was created; "stop" with the reason when you cannot continue safely.',
    ].join('\n');
    const user = `CASE\nTitle: ${c.subject}\nWhat we need help with: ${c.description}\nSteps already taken: ${c.steps || '—'}\nReferences: ${c.references || '—'}\n\nACTIONS SO FAR\n${done.map((d) => `${d.field}: ${d.value}`).join('\n').slice(-2000)}\n\nSCREEN TEXT\n${screen.slice(0, 5000)}\n\nCONTROLS\n${controls.map((x) => `${x.i}. <${x.tag}> ${x.text}${x.value ? ` [value: ${x.value}]` : ''}`).join('\n').slice(0, 6000)}`;
    const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: 3000, output_config: { effort: 'low' }, system, messages: [{ role: 'user', content: user }] });
    const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('').trim();
    const cost = res.usage.input_tokens * PRICE.input + res.usage.output_tokens * PRICE.output;
    await this.db.agentRun.create({ data: { organizationId: orgId, status: 'DONE', model: AGENT_MODEL, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens, costMicroUsd: Math.round(cost), note: 'amazon case step', finishedAt: new Date(), trace: { kind: 'amazon_case_step', answer: text.slice(0, 600) } } }).catch(() => undefined);
    const j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Act;
    if (!['click', 'fill', 'done', 'stop'].includes(j.action)) return { action: 'stop', reason: `unknown action ${String(j.action)}` };
    if ((j.action === 'click' || j.action === 'fill') && !controls.some((x) => x.i === j.index)) return { action: 'stop', reason: `control ${String(j.index)} not on screen` };
    const target = controls.find((x) => x.i === j.index)?.text ?? '';
    if (/bank|payment|disburse|deactivat|close (my )?account|user permission/i.test(target)) return { action: 'stop', reason: `refused to click "${target}"` };
    return j;
  }
}
