import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Locator, Page } from 'playwright-core';
import Anthropic from '@anthropic-ai/sdk';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { AuthUser } from '../auth/auth.types';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { StorageService } from '../documents/storage.service';
import { DispatcherService } from '../connectors/dispatcher.service';
import { PipelineService } from '../chat/pipeline.service';
import { AGENT_MODEL, PRICE } from '../chat/manager-agent.service';
import { PortalBotService } from './portal-bot.service';
import { FlipkartListingService } from './flipkart-listing.service';

/**
 * Flipkart brand / category approval by the portal bot (owner, 29 Nov 2026; Haiku-driven form, owner 10 Dec 2026).
 * Flipkart's approval form differs by product: the usual brand form (document type + upload) or a category form
 * (e.g. edible oil: FSSAI questions, product photos, licence). So:
 *  1. form_check (team step): the bot opens Listings → Add New Listings → the FSN → Apply for Approval, and Haiku reads
 *     what the form asks; that list goes to the manager, who collects the answers and documents from the client in chat.
 *  2. apply (team step): Haiku fills the form from the client's answers and files only, the bot clicks Apply and saves
 *     Flipkart's request ID. Anything still missing goes back to the client (approval_needs); anything unexpected goes to
 *     the team. PORTAL_BOT_BRAND_REVIEW=on stops before Apply. Note: opening the form creates a Draft request on Flipkart.
 */
const LISTINGS = 'https://seller.flipkart.com/index.html#dashboard/listingsInProgress';
const MAX_TURNS = 24;
const MAX_FILE = 9 * 1024 * 1024;
const FORBIDDEN = /bank|payment|settlement|payout|account settings|user permission|deactivat|^\s*delete\s*$/i;

interface Control { i: number; tag: string; type: string; text: string; question: string; value: string; checked: boolean; disabled: boolean; hidden: boolean }
interface ClientFile { id: string; name: string; mimeType: string; fileKey: string; size: number }
/** An existing product (FSN), or a NEW product (no FSN yet): its product type, found through Add a Single Listing. */
interface Target { orgId: string; brand: string; fsn?: string; product?: string }
interface Ctx { orgId: string; brand: string; fsn: string; answers: string; form: string; files: ClientFile[] }
interface Act { action: 'click' | 'fill' | 'upload' | 'apply' | 'stop'; index?: number; value?: string; file?: string; reason?: string; needs_from_client?: string }
type Shots = { step: string; png: string }[];

@Injectable()
export class FlipkartBrandApprovalService implements OnModuleInit {
  private readonly log = new Logger('FlipkartBrandApprovalBot');
  constructor(
    private readonly db: PrismaService, private readonly audit: AuditService, private readonly storage: StorageService,
    private readonly dispatch: DispatcherService, private readonly pipelines: PipelineService, private readonly bot: PortalBotService,
    private readonly listing: FlipkartListingService,
  ) {}

  onModuleInit() {
    this.pipelines.teamStepListeners.push(async (run, stepKey) => {
      if (run.pipeline !== 'BRAND_APPROVAL' || run.branch !== 'FLIPKART_BRAND') return;
      if (!this.bot.configured || process.env.PORTAL_BOT_BRAND === 'off') return;
      if (stepKey === 'form_check') await this.checkForm(run.id).catch((e) => this.log.warn(`form check ${run.id}: ${(e as Error).message}`));
      if (stepKey === 'apply') await this.apply(run.id).catch((e) => this.log.warn(`brand approval ${run.id}: ${(e as Error).message}`));
    });
  }

  // ───────────────────────── pipeline steps ─────────────────────────

  /** Step "form_check": read Flipkart's form for this FSN and hand the list to the manager. */
  async checkForm(pipelineRunId: string) {
    const pr = await this.db.pipelineRun.findUniqueOrThrow({ where: { id: pipelineRunId } });
    const data = pr.data as Record<string, string>;
    const t: Target = { orgId: pr.organizationId, brand: data.brand_name ?? '', fsn: data.fsn || undefined, product: data.product_name || undefined };
    const run = await this.newRun(pr.organizationId, data.fsn ?? '', `Approval form check: ${data.brand_name ?? data.fsn}`, { brand: data.brand_name, product: data.product_name, mode: 'read' });
    const shots: Shots = [];
    try {
      const items = await this.withPage(pr.organizationId, shots, async (page, snap) => {
        await this.openForm(page, t, snap);
        return this.readForm(pr.organizationId, page);
      });
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'DONE', listingRef: 'Approval form read', shots: shots as unknown as Prisma.InputJsonValue, filled: items.list.map((x, i) => ({ field: `Item ${i + 1}`, value: x })) } });
      await this.pipelines.teamAdvance(null, pr.organizationId, pr.id, { fields: { approval_form: items.text } });
      for (const l of this.pipelines.clientTurnListeners) await l(pr.organizationId, `Flipkart's approval form for "${data.brand_name}" (${data.fsn ? `FSN ${data.fsn}` : data.product_name}) asks for: ${items.text}. Tell the client in simple words what Flipkart needs and ask for the first one or two items now. Yes/No questions must be answered by the client; documents are uploaded here in chat.`).catch(() => undefined);
    } catch (e) {
      const m = (e as Error).message;
      if (m.startsWith('NO_APPROVAL_NEEDED')) {
        await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'DONE', listingRef: 'No approval needed', error: m, shots: shots as unknown as Prisma.InputJsonValue } });
        await this.db.pipelineRun.update({ where: { id: pr.id }, data: { status: 'DONE' } });
        for (const l of this.pipelines.clientTurnListeners) await l(pr.organizationId, `Good news: Flipkart says the brand "${data.brand_name}" can be listed for "${data.product_name}" without any approval. Tell the client no brand approval is needed, and offer to start the new listing (start_pipeline NEW_LISTING).`).catch(() => undefined);
        return;
      }
      await this.failed(run.id, pr.organizationId, shots, e, 'Brand approval: the bot could not read Flipkart\'s form');
    }
  }

  /** Step "apply": fill the form from the client's answers and files, click Apply, save the request ID. */
  async apply(pipelineRunId: string) {
    const pr = await this.db.pipelineRun.findUniqueOrThrow({ where: { id: pipelineRunId } });
    const data = pr.data as Record<string, string>;
    const submit = process.env.PORTAL_BOT_BRAND_REVIEW !== 'on';
    const ctx: Ctx = { orgId: pr.organizationId, brand: data.brand_name ?? '', fsn: data.fsn || data.product_name || '', answers: data.approval_answers ?? '', form: data.approval_form ?? '', files: await this.clientFiles(pr.organizationId, pr.createdAt) };
    const t: Target = { orgId: pr.organizationId, brand: ctx.brand, fsn: data.fsn || undefined, product: data.product_name || undefined };
    const run = await this.newRun(pr.organizationId, data.fsn ?? '', `Brand approval: ${ctx.brand}`, { brand: ctx.brand, mode: submit ? 'submit' : 'review', files: ctx.files.map((f) => f.name) });
    const shots: Shots = [];
    try {
      const out = await this.withPage(pr.organizationId, shots, async (page, snap) => {
        await this.openForm(page, t, snap);
        return this.fill(page, ctx, submit, snap);
      });
      if (out.needs) {
        await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: `Needs from client: ${out.needs}`, shots: shots as unknown as Prisma.InputJsonValue, filled: out.done } });
        await this.askClient(pr.organizationId, pr.id, out.needs);
        return;
      }
      if (!out.requestId) {
        await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'READY', error: 'Review mode: stopped before Apply', shots: shots as unknown as Prisma.InputJsonValue, filled: out.done } });
        await this.dispatch.notifyStaff({ roles: ['OPERATIONS_MANAGER'], organizationId: pr.organizationId, type: 'pipeline.team_step', title: 'Brand approval: form filled, waiting before Apply', body: 'Review mode is on (PORTAL_BOT_BRAND_REVIEW). Check the screenshots in Admin → Portal bot and apply by hand.' });
        return;
      }
      await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'SUBMITTED', listingRef: `Brand approval request ${out.requestId}`, shots: shots as unknown as Prisma.InputJsonValue, filled: [...out.done, { field: 'Request ID', value: out.requestId }] } });
      await this.audit.log({ action: 'portal_bot.brand_approval_applied', entity: 'PipelineRun', entityId: pr.id, organizationId: pr.organizationId, after: { brand: ctx.brand, fsn: ctx.fsn, requestId: out.requestId } });
      await this.pipelines.teamAdvance(null, pr.organizationId, pr.id, { fields: { request_id: out.requestId } });
      for (const l of this.pipelines.clientTurnListeners) await l(pr.organizationId, `The approval request for "${ctx.brand}" was submitted on Flipkart. Flipkart request ID: ${out.requestId}. Tell the client it is now under Flipkart's review and you will update them when Flipkart decides. Do not promise approval or a date.`).catch(() => undefined);
    } catch (e) { await this.failed(run.id, pr.organizationId, shots, e, 'Brand approval: the bot could not apply'); }
  }

  /**
   * Admin dry run on a real FSN. mode "read": what the form asks. mode "fill": fill from the given answers (and files,
   * or a placeholder PDF) and stop BEFORE Apply. Nothing is submitted; the run cannot be approved.
   */
  async test(u: AuthUser, b: { organizationId?: string; fsn?: string; product?: string; mode?: 'read' | 'fill'; brand?: string; answers?: string; documentIds?: string[] }) {
    if (!b?.organizationId || !(/^[A-Z0-9]{16}$/.test(b.fsn ?? '') || (b.product?.trim() && b.brand?.trim()))) throw new BadRequestException('organizationId and a 16-character FSN (or product + brand for a new product) are required');
    const mode = b.mode === 'fill' ? 'fill' : 'read';
    const run = await this.newRun(b.organizationId, b.fsn ?? '', `Approval DRY RUN (${mode}): ${b.brand ?? b.fsn}`, { brand: b.brand ?? '', mode: `dry-${mode}`, dryRun: true });
    await this.audit.log({ actor: u, action: 'portal_bot.brand_approval_test', entity: 'PortalRun', entityId: run.id, organizationId: b.organizationId, after: { fsn: b.fsn, mode } });
    void (async () => {
      const shots: Shots = [];
      try {
        let files = (await this.db.document.findMany({ where: { organizationId: b.organizationId, id: { in: b.documentIds ?? [] }, deletedAt: null } })).map((d) => ({ id: d.id, name: d.fileName, mimeType: d.mimeType, fileKey: d.fileKey, size: d.sizeBytes ?? 0 }));
        if (!files.length) files = [{ id: 'placeholder', name: 'solluna-dry-run.pdf', mimeType: 'application/pdf', fileKey: '', size: 1000 }];
        const t: Target = { orgId: b.organizationId!, brand: b.brand ?? '', fsn: b.fsn || undefined, product: b.product || undefined };
        const ctx: Ctx = { orgId: b.organizationId!, brand: b.brand ?? '', fsn: b.fsn || b.product || '', answers: b.answers ?? '', form: '', files };
        const res = await this.withPage(b.organizationId!, shots, async (page, snap) => {
          await this.openForm(page, t, snap);
          if (mode === 'read') { const r = await this.readForm(ctx.orgId, page); return { done: r.list.map((x, i) => ({ field: `Item ${i + 1}`, value: x })), note: 'Dry run: form read, nothing filled' }; }
          const out = await this.fill(page, ctx, false, snap);
          return { done: out.done, note: out.needs ? `Dry run: would ask the client for: ${out.needs}` : 'Dry run: filled, stopped BEFORE Apply (nothing sent to Flipkart)' };
        });
        await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'READY', error: res.note, shots: shots as unknown as Prisma.InputJsonValue, filled: res.done } });
      } catch (e) {
        await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'FAILED', error: (e as Error).message.split('\n')[0].slice(0, 400), shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
      }
    })().catch((e) => this.log.warn(`brand dry run ${run.id}: ${(e as Error).message}`));
    return { id: run.id, status: 'RUNNING' };
  }

  // ───────────────────────── browser ─────────────────────────

  private async withPage<T>(orgId: string, shots: Shots, fn: (page: Page, snap: (step: string) => Promise<void>) => Promise<T>): Promise<T> {
    const opened = await this.bot.openPage('ops-flipkart', orgId, 'BRAND_APPROVAL');
    try {
      const page = opened.holder.page;
      const snap = async (step: string) => { const png = await opened.holder.page.screenshot({ type: 'png' }).catch(() => null); if (png) shots.push({ step, png: png.toString('base64') }); };
      await this.bot.flipkartLogin(page, orgId).catch(async (e) => { await snap('Sign-in stopped here'); throw e; });
      return await fn(opened.holder.page, snap).catch(async (e) => { await snap('Stopped here'); throw e; });
    } finally { await opened.close(); }
  }

  /** Listings → search the FSN → "Apply for Approval" (as the owner taught), then wait for the form's fields. */
  private async openForm(page: Page, t: Target, snap: (step: string) => Promise<void>) {
    if (t.fsn) await this.openFromFsn(page, t.fsn, snap);
    else await this.openFromNewProduct(page, t, snap);
    // The form's fields load a while after the heading (sometimes 20 s+).
    let loaded = false;
    for (let k = 0; k < 30 && !loaded; k++) {
      // The form's own question blocks (the Setu AI panel also has a textarea, so generic fields are not proof).
      loaded = (await page.locator('[class*=QuestionNaire], [class*=QuestionLabel]').count().catch(() => 0)) > 0 || (await page.getByText(/select the document/i).count().catch(() => 0)) > 0;
      if (!loaded) await page.waitForTimeout(2000);
    }
    await page.waitForTimeout(2000);
    await snap('Approval form');
    if (!loaded) throw new Error(`Flipkart's approval form for ${t.fsn ? `FSN ${t.fsn}` : `"${t.brand}"`} did not load (blank after 60 s)`);
  }

  /**
   * New product, no FSN yet (owner, 10 Dec 2026): Add a Single Listing → the product's vertical → Select Brand → Check Brand.
   * A gated brand shows "Continue with '<brand>'", which leads to the approval form. An open brand needs no approval.
   */
  private async openFromNewProduct(page: Page, t: Target, snap: (step: string) => Promise<void>) {
    if (!t.product || !t.brand) throw new Error('A new product needs its product type and brand');
    const v = await this.listing.chooseVertical(page, { vertical: t.product, title: t.product, description: '', orgId: t.orgId, brand: t.brand });
    const b = await this.listing.checkBrand(page, t.brand);
    await snap(`Brand check: ${t.brand} in ${v.path} → ${b.status}`);
    if (b.status === 'OK') throw new Error(`NO_APPROVAL_NEEDED: Flipkart says "${t.brand}" can be listed in ${v.path} without approval`);
    if (b.status !== 'GATED') throw new Error(`Flipkart's brand check for "${t.brand}": ${b.message}`);
    await page.getByRole('button', { name: /continue with/i }).first().click({ timeout: 15_000 });
    await page.waitForTimeout(5000);
  }

  private async openFromFsn(page: Page, fsn: string, snap: (step: string) => Promise<void>) {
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
    // The product card's "APPLY FOR APPROVAL" (a link or a button); the first visible one.
    const cands = page.locator('a, button, [role=button]').filter({ hasText: /^\s*apply for (brand )?approval\s*$/i });
    let apply: Locator | undefined;
    for (let k = 0; k < 10 && !apply; k++) {
      for (let n = 0; n < (await cands.count()); n++) if (await cands.nth(n).isVisible().catch(() => false)) { apply = cands.nth(n); break; }
      if (!apply) await page.waitForTimeout(1000);
    }
    if (!apply) {
      await snap('FSN search');
      if (await page.getByText(/start selling/i).first().isVisible().catch(() => false)) throw new Error(`FSN ${fsn} shows START SELLING: this seller is already approved for it`);
      throw new Error(`"Apply for Approval" not found for FSN ${fsn}`);
    }
    await apply.click({ timeout: 10_000 });
    await page.getByText(/apply for (brand |vertical )?approval/i).first().waitFor({ timeout: 30_000 }).catch(() => undefined);
  }

  /** Every control of the form (not the header, side menu or Setu AI panel), tagged data-sb=<n>. */
  private async scan(page: Page): Promise<{ screen: string; controls: Control[] }> {
    return page.evaluate(() => {
      const NOISE = /ask setu|setu ai|voice search|^help$|history|deep dive|which keywords|optimise ads|competition ke|growth opportunity|see more queries|^home$|my listings|add new listings|add listings in bulk/i;
      document.querySelectorAll('[data-sb]').forEach((e) => e.removeAttribute('data-sb'));
      const out: { i: number; tag: string; type: string; text: string; question: string; value: string; checked: boolean; disabled: boolean; hidden: boolean }[] = [];
      const els = Array.from(document.querySelectorAll('input:not([type=hidden]), textarea, select, button, [role=button], [role=option], [role=radio], [role=checkbox], [role=combobox], .Select-control, li[class*=option], div[class*=option]'));
      for (const el of els) {
        const h = el as HTMLElement;
        const r = h.getBoundingClientRect();
        const isFile = (el as HTMLInputElement).type === 'file';
        const hidden = r.width === 0 || r.height === 0;
        if (hidden && !isFile) continue;
        if (!hidden && r.left < 70) continue;
        if (el.closest('header, nav, [id^=trigger-nav]') || el.id === 'search-bar' || el.id === 'trigger-single-select') continue;
        const label = (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) || el.closest('label')?.textContent || '';
        const text = (label + ' ' + (h.innerText ?? '') + ' ' + (el.getAttribute('placeholder') ?? '') + ' ' + (el.getAttribute('aria-label') ?? '') + ' ' + ((el as HTMLInputElement).type === 'radio' || (el as HTMLInputElement).type === 'checkbox' ? (el as HTMLInputElement).value : '')).replace(/\s+/g, ' ').trim().slice(0, 120);
        if (NOISE.test(text)) continue;
        if (el.matches('[role=combobox]') && el.closest('.Select-control')) continue; // the react-select control itself is listed
        // Flipkart radios share one native group name, so .checked is unreliable: the icon shows the choice.
        const icon = (el.closest('label') ?? el).querySelector('[class*=RadioIcon], [class*=CheckboxIcon]');
        const picked = icon ? !/fa-circle-o(\s|$)|fa-square-o/.test(icon.className) : Boolean((el as HTMLInputElement).checked) || el.getAttribute('aria-checked') === 'true';
        // The question this control belongs to: the nearest ancestor with noticeably more text.
        let q = '';
        let a: HTMLElement | null = h.parentElement;
        for (let k = 0; k < 8 && a; k++, a = a.parentElement) { const t = (a.innerText ?? '').replace(/\s+/g, ' ').trim(); if (t.length > text.length + 12) { q = t.slice(0, 200); break; } }
        const i = out.length;
        el.setAttribute('data-sb', String(i));
        out.push({ i, tag: el.tagName.toLowerCase(), type: (el as HTMLInputElement).type ?? el.getAttribute('role') ?? '', text, question: q, value: String((el as HTMLInputElement).value ?? (el.matches('.Select-control') ? (el.querySelector('.Select-value-label') as HTMLElement | null)?.innerText ?? '' : '')).slice(0, 80), checked: picked, disabled: Boolean((el as HTMLButtonElement).disabled) || el.getAttribute('aria-disabled') === 'true', hidden });
        if (out.length >= 140) break;
      }
      const body = (document.body.innerText ?? '').replace(/[ \t]+/g, ' ');
      const at = body.search(/Apply for (Brand |Vertical )?Approval/i);
      return { screen: body.slice(Math.max(0, at), Math.max(0, at) + 6000), controls: out };
    });
  }

  /** Haiku: a plain list of everything the form asks (questions with options, documents). */
  private async readForm(orgId: string, page: Page): Promise<{ list: string[]; text: string }> {
    const { screen, controls } = await this.scan(page);
    const system = 'You read a Flipkart Seller Hub approval form (brand approval or category/"vertical" approval) for SOLLUNA, an agency acting for the seller. List EVERYTHING the seller must provide to submit it: each question with its options (e.g. "Do all your products have FSSAI mark and license number? (Yes/No)"), each document/photo upload with what it must show, each dropdown with its choices, and any text box. Mark optional items "(optional)". Use Flipkart\'s own wording, in English. Reply ONLY with JSON: {"kind":"brand|vertical","vertical":"category name if shown","items":["..."]}.';
    const user = `FORM TEXT\n${screen}\n\nCONTROLS\n${this.list(controls)}`;
    const j = await this.haiku<{ kind?: string; vertical?: string; items?: string[] }>(orgId, system, user, 'brand approval form read', 1200);
    const list = (j.items ?? []).map((x) => String(x).trim()).filter(Boolean).slice(0, 25);
    if (!list.length) throw new Error('Could not read what Flipkart\'s approval form asks; check the screenshot');
    const head = j.kind === 'vertical' ? `Category approval${j.vertical ? ` (${j.vertical})` : ''}. ` : 'Brand approval. ';
    return { list, text: (head + list.map((x, i) => `${i + 1}) ${x}`).join(' ')).slice(0, 3000) };
  }

  /** Haiku fills the form one action at a time from the client's answers and files only. */
  private async fill(page: Page, ctx: Ctx, submit: boolean, snap: (step: string) => Promise<void>): Promise<{ done: { field: string; value: string }[]; needs?: string; requestId?: string }> {
    const done: { field: string; value: string }[] = [];
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      let { screen, controls } = await this.scan(page);
      // Flipkart sometimes re-renders the form after an action: wait for the questions to come back.
      for (let k = 0; k < 10 && !(await page.locator('[class*=QuestionNaire], [class*=QuestionLabel]').count().catch(() => 0)) && !/select the document/i.test(screen); k++) { await page.waitForTimeout(3000); ({ screen, controls } = await this.scan(page)); }
      const act = await this.decide(ctx, screen, controls, done);
      const c = controls.find((x) => x.i === act.index);
      const loc = page.locator(`[data-sb="${act.index}"]`).first();
      if (act.action === 'stop') {
        if (act.needs_from_client) { await snap('Missing from the client'); return { done, needs: act.needs_from_client }; }
        throw new Error(`Stopped: ${act.reason ?? 'could not continue safely'}`);
      }
      if (!c) throw new Error(`Control ${String(act.index)} is not on the form`);
      if (FORBIDDEN.test(c.text)) throw new Error(`Refused to touch "${c.text}"`);
      const trail = () => done.slice(-5).map((d) => `${d.field.slice(0, 40)} = ${d.value}`).join(' | ');
      if (act.action === 'click') { await loc.click({ timeout: 8000 }).catch(() => loc.evaluate((e) => (e as HTMLElement).click())).catch((e: Error) => { throw new Error(`Could not click "${c.text}" (${e.message.split('\n')[0]}). Before: ${trail()}`); }); done.push({ field: c.question.slice(0, 80) || c.text, value: `chose "${c.text}"` }); }
      else if (act.action === 'fill') { await loc.fill(act.value ?? '', { timeout: 10_000 }); done.push({ field: c.question.slice(0, 80) || c.text, value: act.value ?? '' }); }
      else if (act.action === 'upload') {
        const f = ctx.files.find((x) => x.name === act.file) ?? (ctx.files.length === 1 ? ctx.files[0] : undefined);
        if (!f) throw new Error(`File "${act.file ?? ''}" is not one of the client's files`);
        if (f.size > MAX_FILE) throw new Error(`${f.name} is over 9 MB`);
        await this.upload(page, loc, c, { name: f.name, mimeType: f.mimeType, buffer: f.fileKey ? await this.storage.get(f.fileKey) : await placeholderPdf() });
        await page.waitForTimeout(4000);
        done.push({ field: c.question.slice(0, 80) || c.text, value: `uploaded ${f.name}` });
      } else if (act.action === 'apply') {
        if (c.disabled) throw new Error('Apply is still disabled: a required item is empty; check the screenshot');
        await snap('Form filled');
        if (!submit) return { done };
        await loc.click({ timeout: 15_000 });
        await page.waitForTimeout(7000);
        await snap('After Apply');
        const text = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
        const requestId = /Request Id\s*(\d{5,})/i.exec(text)?.[1];
        if (!requestId) throw new Error('Applied, but Flipkart\'s request ID was not found; check the screenshot');
        if (/draft/i.test(/Approval Status\s*(\w+)/i.exec(text)?.[1] ?? '')) throw new Error(`Request ${requestId} is still a Draft after Apply; check the screenshot`);
        return { done, requestId };
      }
      await page.waitForTimeout(1500);
      if (turn % 4 === 3) await snap(`After step ${turn + 1}`);
    }
    throw new Error(`Form not finished after ${MAX_TURNS} steps. Last steps: ${done.slice(-6).map((d) => `${d.field.slice(0, 40)} = ${d.value}`).join(' | ')}`.slice(0, 600));
  }

  /** A real file input gets the file directly; an "Upload" button opens a file chooser. */
  private async upload(page: Page, loc: Locator, c: Control, file: { name: string; mimeType: string; buffer: Buffer }) {
    if (c.type === 'file') { await loc.setInputFiles(file, { timeout: 15_000 }); return; }
    const chooser = page.waitForEvent('filechooser', { timeout: 10_000 });
    await loc.click({ timeout: 10_000 });
    const fc = await chooser.catch(() => null);
    if (fc) { await fc.setFiles(file); return; }
    // No chooser: the nearest file input after the button.
    await loc.locator('xpath=following::input[@type="file"][1]').setInputFiles(file, { timeout: 10_000 });
  }

  private async decide(ctx: Ctx, screen: string, controls: Control[], done: { field: string; value: string }[]): Promise<Act> {
    const system = [
      'You fill ONE Flipkart Seller Hub approval form (brand or category approval) for SOLLUNA, an agency acting for the seller. Each turn you get the form text, its numbered controls and what was done so far.',
      'Reply ONLY with JSON: {"action":"click|fill|upload|apply|stop","index":<control number>,"value":"text for fill","file":"exact client file name for upload","reason":"max 8 words, no quotes","needs_from_client":"with stop only: the exact item Flipkart asks that the client has not given, as a short question"}.',
      'One action per turn. Answer every question ONLY from CLIENT ANSWERS. Never assume a Yes/No answer, a licence number or a document: if a required item has no client answer or matching file, stop with needs_from_client. Choose radio options by clicking the option of the right question. For a dropdown, click it, then click the option on the next turn. Upload a client file only where it fits what that upload asks (by its name and the client answers); never upload the same file twice to one item unless the client said so.',
      'Skip items already done (see DONE and checked/value). Never click anything about bank, payment, settlement, payout or account settings. When every required item is done, use "apply" with the index of the form\'s Apply button.',
    ].join('\n');
    const user = `BRAND: ${ctx.brand || '—'}\nFSN: ${ctx.fsn}\nWHAT THE FORM ASKS (read earlier): ${ctx.form || '—'}\n\nCLIENT ANSWERS\n${ctx.answers || '—'}\n\nCLIENT FILES\n${ctx.files.map((f) => `- ${f.name}`).join('\n') || '—'}\n\nDONE\n${done.map((d) => `${d.field}: ${d.value}`).join('\n').slice(-2500) || '—'}\n\nFORM TEXT\n${screen}\n\nCONTROLS\n${this.list(controls)}`;
    const j = await this.haiku<Act>(ctx.orgId, system, user, 'brand approval form step', 500);
    if (!['click', 'fill', 'upload', 'apply', 'stop'].includes(j.action)) return { action: 'stop', reason: `unknown action ${String(j.action)}` };
    return j;
  }

  private list(controls: Control[]) {
    return controls.map((x) => `${x.i}. <${x.tag}${x.type ? ` ${x.type}` : ''}> "${x.text}"${x.checked ? ' [checked]' : ''}${x.value && x.type !== 'radio' && x.type !== 'checkbox' ? ` [value: ${x.value}]` : ''}${x.disabled ? ' [disabled]' : ''}${x.hidden ? ' [hidden file input]' : ''}${x.question ? ` — in: ${x.question.slice(0, 140)}` : ''}`).join('\n').slice(0, 9000);
  }

  private async haiku<T>(orgId: string, system: string, user: string, note: string, maxTokens: number): Promise<T> {
    let last = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const content = attempt ? `${user}\n\nYour previous reply was not valid JSON. Reply with ONE JSON object only, no other text.` : user;
      const res = await new Anthropic().messages.create({ model: AGENT_MODEL, max_tokens: maxTokens + 4000 /* room for thinking */, output_config: { effort: 'low' }, system, messages: [{ role: 'user', content }] });
      const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('').trim();
      const cost = res.usage.input_tokens * PRICE.input + res.usage.output_tokens * PRICE.output;
      await this.db.agentRun.create({ data: { organizationId: orgId, status: 'DONE', model: AGENT_MODEL, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens, costMicroUsd: Math.round(cost), note, finishedAt: new Date(), trace: { kind: 'flipkart_approval', answer: text.slice(0, 800) } } }).catch(() => undefined);
      last = `${text}`.trim() || `(empty reply, stop_reason ${res.stop_reason}, output tokens ${res.usage.output_tokens})`;
      const a = text.indexOf('{'); const b = text.lastIndexOf('}');
      if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)) as T; } catch { /* lenient below */ } }
      // Lenient: an unescaped quote inside "reason" breaks JSON; pick the simple keys one by one.
      const str = (k: string) => new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(text)?.[1];
      const action = str('action');
      if (action) {
        const index = /"index"\s*:\s*(\d+)/.exec(text)?.[1];
        return { action, index: index ? Number(index) : undefined, value: str('value'), file: str('file'), needs_from_client: str('needs_from_client'), reason: str('reason') } as unknown as T;
      }
    }
    throw new Error(`Haiku reply was not JSON (${note}): ${last.slice(0, 200)}`);
  }

  // ───────────────────────── helpers ─────────────────────────

  private async clientFiles(orgId: string, since: Date): Promise<ClientFile[]> {
    const users = (await this.db.user.findMany({ where: { organizationId: orgId }, select: { id: true } })).map((u) => u.id);
    const docs = await this.db.document.findMany({ where: { organizationId: orgId, deletedAt: null, createdAt: { gte: new Date(since.getTime() - 30 * 60_000) }, uploadedById: { in: users } }, orderBy: { createdAt: 'asc' }, take: 10 });
    return docs.map((d) => ({ id: d.id, name: d.fileName, mimeType: d.mimeType, fileKey: d.fileKey, size: d.sizeBytes ?? 0 }));
  }

  private newRun(orgId: string, fsn: string, title: string, values: Record<string, unknown>) {
    return this.db.portalRun.create({ data: { organizationId: orgId, kind: 'FLIPKART_BRAND_APPROVAL', status: 'RUNNING', input: { mp: 'FLIPKART', sku: '', title, fsn, values } as Prisma.InputJsonValue } });
  }

  /** Back to the client step: the manager asks for exactly what Flipkart still needs; pipeline_next applies again. */
  private async askClient(orgId: string, pipelineRunId: string, need: string) {
    const pr = await this.db.pipelineRun.findUnique({ where: { id: pipelineRunId } });
    if (!pr) return;
    await this.db.pipelineRun.update({ where: { id: pr.id }, data: { stepIndex: 2, status: 'ACTIVE', data: { ...(pr.data as object), approval_needs: need, requirements_ok: '' } } });
    for (const l of this.pipelines.clientTurnListeners) await l(orgId, `Flipkart's approval form still needs: ${need}. Ask the client for exactly this (one short question; files are uploaded here in chat). Add the answer to approval_answers, save requirements_ok = yes and call pipeline_next; SOLLUNA then applies again. Never invent it.`).catch(() => undefined);
  }

  private async failed(runId: string, orgId: string, shots: Shots, e: unknown, title: string) {
    const msg = (e as Error).message.split('\n')[0].slice(0, 400);
    await this.db.portalRun.update({ where: { id: runId }, data: { status: 'FAILED', error: msg, shots: shots as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
    await this.dispatch.notifyStaff({ roles: ['OPERATIONS_MANAGER'], organizationId: orgId, type: 'pipeline.team_step', title, body: `${msg}. Please do this step by hand (client's chat → Pipelines); screenshots in Admin → Portal bot.` });
  }
}

/** One-page placeholder PDF for dry runs (never submitted). */
async function placeholderPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const pg = doc.addPage([595, 842]);
  pg.drawText('SOLLUNA dry run - not a real document', { x: 60, y: 760, size: 16, font: await doc.embedFont(StandardFonts.Helvetica) });
  return Buffer.from(await doc.save());
}
