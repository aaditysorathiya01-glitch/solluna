import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { Page } from 'playwright-core';
import { readFile } from 'node:fs/promises';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { AccessService } from '../common/access.service';
import { parse } from '../common/zod';
import { StorageService } from '../documents/storage.service';
import { DispatcherService } from '../connectors/dispatcher.service';
import { EntitlementsService } from '../features/entitlements.service';
import { PortalBotService, nextWaitMs } from '../portal/portal-bot.service';
import { StockService } from '../stock/stock.service';
import { LabelCropsService } from './label-crops.service';
import type { AuthUser } from '../auth/auth.types';
import { pace } from '../common/pace';

/**
 * Daily Flipkart labels (owner, 12 Dec 2026). At the client's time each day the bot:
 *  1. Orders → To Accept: selects every order and accepts.
 *  2. Orders → To Pack: selects every order not labelled yet and prints labels (each order item's label once).
 *  3. If the client turned on "mark RTD": marks the labelled orders Ready To Dispatch.
 *  4. Orders → To Dispatch: checks every RTD order is there.
 *  5. Crops the label PDF with the client's layout; the file appears in Labels → Your cropped files.
 * Waiting rule on every step: after an action the browser closes and a fresh one checks after 30 s, 1, 5, 10, 20 min.
 * Turning on the daily run is the client's approval for accepting orders and printing labels; "mark RTD" is a separate
 * approval recorded with who and when.
 */
const SettingSchema = z.object({
  enabled: z.boolean(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:MM'),
  layout: z.enum(['A4_4UP', 'A4_6UP', 'SINGLE', 'THERMAL_4X6']),
  mode: z.enum(['AUTO', 'SPECIAL']).default('AUTO'),
  includeInvoices: z.boolean().default(false),
  markRtd: z.boolean(),
});
const MAX_CHECKS = 8;
const istNow = () => new Date(Date.now() + 330 * 60_000);
const istDay = () => istNow().toISOString().slice(0, 10);
export interface PackageIssue { orderId: string; text: string; pkg: { length: string; breadth: string; height: string; weight: string } | null }

/** Check Issues text → per order, the size and dead weight Flipkart says are correct (null when it does not say). */
export function parsePackageIssues(text: string, orderIds: string[]): PackageIssue[] {
  const out = new Map<string, PackageIssue>();
  for (const part of text.split(/(?=\bOD\d{12,})/)) {
    const orderId = /^OD\d{12,}/.exec(part)?.[0];
    if (!orderId || !orderIds.includes(orderId) || !/error|incorrect|correct /i.test(part)) continue;
    const t = part.slice(orderId.length).replace(/\s+/g, ' ').trim();
    const dim = /L:\s*([\d.]+)\s*cm,?\s*B:\s*([\d.]+)\s*cm,?\s*H:\s*([\d.]+)\s*cm/i.exec(t);
    const kg = /dead\s*weight is\s*([\d.]+)\s*kg/i.exec(t);
    const ok = dim && kg && [dim[1], dim[2], dim[3], kg[1]].every((v) => Number(v) > 0);
    const start = t.search(/error/i);
    out.set(orderId, { orderId, text: (start >= 0 ? t.slice(start) : t).slice(0, 400), pkg: ok ? { length: dim[1], breadth: dim[2], height: dim[3], weight: kg[1] } : null });
  }
  return [...out.values()];
}

type Step = 'ACCEPT' | 'PRINT' | 'RTD' | 'CHECK' | 'CROP' | 'DONE';
interface LogLine { at: string; step: string; note: string }

@Injectable()
export class LabelAutoService implements OnModuleInit {
  private readonly log = new Logger('LabelBot');
  private busy = false;
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly access: AccessService,
    private readonly storage: StorageService, private readonly dispatch: DispatcherService, private readonly ent: EntitlementsService,
    private readonly bot: PortalBotService, private readonly stock: StockService, private readonly crops: LabelCropsService,
  ) {}

  onModuleInit() {
    if (process.env.LABEL_BOT !== 'off') pace.every(60_000, () => this.tick().catch((e) => this.log.warn(`tick: ${(e as Error).message}`)));
  }

  private async included(orgId: string) { return this.ent.check(await this.ent.context(orgId), 'DAILY_LABEL_PROCESSING').allowed; }

  async get(user: AuthUser, orgIdParam?: string) {
    const orgId = user.type === 'CUSTOMER' ? user.organizationId! : orgIdParam!;
    await this.access.assertOrg(user, orgId);
    const [setting, runs] = await Promise.all([
      this.db.labelAutoSetting.findUnique({ where: { organizationId: orgId } }),
      this.db.labelAutoRun.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: 'desc' }, take: 7, select: { id: true, day: true, step: true, status: true, dry: true, accepted: true, labeled: true, rtd: true, missing: true, cropJobIds: true, error: true, updatedAt: true } }),
    ]);
    return {
      included: await this.included(orgId),
      setting: setting ?? { enabled: false, time: '11:00', layout: 'A4_4UP', mode: 'AUTO', includeInvoices: false, markRtd: false, rtdConsentAt: null },
      runs: runs.map(({ cropJobIds, ...r }) => ({ ...r, files: cropJobIds.length, labeled: r.labeled.length, rtd: r.rtd.length, missing: r.missing.length })),
    };
  }

  async save(user: AuthUser, input: unknown, orgIdParam?: string) {
    const orgId = user.type === 'CUSTOMER' ? user.organizationId! : orgIdParam!;
    await this.access.assertOrg(user, orgId);
    const d = parse(SettingSchema, input);
    if (d.enabled && !(await this.included(orgId))) throw new BadRequestException('Daily label processing is part of the Growth and Premium plans');
    const before = await this.db.labelAutoSetting.findUnique({ where: { organizationId: orgId } });
    const consent = d.markRtd && !before?.markRtd ? { rtdConsentAt: new Date(), rtdConsentById: user.id } : d.markRtd ? {} : { rtdConsentAt: null, rtdConsentById: null };
    const row = await this.db.labelAutoSetting.upsert({ where: { organizationId: orgId }, create: { organizationId: orgId, ...d, ...consent, updatedById: user.id }, update: { ...d, ...consent, updatedById: user.id } });
    await this.audit.log({ actor: user, action: 'labels.auto_settings', entity: 'LabelAutoSetting', entityId: row.id, organizationId: orgId, before: before ?? undefined, after: d });
    return row;
  }

  /** Staff: start today's run now (dry = stop before every Flipkart button and save screenshots). */
  async runNow(user: AuthUser, orgId: string, dry: boolean, reprint = false) {
    await this.access.assertOrg(user, orgId);
    const day = istDay();
    await this.db.labelAutoRun.deleteMany({ where: { organizationId: orgId, day, dry: true } });
    // A finished run asked for again starts from To Accept (labels already printed are never printed again).
    const past = await this.db.labelAutoRun.findUnique({ where: { organizationId_day_dry: { organizationId: orgId, day, dry: false } }, select: { step: true } });
    const row = dry
      ? await this.db.labelAutoRun.create({ data: { organizationId: orgId, day, dry: true } })
      : await this.db.labelAutoRun.upsert({ where: { organizationId_day_dry: { organizationId: orgId, day, dry: false } }, create: { organizationId: orgId, day }, update: { status: 'WAITING', nextAt: new Date(), error: null, checks: 0, ...(reprint ? { step: 'PRINT', pdfKeys: [] } : past?.step === 'DONE' ? { step: 'ACCEPT' } : {}) } });
    await this.audit.log({ actor: user, action: 'labels.auto_run_now', entity: 'LabelAutoRun', entityId: row.id, organizationId: orgId, after: { dry, reprint } });
    setImmediate(() => this.tick().catch((e) => this.log.warn(`tick: ${(e as Error).message}`)));
    return { id: row.id };
  }

  /** Every minute: open today's run at each client's time, then run what is due (one at a time). */
  async tick() {
    if (this.busy || !this.bot.configured) return;
    this.busy = true;
    try {
      const hm = istNow().toISOString().slice(11, 16);
      const day = istDay();
      for (const s of await this.db.labelAutoSetting.findMany({ where: { enabled: true, time: { lte: hm } } })) {
        if (!(await this.included(s.organizationId))) continue;
        await this.db.labelAutoRun.upsert({ where: { organizationId_day_dry: { organizationId: s.organizationId, day, dry: false } }, create: { organizationId: s.organizationId, day }, update: {} });
      }
      await this.recheck(hm, day);
      // A run left RUNNING by a restart picks up again after 10 minutes.
      await this.db.labelAutoRun.updateMany({ where: { status: 'RUNNING', updatedAt: { lt: new Date(Date.now() - 10 * 60_000) } }, data: { status: 'WAITING', nextAt: new Date() } });
      const due = await this.db.labelAutoRun.findMany({ where: { status: 'WAITING', nextAt: { lte: new Date() } }, orderBy: { nextAt: 'asc' }, take: 3 });
      for (const r of due) {
        // Owner, 21 Dec 2026 (speed): steps that are due straight away run one after another in the SAME browser
        // and login; the browser is closed only when the next step has to wait (waiting rule) or the run ends.
        for (let hop = 0; hop < 12; hop++) {
          const claimed = await this.db.labelAutoRun.updateMany({ where: { id: r.id, status: 'WAITING', nextAt: { lte: new Date(Date.now() + 2000) } }, data: { status: 'RUNNING' } });
          if (!claimed.count) break;
          await this.step(r.id).catch((e) => this.log.warn(`label run ${r.id}: ${(e as Error).message}`));
        }
        this.dropBrowser(r.organizationId);
      }
      // Clients choose their own minute (and the recheck is 30 minutes later): be awake exactly then.
      for (const s of await this.db.labelAutoSetting.findMany({ where: { enabled: true }, select: { time: true } })) {
        const at = Date.parse(`${day}T${s.time}:00+05:30`);
        for (const t of [at, at + 30 * 60_000]) { pace.wakeAt(new Date(t)); pace.wakeAt(new Date(t + 86_400_000)); }
      }
    } finally { this.busy = false; }
  }

  /**
   * Owner, 21 Dec 2026: recheck 30 minutes after the client's time (11:00 → 11:30), once a day.
   * A run that stopped on an error starts again from the step where it stopped. A finished run goes
   * through the steps once more so any order still in To Accept / To Pack gets its label (labels already
   * printed are never printed again; the new crop holds only the new labels). Nothing left → no change.
   */
  private async recheck(hm: string, day: string) {
    const settings = await this.db.labelAutoSetting.findMany({ where: { enabled: true } });
    for (const s of settings) {
      const [h, m] = s.time.split(':').map(Number);
      const t = h * 60 + m + 30;
      if (t >= 24 * 60) continue;
      const at = `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
      if (hm < at) continue;
      const end = t + 30; // only in the half hour after the recheck time (a deploy later in the day does not start one)
      if (hm >= `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`) continue;
      const run = await this.db.labelAutoRun.findUnique({ where: { organizationId_day_dry: { organizationId: s.organizationId, day, dry: false } } });
      if (!run || run.status === 'WAITING' || run.status === 'RUNNING') continue;
      const done = await this.db.auditLog.count({ where: { action: 'labels.recheck', entityId: run.id } });
      if (done) continue;
      const stoppedByOwner = run.status === 'FAILED' && (run.error ?? '').startsWith('Stopped by the owner');
      const log = ((run.log as LogLine[] | null) ?? []);
      let what: string;
      if (stoppedByOwner) what = 'skipped (stopped by the owner)';
      else if (run.status === 'FAILED') {
        what = `stopped at ${run.step} (${(run.error ?? '').slice(0, 120)}); trying again from there`;
        log.push({ at: new Date().toISOString(), step: 'RECHECK', note: `Recheck: ${what}` });
        await this.db.labelAutoRun.update({ where: { id: run.id }, data: { status: 'WAITING', nextAt: new Date(), checks: 0, error: null, log: log.slice(-80) as unknown as Prisma.InputJsonValue } });
      } else {
        what = 'looking for orders left in To Accept / To Pack';
        log.push({ at: new Date().toISOString(), step: 'RECHECK', note: `Recheck: ${what}` });
        await this.db.labelAutoRun.update({ where: { id: run.id }, data: { step: 'ACCEPT', status: 'WAITING', nextAt: new Date(), checks: 0, error: null, log: log.slice(-80) as unknown as Prisma.InputJsonValue } });
      }
      await this.audit.log({ action: 'labels.recheck', entity: 'LabelAutoRun', entityId: run.id, organizationId: s.organizationId, after: { what } });
    }
  }

  /** Browser kept between steps that follow each other at once (one login per run). */
  private readonly browsers = new Map<string, { opened: { holder: { page: Page }; close: () => Promise<void> }; timer: NodeJS.Timeout; since: number }>();
  private dropBrowser(orgId: string) {
    const b = this.browsers.get(orgId);
    if (!b) return;
    clearTimeout(b.timer);
    this.browsers.delete(orgId);
    void b.opened.close().catch(() => undefined);
  }

  private async step(id: string) {
    const run = await this.db.labelAutoRun.findUniqueOrThrow({ where: { id } });
    const setting = await this.db.labelAutoSetting.findUnique({ where: { organizationId: run.organizationId } });
    const log = ((run.log as LogLine[] | null) ?? []);
    const note = (step: string, n: string) => log.push({ at: new Date().toISOString(), step, note: n });
    const shots: { step: string; png: string }[] = [];
    const save = async (data: Partial<Prisma.LabelAutoRunUpdateInput>) => this.db.labelAutoRun.update({ where: { id }, data: { ...data, log: log.slice(-80) as unknown as Prisma.InputJsonValue } });
    const later = (next: Step, checks: number) => save({ step: next, status: 'WAITING', checks, nextAt: new Date(Date.now() + nextWaitMs(checks)) });

    // CROP needs no browser.
    if (run.step === 'CROP') return this.crop(run.id, run.organizationId, run.pdfKeys, setting, log, save);

    // 23 Dec 2026: Flipkart took over 20 minutes to show 32 RTD orders in To Dispatch and the client's file waited for that
    // check. Printed labels are cropped first; the check goes on, and labels printed later get their own file.
    if (run.step === 'CHECK' && !run.dry && run.pdfKeys.length > run.cropJobIds.length) {
      await this.cropNew(run.id, run.organizationId, run.pdfKeys, setting, log, save).catch((e) => note('CROP', `Not cropped yet, trying again at the end: ${(e as Error).message.slice(0, 160)}`));
    }

    // A cloud browser lives 15 minutes: reuse one only while it is younger than 10.
    let reused = this.browsers.get(run.organizationId);
    if (reused && Date.now() - reused.since > 10 * 60_000) { this.dropBrowser(run.organizationId); reused = undefined; }
    if (reused) clearTimeout(reused.timer);
    const since = reused?.since ?? Date.now();
    const opened = reused?.opened ?? await this.bot.openPage('ops-flipkart', run.organizationId, 'LABELS');
    const page = opened.holder.page;
    const shot = async (label: string) => { const png = await page.screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step: label, png: png.toString('base64') }); };
    try {
      if (!reused) await this.bot.flipkartLogin(page, run.organizationId);
      if (run.step === 'ACCEPT') {
        const lines = await this.stock.readOrders(page, 'pendingToAccept');
        if (!lines.length) { note('ACCEPT', 'Nothing to accept'); await save({ step: 'PRINT', status: 'WAITING', checks: 0, nextAt: new Date() }); return; }
        if (run.checks >= MAX_CHECKS) throw new Error(`${lines.length} order item(s) are still in To Accept after ${MAX_CHECKS} tries`);
        // Owner, 15 Dec 2026: "Missing Package Details" → fill 13 × 13 × 13 cm, 0.4 kg and save, then accept as usual.
        const fixed = await this.fillMissingPackages(page, note).catch((e) => { note('ACCEPT', `Package details not filled: ${(e as Error).message.split('\n')[0].slice(0, 150)}`); return 0; });
        if (fixed) await shot(`Package details filled on ${fixed} order(s)`);
        // Owner, 22 Dec 2026: Flipkart refused an order because of its size / weight → Check Issues names the right values; enter those and accept.
        const issues = await this.fixRejected(page, lines.map((l) => l.orderId).filter((x): x is string => Boolean(x)), note, run.dry, run.organizationId)
          .catch((e) => { note('ACCEPT', `Check Issues not handled: ${(e as Error).message.split('\n')[0].slice(0, 200)}`); return 0; });
        if (issues) await shot(`Flipkart's size and weight entered on ${issues} order(s)`);
        // Orders Flipkart still will not let us accept: their checkbox is disabled. Leave them for the owner and go on.
        const enabled = await page.locator('tbody input[type="checkbox"]:not(:disabled)').count().catch(() => 1);
        if (!enabled) {
          const ids = lines.map((l) => (l as { ref?: string }).ref).filter(Boolean).join(', ');
          const why = (await page.getByText(/missing package details/i).count().catch(() => 0)) ? ' (Flipkart: Missing Package Details)' : '';
          note('ACCEPT', `Skipped ${lines.length} order item(s) Flipkart will not accept${why}: ${ids}`);
          await this.alert(run.organizationId, `Daily labels: ${lines.length} order item(s) left in To Accept${why}: ${ids}. Fill the package details on Seller Hub and accept them by hand; the bot went on with the rest.`).catch(() => undefined);
          await save({ step: 'PRINT', status: 'WAITING', checks: 0, nextAt: new Date() }); return;
        }
        await this.selectAll(page);
        await shot(`To Accept: ${lines.length} selected`);
        if (run.dry) { note('ACCEPT', `DRY: would accept ${lines.length} order item(s)`); return this.dryStop(run.id, run.organizationId, shots, log); }
        await this.action(page, /^\s*accept/i, 'Accept');
        await shot('After Accept');
        note('ACCEPT', `Accepted ${lines.length} order item(s)`);
        // Owner, 20 Dec 2026: new orders keep arriving all morning. Confirm To Accept once, then go on to printing;
        // orders that arrive later are accepted on the next daily run instead of holding today's labels back.
        // Orders corrected from Check Issues get one more look, so a second refusal is seen before printing.
        if (run.checks >= 2 || (run.checks >= 1 && !issues)) { await save({ step: 'PRINT', status: 'WAITING', checks: 0, nextAt: new Date() }); }
        else await later('ACCEPT', run.checks + 1); // reopen once to confirm To Accept is empty
        await this.audit.log({ action: 'labels.bot_accept', entity: 'LabelAutoRun', entityId: id, organizationId: run.organizationId, after: { orderItems: lines.map((l) => l.ref) } });
        await this.db.labelAutoRun.update({ where: { id }, data: { accepted: run.accepted + lines.length } });
        return;
      }
      if (run.step === 'PRINT') {
        // To Pack has two sub-tabs: Pending Label (no label yet) and Pending RTD (label printed).
        const lines = await this.stock.readOrders(page, 'pendingToPack');
        const refs = lines.map((l) => l.ref);
        const pending = await this.subTab(page, 'Pending Label');
        let pdf: Buffer | null = null;
        let what = '';
        if (pending > 0) {
          if (run.checks >= MAX_CHECKS) throw new Error(`Labels for ${pending} order(s) did not download after ${MAX_CHECKS} tries`);
          await this.selectAll(page);
          await shot(`Pending Label: ${pending} selected`);
          if (run.dry) { note('PRINT', `DRY: would print labels for ${pending} order(s)`); return this.dryStop(run.id, run.organizationId, shots, log); }
          pdf = await this.printLabels(page, async () => this.action(page, /^\s*print\s+\d+\s+labels?\s*$/i, 'Print labels'));
          what = `Labels printed for ${pending} order(s)`;
        } else if (run.labeled.length && !run.pdfKeys.length) {
          // Labels were made today but we hold no file (e.g. printed by hand): re-print once from Pending RTD.
          const n = await this.subTab(page, 'Pending RTD');
          if (!n) { note('PRINT', 'Nothing to pack'); return this.after('PRINT', run, setting, save); }
          await this.selectAll(page);
          if (run.dry) { note('PRINT', `DRY: would re-print ${n} label(s)`); return this.dryStop(run.id, run.organizationId, shots, log); }
          pdf = await this.printLabels(page, async () => {
            await page.getByText('Other Actions', { exact: true }).first().click({ timeout: 10_000 });
            await page.waitForTimeout(1500);
            await page.getByText(/^\s*re-?print\s*labels?\s*$/i).first().click({ timeout: 10_000 });
          });
          what = `Labels re-printed for ${n} order(s)`;
        } else {
          note('PRINT', lines.length ? `${lines.length} in To Pack, labels already printed` : 'Nothing to pack');
          return this.after('PRINT', run, setting, save);
        }
        await shot('After Print labels');
        if (!pdf) { note('PRINT', 'Flipkart is preparing the labels; checking again'); await later('PRINT', run.checks + 1); return; }
        const key = await this.storage.put(pdf);
        const labeled = [...new Set([...run.labeled, ...refs])];
        note('PRINT', `${what} (${Math.round(pdf.length / 1024)} KB)`);
        await this.audit.log({ action: 'labels.bot_print', entity: 'LabelAutoRun', entityId: id, organizationId: run.organizationId, after: { orderItems: refs } });
        await save({ labeled, pdfKeys: [...run.pdfKeys, key], checks: 0 });
        return this.after('PRINT', { ...run, labeled }, setting, save);
      }
      if (run.step === 'RTD') {
        if (!setting?.markRtd || !setting.rtdConsentAt) { note('RTD', 'Mark RTD is off'); await save({ step: 'CHECK', status: 'WAITING', checks: 0, nextAt: new Date() }); return; }
        const lines = await this.stock.readOrders(page, 'pendingToPack');
        const n = await this.subTab(page, 'Pending RTD');
        if (!n) { note('RTD', 'No labelled order left in To Pack'); await save({ step: 'CHECK', status: 'WAITING', checks: 0, nextAt: new Date(Date.now() + nextWaitMs(0)) }); return; }
        if (run.checks >= MAX_CHECKS) throw new Error(`${n} labelled order(s) are still in Pending RTD after ${MAX_CHECKS} tries`);
        await this.selectAll(page);
        await shot(`Pending RTD: ${n} selected`);
        await this.action(page, /^\s*mark\s+\d+\s+rtd\s*$/i, 'Mark RTD');
        await shot('After Mark RTD');
        const done = lines.map((l) => l.ref).filter((r) => run.labeled.includes(r));
        note('RTD', `Marked RTD: ${n} order(s)`);
        await this.audit.log({ action: 'labels.bot_rtd', entity: 'LabelAutoRun', entityId: id, organizationId: run.organizationId, after: { orderItems: done, consentAt: setting.rtdConsentAt } });
        await save({ rtd: [...new Set([...run.rtd, ...done])] });
        await later('RTD', run.checks + 1); // reopen: Pending RTD should be empty
        return;
      }
      if (run.step === 'CHECK') {
        // Owner, 20 Dec 2026: with Mark RTD off the run still comes here for the late To Pack catch-up; nothing was marked RTD,
        // so there is no To Dispatch check.
        let missing: string[] = [];
        if (run.rtd.length) {
          const lines = await this.stock.readOrders(page, 'pendingToDispatch');
          const there = new Set(lines.map((l) => l.ref));
          missing = run.rtd.filter((x) => !there.has(x));
          // 23 Dec 2026: Flipkart said "marked RTD 32 out of 32" and later put 25 back in Pending RTD (dispatch by 12 PM).
          // The client's Mark RTD toggle covers them: mark them again, at most three rounds, before waiting on.
          const again = log.filter((l) => l.step === 'CHECK' && /^Back in Pending RTD/.test(l.note)).length;
          if (missing.length && again < 3 && setting?.markRtd && setting.rtdConsentAt) {
            await this.stock.readOrders(page, 'pendingToPack');
            const back = await this.subTab(page, 'Pending RTD');
            if (back > 0) {
              note('CHECK', `Back in Pending RTD: ${back} order(s); marking them RTD again`);
              await save({ step: 'RTD', status: 'WAITING', checks: 0, nextAt: new Date() });
              return;
            }
          }
          if (missing.length && run.checks < 4) { note('CHECK', `${missing.length} RTD order item(s) not in To Dispatch yet`); await later('CHECK', run.checks + 1); return; }
          // 18 Dec 2026: CHECK can run again (catch-up / Under Processing waits below); alert about missing RTD items only once per run.
          const alertedMissing = log.some((l) => l.step === 'CHECK' && /never reached To Dispatch/.test(l.note));
          note('CHECK', missing.length ? `${missing.length} RTD order item(s) never reached To Dispatch` : `All ${run.rtd.length} RTD order item(s) are in To Dispatch`);
          if (missing.length && !alertedMissing) await this.alert(run.organizationId, `Daily labels: ${missing.length} order item(s) marked RTD are not in To Dispatch (${missing.slice(0, 10).join(', ')}). Please check Seller Hub.`);
        }
        // 17 Dec 2026: an accepted order can sit "Under Processing" at Flipkart and reach To Pack only after the bot printed
        // the rest (16 accepted, 15 labelled). Before cropping, look at To Pack again: wait while orders are Under Processing,
        // and send any new Pending Label orders back through Print (→ RTD only if turned on; labels already printed are never
        // printed again).
        await this.stock.readOrders(page, 'pendingToPack').catch(() => []);
        const processing = Number(/(\d+)\s+orders?\s+(?:is|are)\s+under\s+processing/i.exec(await page.locator('body').innerText().catch(() => ''))?.[1] ?? 0);
        const late = await this.subTab(page, 'Pending Label');
        const rounds = log.filter((l) => l.step === 'CHECK' && /^Catch-up/.test(l.note)).length;
        if (late > 0 && rounds < 3) {
          note('CHECK', `Catch-up: ${late} order(s) reached To Pack after the first print; printing them too`);
          await save({ missing, step: 'PRINT', status: 'WAITING', checks: 0, nextAt: new Date() });
          return;
        }
        if (processing > 0 && run.checks < 6) {
          note('CHECK', `${processing} accepted order(s) still Under Processing at Flipkart; checking To Pack again`);
          await later('CHECK', run.checks + 1);
          return;
        }
        if (late > 0 || processing > 0) await this.alert(run.organizationId, `Daily labels: ${late || processing} accepted order(s) did not get a label from the bot (${late ? 'still in To Pack → Pending Label' : 'still Under Processing at Flipkart'}). Please print them on Seller Hub.`).catch(() => undefined);
        await save({ missing, step: 'CROP', status: 'WAITING', checks: 0, nextAt: new Date() });
        return;
      }
      await save({ status: 'DONE' });
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].slice(0, 600);
      await shot('Stopped here');
      note(run.step, `FAILED: ${msg}`);
      await save({ status: 'FAILED', error: msg });
      await this.db.portalRun.create({ data: { organizationId: run.organizationId, kind: 'FLIPKART_LABELS', status: 'FAILED', error: msg, input: { labelRun: id, step: run.step }, shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
      await this.alert(run.organizationId, `Daily labels stopped at ${run.step}: ${msg}. Nothing else was clicked. Fix it in Seller Hub or ask me to run it again.`);
    } finally {
      const nextRun = await this.db.labelAutoRun.findUnique({ where: { id }, select: { status: true, step: true, nextAt: true } });
      const goOn = nextRun?.status === 'WAITING' && nextRun.step !== 'CROP' && (nextRun.nextAt?.getTime() ?? Infinity) <= Date.now() + 2000;
      if (goOn) this.browsers.set(run.organizationId, { opened, since, timer: setTimeout(() => this.dropBrowser(run.organizationId), 120_000) });
      else { this.browsers.delete(run.organizationId); await opened.close(); }
      if (shots.length && !run.dry) await this.db.portalRun.create({ data: { organizationId: run.organizationId, kind: 'FLIPKART_LABELS', status: 'DONE', input: { labelRun: id, step: run.step }, shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
    }
  }

  private async after(from: 'PRINT', run: { id: string; labeled: string[]; accepted?: number }, setting: { markRtd: boolean; rtdConsentAt: Date | null } | null, save: (d: Partial<Prisma.LabelAutoRunUpdateInput>) => Promise<unknown>) {
    const rtd = Boolean(setting?.markRtd && setting.rtdConsentAt) && run.labeled.length > 0;
    if (rtd) { await save({ step: 'RTD', status: 'WAITING', checks: 0, nextAt: new Date() }); return; }
    // Owner, 20 Dec 2026: Mark RTD off → still look at To Pack again before cropping (CHECK catch-up), when orders were
    // accepted or labelled today; reopened after the first wait so "Under Processing" orders can arrive.
    const worked = run.labeled.length > 0 || (run.accepted ?? 0) > 0;
    await save({ step: worked ? 'CHECK' : 'CROP', status: 'WAITING', checks: 0, nextAt: new Date(Date.now() + (worked ? nextWaitMs(0) : 0)) });
  }

  /** Crop the label files that have no cropped file yet and tell the client. Returns how many. */
  private async cropNew(id: string, orgId: string, keys: string[], setting: { layout: string; mode: string; includeInvoices: boolean } | null, log: LogLine[], save: (d: Partial<Prisma.LabelAutoRunUpdateInput>) => Promise<unknown>): Promise<number> {
    const day = istDay();
    const before = await this.db.labelAutoRun.findUniqueOrThrow({ where: { id }, select: { cropJobIds: true } });
    const done = before.cropJobIds.length;
    keys = keys.slice(done); // a recheck crops only the new label files
    const jobIds: string[] = [...before.cropJobIds];
    for (const [i, key] of keys.entries()) { jobIds.push(await this.crops.createFromBot(orgId, key, `flipkart-labels-${day}${done ? `-recheck${keys.length > 1 ? `-${i + 1}` : ''}` : keys.length > 1 ? `-${i + 1}` : ''}.pdf`, { mode: setting?.mode ?? 'AUTO', layout: setting?.layout ?? 'A4_4UP', includeInvoices: setting?.includeInvoices ?? false })); await save({ cropJobIds: jobIds }); }
    if (!keys.length) return 0;
    log.push({ at: new Date().toISOString(), step: 'CROP', note: `Crop started for ${keys.length} file(s)` });
    await save({});
    const run = await this.db.labelAutoRun.findUniqueOrThrow({ where: { id } });
    await this.dispatch.emit({ type: 'labels.ready', organizationId: orgId, title: 'Today\'s Flipkart labels are ready', body: `${run.labeled.length} order item(s) labelled${run.rtd.length ? `, ${run.rtd.length} marked RTD` : ''}. Download the cropped PDF in Labels → Your cropped files.` });
    return keys.length;
  }

  private async crop(id: string, orgId: string, keys: string[], setting: { layout: string; mode: string; includeInvoices: boolean } | null, log: LogLine[], save: (d: Partial<Prisma.LabelAutoRunUpdateInput>) => Promise<unknown>) {
    await this.cropNew(id, orgId, keys, setting, log, save);
    if (!keys.length) log.push({ at: new Date().toISOString(), step: 'CROP', note: 'No new labels today' });
    await save({ step: 'DONE', status: 'DONE' });
  }

  private async dryStop(id: string, orgId: string, shots: { step: string; png: string }[], log: LogLine[]) {
    await this.db.labelAutoRun.update({ where: { id }, data: { status: 'DONE', step: 'DONE', log: log as unknown as Prisma.InputJsonValue } });
    await this.db.portalRun.create({ data: { organizationId: orgId, kind: 'FLIPKART_LABELS', status: 'READY', input: { labelRun: id, dry: true }, shots: shots as unknown as Prisma.InputJsonValue } });
  }

  /** Staff: stop the client's running daily label run (the owner does the rest by hand). */
  async stopToday(user: AuthUser, orgId: string) {
    const r = await this.db.labelAutoRun.updateMany({ where: { organizationId: orgId, status: { in: ['RUNNING', 'WAITING'] } }, data: { status: 'FAILED', error: 'Stopped by the owner (done by hand)' } });
    await this.audit.log({ actor: user, action: 'labels.auto_stopped', entity: 'Organization', entityId: orgId, organizationId: orgId, after: { stopped: r.count } });
    return { stopped: r.count };
  }

  /** Default package for orders Flipkart shows as "Missing Package Details" (LABEL_DEFAULT_PACKAGE = "LxBxH cm x kg"). */
  private pkg() {
    const m = (process.env.LABEL_DEFAULT_PACKAGE ?? '13x13x13x0.4').split(/x/i).map((v) => v.trim());
    return { length: m[0] ?? '13', breadth: m[1] ?? '13', height: m[2] ?? '13', weight: m[3] ?? '0.4' };
  }

  /** Fill the package box (length, breadth, height in cm, weight in kg) of each "Missing Package Details" order and save. */
  private async fillMissingPackages(page: Page, note: (step: Step, msg: string) => void): Promise<number> {
    const p = this.pkg();
    let done = 0;
    for (let i = 0; i < 50; i++) {
      const tag = page.getByText(/missing package details/i).first();
      if (!(await tag.isVisible({ timeout: 3000 }).catch(() => false))) break;
      const row = tag.locator('xpath=ancestor::tr[1]');
      // First try: Edit → package box. Owner, 20 Dec 2026: if that does not clear it, open the order's issue
      // ("Check issue" / "View issue") and fill what Flipkart asks there (size and weight from the default; any
      // other required box is reported to the owner, never guessed).
      const tryFill = async (opener: RegExp): Promise<boolean> => {
        const btn = (await row.count()) ? row.getByText(opener).first() : page.getByText(opener).first();
        if (!(await btn.count().catch(() => 0))) return false;
        await btn.click({ timeout: 10_000 });
        await page.waitForTimeout(2500);
        const box = page.locator('[role="dialog"], [class*="modal" i], [class*="drawer" i]').last();
        const scope = (await box.count()) ? box : page;
        const put = async (re: RegExp, v: string) => {
          const byLabel = scope.getByLabel(re).first();
          const byPh = scope.getByPlaceholder(re).first();
          const byName = scope.locator(`input[name*="${re.source.split('|')[0].replace(/[^a-z]/gi, '')}" i]`).first();
          for (const l of [byLabel, byPh, byName]) if (await l.count().catch(() => 0)) { await l.fill(v, { timeout: 5000 }); return true; }
          return false;
        };
        const got = [await put(/length|^l$/i, p.length), await put(/breadth|width|^b$|^w$/i, p.breadth), await put(/height|^h$/i, p.height), await put(/weight/i, p.weight)];
        if (!got.some(Boolean)) throw new Error('the issue form has no size or weight box');
        // Other boxes Flipkart still wants empty: name them for the owner instead of inventing values.
        const empty: string[] = [];
        for (const el of await scope.locator('input:visible:not([type=checkbox]):not([type=radio]):not([type=hidden]), select:visible, textarea:visible').all()) {
          if ((await el.inputValue().catch(() => 'x')).trim()) continue;
          const req = (await el.getAttribute('required').catch(() => null)) !== null || (await el.getAttribute('aria-required').catch(() => null)) === 'true';
          if (req) empty.push((await el.getAttribute('aria-label').catch(() => null)) || (await el.getAttribute('placeholder').catch(() => null)) || (await el.getAttribute('name').catch(() => null)) || 'a box');
        }
        if (empty.length) throw new Error(`Flipkart also asks for: ${empty.slice(0, 6).join(', ')}`);
        await scope.getByRole('button', { name: /^(save|submit|update|confirm|done|resolve)/i }).first().click({ timeout: 10_000 });
        await page.waitForTimeout(4000);
        return !(await row.getByText(/missing package details/i).count().catch(() => 0));
      };
      let ok = await tryFill(/^edit$/i).catch(() => false);
      if (!ok) {
        await page.keyboard.press('Escape').catch(() => undefined);
        ok = await tryFill(/check issue|view issue|view details|fix issue|resolve issue/i);
      }
      if (!ok) throw new Error('Flipkart still shows Missing Package Details after Edit and the issue form');
      done++;
      note('ACCEPT', `Package details filled: ${p.length}×${p.breadth}×${p.height} cm, ${p.weight} kg`);
    }
    return done;
  }

  /**
   * "N order couldn't be accepted previously" → Check Issues lists each order with Flipkart's correct size and weight.
   * For orders still in To Accept: Edit → those values → Save Details. Values Flipkart does not state are never guessed.
   */
  private async fixRejected(page: Page, orderIds: string[], note: (step: Step, msg: string) => void, dry: boolean, orgId: string): Promise<number> {
    const open = page.locator('button:has-text("Check Issues")').first() /* its accessible name also holds the icon's title */;
    if (!(await open.isVisible({ timeout: 3000 }).catch(() => false))) return 0;
    await open.click({ timeout: 10_000 });
    let found: PackageIssue[] = [];
    for (let k = 0; k < 10; k++) {
      await page.waitForTimeout(1000);
      found = parsePackageIssues(await page.evaluate(() => document.body.innerText), orderIds);
      if (found.length) break;
    }
    await page.locator('#error-drawer-button').first().evaluate((b) => (b as HTMLElement).click(), undefined, { timeout: 5000 }).catch(() => undefined);
    await page.waitForTimeout(1000);
    let done = 0;
    for (const f of found) {
      const d = f.pkg;
      const row = page.locator(`tr:has-text("${f.orderId}"), [role="row"]:has-text("${f.orderId}")`).last();
      const has = (await row.count()) ? (await row.innerText().catch(() => '')).replace(/\s+/g, '') : '';
      if (!d || has.includes(`${d.length}-${d.breadth}-${d.height}cm${d.weight}kg`)) {
        note('ACCEPT', `${f.orderId}: Flipkart issue: ${f.text.slice(0, 200)}`);
        await this.alert(orgId, `Daily labels: Flipkart did not accept order ${f.orderId}: "${f.text.slice(0, 300)}". ${d ? 'The size and weight Flipkart asked for are already entered.' : 'It does not name a size and weight, so the bot changed nothing.'} Please check it on Seller Hub.`);
        continue;
      }
      if (dry) { note('ACCEPT', `DRY: would enter ${d.length}×${d.breadth}×${d.height} cm, ${d.weight} kg on ${f.orderId}`); continue; }
      try {
        if (!(await row.count())) throw new Error('order row not found');
        await row.locator('button:has-text("Edit")').first().click({ timeout: 10_000 });
        const save = page.locator('button:has-text("Save Details")').last();
        await save.waitFor({ timeout: 10_000 });
        for (const [label, v] of [['Length', d.length], ['Breadth', d.breadth], ['Height', d.height], ['Weight', d.weight]] as const) {
          const box = page.getByPlaceholder(`Enter ${label.toLowerCase()}`).last(); // "Enter length" … (22 Dec 2026)
          await box.fill(v, { timeout: 8000 });
          if ((await box.inputValue()) !== v) throw new Error(`${label} did not take ${v}`);
        }
        await save.click({ timeout: 10_000 });
        await save.waitFor({ state: 'hidden', timeout: 15_000 });
        await page.waitForTimeout(2500);
        done++;
        note('ACCEPT', `${f.orderId}: Flipkart's size and weight entered: ${d.length}×${d.breadth}×${d.height} cm, ${d.weight} kg`);
        await this.audit.log({ action: 'labels.bot_package_fix', entity: 'LabelAutoRun', organizationId: orgId, after: { orderId: f.orderId, ...d } });
      } catch (e) {
        await page.keyboard.press('Escape').catch(() => undefined);
        const why = (e as Error).message.split('\n')[0].slice(0, 150);
        note('ACCEPT', `${f.orderId}: could not enter Flipkart's size and weight: ${why}`);
        await this.alert(orgId, `Daily labels: order ${f.orderId} needs ${d.length}×${d.breadth}×${d.height} cm, ${d.weight} kg (Flipkart, Check Issues), but the bot could not enter it (${why}). Please enter it on Seller Hub.`);
      }
    }
    return done;
  }

  private async alert(orgId: string, body: string) {
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body } }).catch(() => undefined);
  }

  /** Open a To Pack sub-tab and return its count ("Pending Label 40"). */
  private async subTab(page: Page, name: string): Promise<number> {
    await this.bot.dismissPopups(page);
    const tab = page.getByText(name, { exact: true }).first();
    // To Pack empty: Flipkart hides the sub-tabs.
    if (!(await tab.isVisible({ timeout: 8000 }).catch(() => false))) return 0;
    await tab.click({ timeout: 15_000 });
    await page.waitForTimeout(5000);
    const text = await tab.locator('xpath=..').innerText().catch(() => '');
    const m = text.replace(name, '').match(/\d+/);
    return m ? Number(m[0]) : 0;
  }

  /** The header "select all" checkbox of the order list (the list shows every order: the bot asks for 500 per page). */
  private async selectAll(page: Page) {
    await this.bot.dismissPopups(page);
    const boxes = page.locator('input[type="checkbox"]');
    const n = await boxes.count();
    if (!n) throw new Error('No order checkboxes on the page');
    const header = page.locator('thead input[type="checkbox"], [aria-label*="select all" i], input[name*="selectAll" i]').first();
    const target = (await header.count()) ? header : boxes.first();
    await target.evaluate((e) => (e as HTMLElement).click());
    await page.waitForTimeout(1200);
    const checked = await page.locator('input[type="checkbox"]:checked').count();
    if (!checked) throw new Error('Select all did not select any order');
  }

  /** Select only the rows of these order IDs (orders already labelled stay unselected). */
  private async selectRows(page: Page, orderIds: string[]) {
    for (const oid of orderIds) {
      const row = page.locator(`tr:has-text("${oid}"), [role="row"]:has-text("${oid}")`).first();
      const box = row.locator('input[type="checkbox"]').first();
      if (!(await box.count())) throw new Error(`Order ${oid} has no checkbox on the page`);
      if (!(await box.isChecked().catch(() => false))) await box.evaluate((e) => (e as HTMLElement).click());
    }
    await page.waitForTimeout(800);
  }

  /** Click the bulk action, then confirm Flipkart's dialog if one opens. */
  private async action(page: Page, name: RegExp, label: string) {
    const btn = page.getByRole('button', { name }).first();
    if (!(await btn.count())) throw new Error(`"${label}" button not found`);
    if (await btn.isDisabled().catch(() => false)) throw new Error(`"${label}" button is disabled`);
    await btn.click({ timeout: 15_000 });
    await page.waitForTimeout(2500);
    const dlg = page.locator('[role="dialog"], .modal, [class*="Modal"]').last();
    if (await dlg.isVisible().catch(() => false)) {
      const ok = dlg.getByRole('button', { name: /confirm|yes|accept|proceed|submit|mark|continue|ok/i }).first();
      if (await ok.count()) { await ok.click({ timeout: 10_000 }); await page.waitForTimeout(3000); }
    }
  }

  /** Print labels: the PDF comes as a download, a new tab, or a PDF response. Null = Flipkart is still preparing it. */
  private async printLabels(page: Page, click: () => Promise<void>): Promise<Buffer | null> {
    const ctx = page.context();
    let pdf: Buffer | null = null;
    const isPdf = (b: Buffer | null | undefined): b is Buffer => Boolean(b && b.subarray(0, 5).toString('latin1') === '%PDF-');
    const onResp = (r: import('playwright-core').Response) => {
      const h = r.headers();
      const ct = h['content-type'] ?? '';
      if (ct.includes('pdf') || ct.includes('octet-stream') || /attachment/i.test(h['content-disposition'] ?? '')) void r.body().then((b) => { if (!pdf && isPdf(b)) pdf = b; }).catch(() => undefined);
    };
    // A download from the cloud browser: read its stream (the local temp file can be gone), else fetch its URL.
    const onDl = (d: import('playwright-core').Download) => {
      void (async () => {
        const st = await d.createReadStream().catch(() => null);
        if (st) { const parts: Buffer[] = []; for await (const c of st) parts.push(c as Buffer); const b = Buffer.concat(parts); if (!pdf && isPdf(b)) pdf = b; }
        if (!pdf && /^https?:/.test(d.url())) { const r = await ctx.request.get(d.url()).catch(() => null); const b = r ? await r.body().catch(() => null) : null; if (isPdf(b)) pdf = b; }
        if (!pdf) { const p = await d.path().catch(() => null); const b = p ? await readFile(p).catch(() => null) : null; if (isPdf(b)) pdf = b; }
      })().catch(() => undefined);
    };
    const onPage = (p: Page) => { p.on('download', onDl); void p.waitForLoadState('domcontentloaded').then(async () => { const u = p.url(); if (/^https?:/.test(u) && !pdf) { const r = await ctx.request.get(u).catch(() => null); const b = r ? await r.body().catch(() => null) : null; if (isPdf(b)) pdf = b; } }).catch(() => undefined); };
    ctx.on('response', onResp); page.on('download', onDl); ctx.on('page', onPage);
    try {
      await click();
      for (let i = 0; i < 90 && !pdf; i++) await page.waitForTimeout(1000);
      return pdf;
    } finally { ctx.off('response', onResp); page.off('download', onDl); ctx.off('page', onPage); }
  }
}
