import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { skuBase } from '../portal/fk-listing-plan';
import { formFor, productRef, validateForm, type FormKind, type Marketplace } from '../../../../packages/catalog-forms/src';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { parse } from '../common/zod';
import { CatalogService } from '../catalog/catalog.service';
import type { AuthUser } from '../auth/auth.types';

const Target = { marketplace: z.enum(['FLIPKART', 'AMAZON']), kind: z.enum(['MAPPING', 'NEW_LISTING']) };
const SubmitSchema = z.object({ ...Target, data: z.record(z.string(), z.unknown()), saveTemplateAs: z.string().trim().min(2).max(60).optional() });
const TemplateSchema = z.object({ ...Target, name: z.string().trim().min(2).max(60), data: z.record(z.string(), z.unknown()) });
const MP = { FLIPKART: 'Flipkart', AMAZON: 'Amazon' } as const;

class FormInvalid extends BadRequestException {
  constructor(errors: Record<string, string>) { super({ statusCode: 400, message: 'Please fix the highlighted fields', fieldErrors: errors }); }
}

/** Listings & Mapping forms → orchestrator requests (catalog mapping / new listing quota), plus reusable templates. */
/** New-listing product name: the title if given, else brand + model (Flipkart model name / Amazon model number / product type). */
const productName = (d: Record<string, string | number>) => {
  if (d.productTitle) return String(d.productTitle);
  const model = d.modelName ?? d.modelNumber ?? d.productType;
  return d.brand && model ? `${d.brand} ${model}` : undefined;
};

@Injectable()
export class CatalogFormsService {
  /** Run after a form is submitted (wired by the manager agent). */
  readonly submittedListeners: ((e: { orgId: string; marketplace: 'FLIPKART' | 'AMAZON'; kind: 'MAPPING' | 'NEW_LISTING'; title: string; requestId: string; byStaff?: boolean }) => Promise<unknown>)[] = [];
  /** Run after the client answers "Information needed" on a new listing (the listing bot continues). */
  readonly infoListeners: ((runId: string) => Promise<unknown>)[] = [];
  constructor(private readonly db: PrismaService, private readonly catalog: CatalogService, private readonly audit: AuditService) {}

  /** Open questions of the listing bot for these requests (latest run waiting for the client). */
  private async infoNeeded(orgId: string, requestIds: string[]) {
    if (!requestIds.length) return new Map<string, { runId: string; questions: unknown[] }>();
    const runs = await this.db.portalRun.findMany({ where: { organizationId: orgId, requestId: { in: requestIds }, kind: 'FLIPKART_NEW_LISTING', status: 'NEEDS_INFO' }, orderBy: { createdAt: 'desc' }, select: { id: true, requestId: true, input: true } });
    const out = new Map<string, { runId: string; questions: unknown[] }>();
    for (const r of runs) if (!out.has(r.requestId!)) out.set(r.requestId!, { runId: r.id, questions: ((r.input as { questions?: unknown[] }).questions ?? []) });
    return out;
  }

  /** Client: answers to "Information needed" → the bot fills them in and continues. */
  async answerInfo(user: AuthUser, requestId: string, input: unknown) {
    const orgId = user.organizationId;
    if (!orgId) throw new BadRequestException('Only a client account can answer this');
    const run = await this.db.portalRun.findFirst({ where: { organizationId: orgId, requestId, kind: 'FLIPKART_NEW_LISTING', status: 'NEEDS_INFO' }, orderBy: { createdAt: 'desc' } });
    if (!run) throw new NotFoundException('Nothing is waiting for your answers on this request');
    await this.saveAnswers(run, (input as { answers?: unknown })?.answers, user);
    for (const l of this.infoListeners) await l(run.id).catch(() => undefined);
    return { ok: true, status: 'RUNNING' };
  }

  /** Checks answers against the open questions (Flipkart's options, numbers) and stores them on the run. */
  async saveAnswers(run: { id: string; organizationId: string; status: string; input: Prisma.JsonValue }, raw: unknown, user: AuthUser, partial = false) {
    // Staff may also re-run a READY draft (e.g. after a rule change); the client only answers NEEDS_INFO.
    if (run.status !== 'NEEDS_INFO' && !(partial && run.status === 'READY')) throw new BadRequestException('This listing is not waiting for information');
    const state = run.input as { questions?: { key: string; label: string; kind: string; options?: string[]; unitOptions?: string[]; required: boolean }[]; answers?: Record<string, { value: string; unit?: string }> };
    const given = parse(z.record(z.string(), z.object({ value: z.string().trim().max(5000), unit: z.string().max(40).optional() })), raw ?? {});
    const errors: Record<string, string> = {};
    const answers = { ...(state.answers ?? {}) };
    for (const q of state.questions ?? []) {
      const a = given[q.key];
      // An optional field left blank is remembered as blank, so it is not asked again.
      if (!a?.value) { if (q.required && !partial) errors[q.key] = `${q.label} is needed`; else if (!q.required && (!partial || a !== undefined)) answers[q.key] = { value: '' }; continue; }
      if (q.kind === 'number' && !Number.isFinite(Number(a.value))) { errors[q.key] = `${q.label}: enter a number`; continue; }
      if (q.kind === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(a.value)) { errors[q.key] = `${q.label}: choose a date`; continue; }
      if ((q.kind === 'single' || q.kind === 'multi') && q.options?.length) {
        const vals = q.kind === 'multi' ? a.value.split(/\s*,\s*/).filter(Boolean) : [a.value];
        if (vals.some((v) => !q.options!.includes(v))) { errors[q.key] = `${q.label}: choose from the list`; continue; }
      }
      if (a.unit && q.unitOptions?.length && !q.unitOptions.includes(a.unit)) { errors[q.key] = `${q.label}: choose a unit from the list`; continue; }
      answers[q.key] = { value: a.value, unit: a.unit };
    }
    if (Object.keys(errors).length) throw new FormInvalid(errors);
    await this.db.portalRun.update({ where: { id: run.id }, data: { status: 'RUNNING', error: 'Answers received; filling them in', input: { ...(run.input as object), answers } as Prisma.InputJsonValue } });
    await this.audit.log({ actor: user, action: 'catalog.info_answered', entity: 'PortalRun', entityId: run.id, organizationId: run.organizationId, after: { fields: Object.keys(given).length } });
  }

  async list(user: AuthUser) {
    const orgId = user.organizationId!;
    const [forms, templates] = await Promise.all([
      this.db.catalogForm.findMany({ where: { organizationId: orgId }, orderBy: { createdAt: 'desc' }, take: 50 }),
      this.db.catalogTemplate.findMany({ where: { organizationId: orgId }, orderBy: { name: 'asc' } }),
    ]);
    const reqs = await this.db.serviceRequest.findMany({ where: { id: { in: forms.map((f) => f.requestId).filter((x): x is string => Boolean(x)) } }, select: { id: true, status: true, entitlement: true, details: true } });
    const byId = new Map(reqs.map((r) => [r.id, r]));
    const info = await this.infoNeeded(orgId, reqs.map((r) => r.id));
    return {
      submissions: forms.map((f) => ({ id: f.id, marketplace: f.marketplace, kind: f.kind, title: f.title, createdAt: f.createdAt, requestId: f.requestId, infoNeeded: info.get(f.requestId ?? '') ?? null, status: byId.get(f.requestId ?? '')?.status ?? null, entitlement: byId.get(f.requestId ?? '')?.entitlement ?? null, problem: byId.get(f.requestId ?? '')?.status === 'BLOCKED' ? ((byId.get(f.requestId ?? '')?.details as { lastError?: string } | null)?.lastError ?? null) : null })),
      templates: templates.map((t) => ({ id: t.id, marketplace: t.marketplace, kind: t.kind, name: t.name, data: t.data, updatedAt: t.updatedAt })),
    };
  }

  async submit(user: AuthUser, input: unknown, extraDetails?: Record<string, unknown>) {
    const d = parse(SubmitSchema, input);
    const def = formFor(d.marketplace as Marketplace, d.kind as FormKind);
    if (d.marketplace === 'FLIPKART' && d.kind === 'NEW_LISTING' && !String((d.data as Record<string, unknown>).sellerSku ?? '').trim() && user.organizationId) {
      const s = await this.autoSku(user.organizationId, d.data as Record<string, unknown>);
      if (s) (d.data as Record<string, unknown>).sellerSku = s;
    }
    const { data, errors } = validateForm(def, d.data);
    await this.checkImages(user, def, data, errors);
    if (Object.keys(errors).length) throw new FormInvalid(errors);
    const label = String(productName(data) ?? data.productName ?? data.productRef ?? data.productLink ?? data.sellerSku).slice(0, 80);
    const title = `${MP[d.marketplace]} ${d.kind === 'MAPPING' ? 'mapping' : 'new listing'}: ${label} (SKU ${data.sellerSku})`;
    // Reuse the catalog workflow so the manager's tools (mapping confidence, listing lifecycle, quota) work unchanged.
    let requestId: string;
    if (d.kind === 'MAPPING') {
      const r = await this.catalog.submitMapping(user, { marketplace: d.marketplace, items: [{ identifier: productRef(d.marketplace, String(data.productLink))?.id ?? String(data.productLink).slice(0, 2000), sellerSku: String(data.sellerSku), productName: data.productName ? String(data.productName) : undefined }] });
      requestId = r.requestId;
    } else {
      const orgId = user.organizationId!;
      const gst = /^GST_(\d+)$/.exec(String(data.taxCode ?? ''))?.[1];
      const product = {
        name: String(productName(data)), brand: String(data.brand), category: String(data.category ?? data.vertical ?? data.productType), sku: String(data.sellerSku), hsn: String(data.hsn),
        gstRate: gst ? Number(gst) : undefined, mrp: Number(data.mrp), sellingPrice: Number(data.sellingPrice),
        specs: [data.productDescription, data.keyFeatures, data.itemHighlight, data.specialFeatures, data.description, data.usageInstructions].filter(Boolean).join('\n\n').slice(0, 5000), variations: data.variants ? String(data.variants) : undefined,
      };
      const existing = await this.db.product.findFirst({ where: { organizationId: orgId, sku: product.sku } });
      const productId = existing ? (await this.catalog.updateProduct(user, existing.id, product)).id : (await this.catalog.createProduct(user, product)).id;
      const r = (await this.catalog.submitListing(user, { productId, marketplaces: [d.marketplace], notes: `Submitted with the ${MP[d.marketplace]} new listing form` })).results[0];
      if (!r.requestId) throw new ConflictException(`A ${MP[d.marketplace]} listing for SKU ${product.sku} is already in progress`);
      requestId = r.requestId;
    }
    const req = await this.db.serviceRequest.findUniqueOrThrow({ where: { id: requestId } });
    await this.db.serviceRequest.update({ where: { id: requestId }, data: { title, details: { ...(req.details as object), ...(extraDetails ?? {}), form: `${d.marketplace}_${d.kind}`, fields: data } as Prisma.InputJsonValue } });
    const request = { id: req.id, status: req.status, entitlement: req.entitlement };
    const form = await this.db.catalogForm.create({ data: { organizationId: user.organizationId!, marketplace: d.marketplace, kind: d.kind, title, data: data as Prisma.InputJsonValue, requestId, createdById: user.id } });
    await this.audit.log({ actor: user, action: 'catalog.form_submitted', entity: 'CatalogForm', entityId: form.id, after: { marketplace: d.marketplace, kind: d.kind, requestId: request.id } });
    const template = d.saveTemplateAs ? await this.saveTemplate(user, { marketplace: d.marketplace, kind: d.kind, name: d.saveTemplateAs, data: d.data }) : null;
    // The client's manager takes it from here: task assigned, pipeline moved to the team step, chat acknowledgement.
    for (const l of this.submittedListeners) await l({ orgId: user.organizationId!, marketplace: d.marketplace, kind: d.kind, title, requestId, byStaff: user.type !== 'CUSTOMER' }).catch(() => undefined);
    return { id: form.id, request, template };
  }

  /** The fields of a form as plain text, for the manager (owner chat) to know what to collect. */
  static formText(mp: Marketplace, kind: FormKind) {
    return formFor(mp, kind).sections.map((sec) => `${sec.title}:\n` + sec.fields.map((f) => `- ${f.key} (${f.label}; ${f.type}${f.required ? ', REQUIRED' : ''}${f.options ? `; one of: ${f.options.join(' | ')}` : ''}${f.unit ? `; unit ${f.unit}` : ''}${f.blankAs !== undefined ? `; blank = ${f.blankAs}` : ''}${f.autoSku ? '; blank = SOLLUNA makes a SKU' : ''}${f.type === 'images' ? `; ${f.minItems ?? 1}-${f.maxItems ?? 5} photos` : ''})`).join('\n')).join('\n');
  }

  /**
   * Owner, 14 Dec 2026: the owner gives the product details in the private manager chat and the manager fills the
   * client's form. Same validation, quota and pipeline as the client's own submit; the actor is the staff member.
   */
  async submitForClient(staffId: string, orgId: string, marketplace: Marketplace, kind: FormKind, data: Record<string, unknown>, imageIds: string[], extraDetails?: Record<string, unknown>) {
    const staff = await this.db.user.findUnique({ where: { id: staffId } });
    if (!staff || staff.type === 'CUSTOMER') throw new BadRequestException('Only SOLLUNA staff can fill a form for a client');
    const actor: AuthUser = { id: staff.id, type: staff.type, staffRole: staff.staffRole, organizationId: orgId, email: staff.email, name: staff.name };
    const def = formFor(marketplace, kind);
    const imgField = def.sections.flatMap((x) => x.fields).find((f) => f.type === 'images');
    if (imgField && imageIds.length) {
      const ok = await this.db.document.findMany({ where: { id: { in: imageIds }, organizationId: orgId, deletedAt: null, mimeType: { startsWith: 'image/' } }, select: { id: true } });
      await this.db.document.updateMany({ where: { id: { in: ok.map((x) => x.id) } }, data: { kind: 'LISTING_ASSETS' } });
      data[imgField.key] = imageIds.filter((id) => ok.some((x) => x.id === id)).slice(0, imgField.maxItems ?? 5).join(',');
    }
    try {
      const r = await this.submit(actor, { marketplace, kind, data }, extraDetails);
      return { ok: true as const, requestId: r.request.id, status: r.request.status, entitlement: r.request.entitlement };
    } catch (e) {
      const body = (e as { getResponse?: () => unknown }).getResponse?.() as { fieldErrors?: Record<string, string>; message?: unknown } | undefined;
      if (body?.fieldErrors) return { ok: false as const, fieldErrors: body.fieldErrors };
      return { ok: false as const, error: (e as Error).message };
    }
  }

  /**
   * SKU rule (owner, 14 Dec 2026): BRAND SIZE QTYxPACKS - N, e.g. "KOTONS XXL 40X1 - 4". N never repeats for the same
   * base; it starts after this client's existing SKUs with that base, or at `start` (listings made before SOLLUNA).
   */
  async nextSku(orgId: string, base: string, start = 1, exclude: string[] = []) {
    const b = base.replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 50);
    const esc = b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s*');
    const re = new RegExp(`^${esc}\\s*-\\s*(\\d+)$`, 'i');
    const used = [...(await this.knownSkus(orgId)), ...exclude].map((s) => Number(re.exec(s.trim())?.[1])).filter((n) => Number.isFinite(n));
    return `${b} - ${Math.max(start, used.length ? Math.max(...used) + 1 : 1)}`;
  }

  /** Every SKU this client is known to use: products, P&L lines, costs, stock mapping, forms and bot runs. */
  async knownSkus(orgId: string) {
    const w = { where: { organizationId: orgId }, select: { sku: true } } as const;
    const [p, l, c, m, r] = await Promise.all([
      this.db.product.findMany(w), this.db.skuMonthLine.findMany({ ...w, distinct: ['sku'] }), this.db.productCost.findMany({ ...w, distinct: ['sku'] }),
      this.db.skuItem.findMany(w), this.db.portalRun.findMany({ where: { organizationId: orgId, kind: { in: ['FLIPKART_NEW_LISTING', 'FLIPKART_MAPPING'] } }, select: { input: true }, take: 500, orderBy: { createdAt: 'desc' } }),
    ]);
    return [...new Set([...p, ...l, ...c, ...m].map((x): string | null | undefined => x.sku).concat(r.map((x) => (x.input as { sku?: string } | null)?.sku)).filter((s): s is string => Boolean(s)).map((s) => s.replace(/\s+/g, ' ').trim()))];
  }

  /** Owner, 15 Dec 2026: a blank Flipkart Seller SKU becomes BRAND SIZE QTYxPACKS - N (or the seller's own pattern). */
  async autoSku(orgId: string, data: Record<string, unknown>) {
    const known = await this.knownSkus(orgId);
    const title = String(data.productName ?? data.title ?? data.modelName ?? '');
    const details = [data.description, data.productDescription, data.keyFeatures, data.size, data.packOf, data.quantity].filter(Boolean).map(String).join('\n');
    const { base } = await skuBase({ title, brand: String(data.brand ?? ''), details }, known).catch(() => ({ base: '' }));
    return base ? this.nextSku(orgId, base) : null;
  }

  /**
   * Owner, 14 Dec 2026: "create this template" in the private chat saves the client's latest Flipkart new listing
   * (form + the answers the bot used) as a named template; the SKU is left out (every listing gets its own).
   */
  async templateFromLatest(staffId: string, orgId: string, name: string, overrides: Record<string, string> = {}) {
    const form = await this.db.catalogForm.findFirst({ where: { organizationId: orgId, marketplace: 'FLIPKART', kind: 'NEW_LISTING' }, orderBy: { createdAt: 'desc' } });
    if (!form) throw new NotFoundException('This client has no Flipkart new listing to copy yet');
    const run = await this.db.portalRun.findFirst({ where: { organizationId: orgId, requestId: form.requestId, kind: 'FLIPKART_NEW_LISTING' }, orderBy: { updatedAt: 'desc' } });
    const answers: Record<string, unknown> = { ...((run?.input as { answers?: Record<string, unknown> } | null)?.answers ?? {}) };
    const paste: Record<string, { value: string; unit?: string }> = { ...((run?.input as { finalValues?: Record<string, { value: string; unit?: string }> } | null)?.finalValues ?? {}) };
    // Owner corrections ("thickness 100 mm"): label → value, matched to the saved answer's field name.
    for (const [label, value] of Object.entries(overrides)) {
      const key = Object.keys(answers).find((k) => k.split(':').pop()!.trim().toLowerCase() === label.trim().toLowerCase());
      if (key) answers[key] = { value: String(value).replace(/\s*mm$/i, '').trim() };
      const pk = Object.keys(paste).find((k) => k.split(':').pop()!.trim().toLowerCase() === label.trim().toLowerCase());
      const fk = pk ?? Object.keys(answers).find((k) => k.split(':').pop()!.trim().toLowerCase() === label.trim().toLowerCase());
      if (fk) paste[fk] = { ...(paste[fk] ?? {}), value: String(value).replace(/\s*mm$/i, '').trim() };
    }
    const { sellerSku: _sku, ...data } = form.data as Record<string, unknown>;
    // The checked + researched keywords of that listing travel with the template: no new research per copy (owner).
    const pr = await this.db.pipelineRun.findFirst({ where: { organizationId: orgId, pipeline: 'NEW_LISTING', branch: 'FLIPKART_LISTING', createdAt: { lte: new Date(form.createdAt.getTime() + 60_000) } }, orderBy: { createdAt: 'desc' } });
    const kw = String((pr?.data as Record<string, string> | null)?.keywords ?? '');
    if (kw && !/^no keyword/i.test(kw)) data.searchKeywords = kw.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean).slice(0, 30).join('\n').slice(0, 2900);
    const nm = name.trim().slice(0, 60);
    const t = await this.db.catalogTemplate.upsert({
      where: { organizationId_marketplace_kind_name: { organizationId: orgId, marketplace: 'FLIPKART', kind: 'NEW_LISTING', name: nm } },
      create: { organizationId: orgId, marketplace: 'FLIPKART', kind: 'NEW_LISTING', name: nm, data: { ...data, __answers: answers, __paste: paste } as Prisma.InputJsonValue, createdById: staffId },
      update: { data: { ...data, __answers: answers, __paste: paste } as Prisma.InputJsonValue },
    });
    await this.audit.log({ action: 'catalog.template_saved', entity: 'CatalogTemplate', entityId: t.id, organizationId: orgId, after: { name: nm, fromForm: form.id, answers: Object.keys(answers).length } });
    return { name: nm, product: String(data.productTitle ?? ''), answers: Object.keys(answers).length, paste: Object.keys(paste).length };
  }

  /** Owner: "make 20 listings of this" → N new listings from a template, each with the next SKU number. */
  async listingsFromTemplate(staffId: string, orgId: string, name: string, count: number, skuBase: string, skuStart = 1) {
    const t = await this.db.catalogTemplate.findFirst({ where: { organizationId: orgId, marketplace: 'FLIPKART', kind: 'NEW_LISTING', name: { equals: name.trim(), mode: 'insensitive' } } })
      ?? await this.db.catalogTemplate.findFirst({ where: { organizationId: orgId, marketplace: 'FLIPKART', kind: 'NEW_LISTING', name: { contains: name.trim(), mode: 'insensitive' } }, orderBy: { updatedAt: 'desc' } });
    if (!t) throw new NotFoundException(`No Flipkart listing template named "${name}" for this client`);
    const { __answers, __paste, ...data } = t.data as Record<string, unknown>;
    const n = Math.max(1, Math.min(50, Math.floor(count)));
    const done: string[] = []; const failed: string[] = [];
    let start = skuStart;
    for (let i = 0; i < n; i++) {
      const sku = await this.nextSku(orgId, skuBase, start);
      start = Number(/ - (\d+)$/.exec(sku)?.[1] ?? start) + 1;
      const r = await this.submitForClient(staffId, orgId, 'FLIPKART', 'NEW_LISTING', { ...data, sellerSku: sku }, [], { fromTemplate: t.name, ...(__answers ? { seedAnswers: __answers } : {}), ...(__paste && Object.keys(__paste as object).length ? { pasteValues: __paste } : {}) });
      if (r.ok) done.push(sku);
      else { failed.push(`${sku}: ${'fieldErrors' in r && r.fieldErrors ? Object.values(r.fieldErrors).join('; ') : 'error' in r ? r.error : 'failed'}`); if (failed.length >= 2 && !done.length) break; }
    }
    await this.audit.log({ action: 'catalog.listings_from_template', entity: 'CatalogTemplate', entityId: t.id, organizationId: orgId, after: { asked: n, created: done.length, failed: failed.length } });
    return { template: t.name, created: done, failed };
  }

  /** Change the SKU of a submitted new listing before the bot has sent it to the marketplace. */
  async changeSku(orgId: string, requestId: string, sku: string) {
    const sent = await this.db.portalRun.count({ where: { organizationId: orgId, requestId, kind: 'FLIPKART_NEW_LISTING', status: { in: ['SUBMITTING', 'SUBMITTED', 'LIVE'] } } });
    if (sent) throw new ConflictException('The listing was already sent to Flipkart; its SKU cannot change here');
    const form = await this.db.catalogForm.findFirst({ where: { organizationId: orgId, requestId, kind: 'NEW_LISTING' }, orderBy: { createdAt: 'desc' } });
    if (!form) throw new NotFoundException('No new listing form for this request');
    const old = String((form.data as Record<string, unknown>).sellerSku ?? '');
    if (await this.db.product.findFirst({ where: { organizationId: orgId, sku } })) throw new ConflictException(`SKU ${sku} is already used by another product`);
    await this.db.catalogForm.update({ where: { id: form.id }, data: { data: { ...(form.data as object), sellerSku: sku } as Prisma.InputJsonValue, title: form.title.replace(old, sku) } });
    await this.db.product.updateMany({ where: { organizationId: orgId, sku: old }, data: { sku } });
    const req = await this.db.serviceRequest.findUnique({ where: { id: requestId } });
    if (req) { const det = req.details as Record<string, unknown>; await this.db.serviceRequest.update({ where: { id: requestId }, data: { title: req.title.replace(old, sku), details: { ...det, sku, fields: { ...((det.fields as object) ?? {}), sellerSku: sku } } as Prisma.InputJsonValue } }); }
    const tasks = await this.db.task.findMany({ where: { requestId, stepKey: 'listing_images' } });
    for (const t of tasks) await this.db.task.update({ where: { id: t.id }, data: { requiredInputs: { ...((t.requiredInputs as object) ?? {}), sku } as Prisma.InputJsonValue } });
    await this.audit.log({ action: 'catalog.sku_changed', entity: 'CatalogForm', entityId: form.id, organizationId: orgId, before: { sku: old }, after: { sku } });
    return { old, sku };
  }

  /** Image fields hold document ids: each must be this client's own uploaded image. */
  private async checkImages(user: AuthUser, def: ReturnType<typeof formFor>, data: Record<string, string | number>, errors: Record<string, string>) {
    for (const f of def.sections.flatMap((s) => s.fields).filter((x) => x.type === 'images')) {
      const ids = typeof data[f.key] === 'string' ? String(data[f.key]).split(',').filter(Boolean) : [];
      if (errors[f.key]) continue; // the form check already explained it (e.g. fewer photos than needed)
      if (!ids.length) { if (f.required) errors[f.key] = `${f.label}: upload at least ${f.minItems ?? 1} image${(f.minItems ?? 1) > 1 ? 's' : ''}`; continue; }
      const found = await this.db.document.count({ where: { id: { in: ids }, organizationId: user.organizationId!, deletedAt: null, kind: 'LISTING_ASSETS', mimeType: { startsWith: 'image/' } } });
      if (found !== ids.length) errors[f.key] = `${f.label}: some images are missing — upload them again`;
    }
  }

  /** Templates keep whatever was filled (partial is fine); saving under an existing name updates it. */
  async saveTemplate(user: AuthUser, input: unknown) {
    const d = parse(TemplateSchema, input);
    const { data, errors } = validateForm(formFor(d.marketplace as Marketplace, d.kind as FormKind), d.data, { partial: true });
    if (Object.keys(errors).length) throw new FormInvalid(errors);
    if (!Object.keys(data).length) throw new BadRequestException('Fill in at least one field before saving a template');
    const orgId = user.organizationId!;
    const t = await this.db.catalogTemplate.upsert({
      where: { organizationId_marketplace_kind_name: { organizationId: orgId, marketplace: d.marketplace, kind: d.kind, name: d.name } },
      create: { organizationId: orgId, marketplace: d.marketplace, kind: d.kind, name: d.name, data: data as Prisma.InputJsonValue, createdById: user.id },
      update: { data: data as Prisma.InputJsonValue },
    });
    return { id: t.id, marketplace: t.marketplace, kind: t.kind, name: t.name, data: t.data, updatedAt: t.updatedAt };
  }

  async deleteTemplate(user: AuthUser, id: string) {
    const r = await this.db.catalogTemplate.deleteMany({ where: { id, organizationId: user.organizationId! } });
    if (!r.count) throw new NotFoundException('Template not found');
    return { deleted: true };
  }
}
