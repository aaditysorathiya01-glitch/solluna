import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { StorageService } from '../documents/storage.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { PortalBotService } from './portal-bot.service';
import { FlipkartReportsService } from './flipkart-reports.service';
import { readXlsx } from '../reports/xlsx';
import { writeXlsx } from '../reports/xlsx-writer';

/**
 * Flipkart ads spend (owner, 11 Dec 2026): Ads → Reports → Other Reports → PLA + Consolidated FSN Report → date → Download.
 * Flipkart gives at most one month per file, so a range is fetched month by month. The Download button posts the date
 * range to fed-ads/download/table and the CSV comes straight back (no waiting), so the bot makes the same call per month.
 *
 * Reconciliation (owner, 11 Dec 2026): ads spend per campaign (ads reports) against the Ads sheet of the Settled
 * Transactions reports (redeem = spent from the ads wallet, topup = money taken from the payout into the wallet).
 * Both are skills of every manager, from the owner chat.
 */
const PAGE = 'https://seller.flipkart.com/index.html#dashboard/ads/reports/others';
const KIND = 'FLIPKART_ADS_REPORT';
const SETTLEMENT_KIND = 'FLIPKART_SETTLEMENT_REPORT';
const SETTLEMENT_FROM = '2026-07';
const RE_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
type Range = { from_month?: string; to_month?: string };

const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const lastDay = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);
function monthsOf(r: Range): string[] | string {
  if (!RE_MONTH.test(r.from_month ?? '') || !RE_MONTH.test(r.to_month ?? '')) return 'Need from_month and to_month as YYYY-MM.';
  const out: string[] = [];
  for (let m = r.from_month as string; m <= (r.to_month as string) && m <= istToday().slice(0, 7); ) {
    out.push(m);
    m = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 1)).toISOString().slice(0, 7);
  }
  if (!out.length) return 'That range has no month up to today.';
  if (out.length > 12) return 'At most 12 months per request; split it in two.';
  return out;
}
/** Whole month, or up to yesterday for the running month. */
function spanOf(m: string) {
  const today = istToday();
  const last = lastDay(m);
  const y = new Date(Date.now() + 330 * 60_000 - 86_400_000).toISOString().slice(0, 10);
  return { from: `${m}-01`, to: last < today ? last : y, complete: last < today };
}

function csvRows(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; continue; }
    if (c === '"') q = true; else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
/** Ads CSV: two "Start Time / End Time" lines, then a header with Campaign ID … Ad Spend. */
export function parseAdsCsv(buf: Buffer) {
  const rows = csvRows(buf.toString('utf8').replace(/^﻿/, ''));
  const h = rows.findIndex((r) => r.includes('Campaign ID') && r.includes('Ad Spend'));
  if (h < 0) throw new Error('Not a Flipkart ads report (no Campaign ID / Ad Spend header)');
  const col = (n: string) => rows[h].indexOf(n);
  const [ci, cn, sp, rv] = [col('Campaign ID'), col('Campaign Name'), col('Ad Spend'), col('Total Revenue (Rs.)')];
  return rows.slice(h + 1).filter((r) => r[ci]).map((r) => ({ campaign: r[ci], name: r[cn] ?? '', spend: Number(r[sp]) || 0, revenue: Number(r[rv]) || 0 }));
}
/** Settled Transactions → Ads sheet: redeem / topup lines with the wallet columns. */
export function parseSettlementAds(buf: Buffer) {
  const wb = readXlsx(buf);
  const sheet = wb.Ads ?? [];
  const h = sheet.findIndex((r) => r.some((c) => String(c ?? '').startsWith('Campaign / Transaction ID')));
  if (h < 0) return [];
  const head = sheet[h].map((c) => String(c ?? '').trim());
  const at = (p: RegExp) => head.findIndex((c) => p.test(c));
  const [date, settled, id, redeem, reversal, topup, refund, gst] = [at(/^Payment Date/), at(/^Settlement Value/), at(/^Campaign \/ Transaction ID/), at(/^Wallet Redeem \(/), at(/^Wallet Redeem Reversal/), at(/^Wallet Topup/), at(/^Wallet Refund/), at(/^GST on Ads/)];
  const n = (v: unknown) => Number(v) || 0;
  return sheet.slice(h + 1).filter((r) => r[id]).map((r) => {
    const type = String(r.find((c) => /^(redeem|topup|refund|withdraw\w*)$/i.test(String(c ?? ''))) ?? '').toLowerCase();
    return { date: String(r[date] ?? '').slice(0, 10), id: String(r[id]), type, settled: n(r[settled]), redeem: -n(r[redeem]), reversal: n(r[reversal]), topup: -n(r[topup]), refund: n(r[refund]), gst: -n(r[gst]) };
  });
}

/** Flipkart commission invoice (Payments → Invoices → Commission invoice transactions): ads "Wallet Redeem" lines per campaign. */
export function parseCommissionInvoiceAds(buf: Buffer) {
  const sheet = readXlsx(buf)['Commission Invoice Transactions'];
  if (!sheet?.length) return null;
  const h = sheet[0].map((c) => String(c ?? '').trim());
  const [svc, id, amt] = [h.indexOf('Service Type'), h.findIndex((c) => c.startsWith('Order Item ID/')), h.indexOf('Total Fee Amount(Rs.)')];
  const tax = ['CGST Amount', 'SGST/UTGST Amount', 'IGST Amount'].map((c) => h.indexOf(c));
  if (svc < 0 || id < 0 || amt < 0) return null;
  return sheet.slice(1).filter((r) => String(r[svc] ?? '') === 'Ads').map((r) => ({ id: String(r[id]), amount: -Number(r[amt] || 0), gst: -tax.reduce((t, i) => t + (i >= 0 ? Number(r[i] || 0) : 0), 0) }));
}

@Injectable()
export class FlipkartAdsService implements OnModuleInit {
  private readonly log = new Logger('FlipkartAdsBot');

  constructor(
    private readonly db: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly bot: PortalBotService,
    private readonly agent: ManagerAgentService,
    private readonly reports: FlipkartReportsService,
  ) {}

  onModuleInit() {
    this.agent.ownerActions.set('flipkart_ads_spend', (orgId, input) => this.startSpend(orgId, input as Range));
    this.agent.ownerActions.set('flipkart_ads_reconcile', (orgId, input) => this.startReconcile(orgId, input as Range));
    this.agent.ownerActions.set('after_adsrecon', (orgId, arg) => this.reconcile(orgId, String(arg)).then(() => 'done'));
  }

  // ───────── Ads spend download ─────────

  async startSpend(orgId: string, r: Range): Promise<string> {
    const months = monthsOf(r);
    if (typeof months === 'string') return months;
    if (!(await this.hasFlipkart(orgId))) return 'This client has no Flipkart seller account saved yet (connected, or with a store name).';
    void this.spend(orgId, months).then((ids) => this.post(orgId, `Flipkart ads spend reports: ${ids.length} file(s), one per month.`, ids))
      .catch((e) => this.alert(orgId, `Ads spend download failed: ${(e as Error).message.split('\n')[0].slice(0, 300)}`));
    return `Downloading the Flipkart ads spend report (PLA, Consolidated FSN) for ${months[0]} to ${months[months.length - 1]}, one file per month. It takes about a minute; the files come in this chat.`;
  }

  /** The ads CSV of each month (stored ones reused for finished months); returns their document ids, in month order. */
  async spend(orgId: string, months: string[]): Promise<string[]> {
    const have = new Map<string, string>();
    const todo: string[] = [];
    for (const m of months) {
      const s = spanOf(m);
      const d = s.complete ? await this.db.document.findFirst({ where: { organizationId: orgId, kind: KIND, title: `Flipkart ads spend ${s.from} to ${s.to}`, deletedAt: null }, orderBy: { createdAt: 'desc' }, select: { id: true } }) : null;
      if (d) have.set(m, d.id); else todo.push(m);
    }
    if (todo.length) {
      const opened = await this.bot.openPage('ops-flipkart', orgId, 'ADS');
      try {
        const page = () => opened.holder.page;
        await this.bot.flipkartLogin(page(), orgId);
        const sellerId = await this.adsSellerId(page());
        for (const m of todo) {
          const s = spanOf(m);
          const buf = await this.download(page(), sellerId, s.from, s.to);
          have.set(m, await this.save(orgId, s.from, s.to, buf));
        }
      } finally { await opened.close(); }
    }
    return months.map((m) => have.get(m)).filter((x): x is string => Boolean(x));
  }

  /** The ads seller id the page itself sends (fed-ads/navbar/seller?sellerId=…). */
  private async adsSellerId(page: Page) {
    // The ads app sends it in its first calls (navbar ?sellerId=…, GraphQL baAccountId); a reload makes sure they are sent.
    let id: string | null = null;
    const look = (q: import('playwright-core').Request) => {
      if (id) return;
      const u = q.url();
      if (/fed-ads\/navbar\/seller\?/.test(u)) id = new URL(u).searchParams.get('sellerId');
      else if (/fed-ads\/api/.test(u)) id = /"baAccountId":"([0-9a-z]+)"/.exec(q.postData() ?? '')?.[1] ?? null;
    };
    page.on('request', look);
    try {
      await page.goto(PAGE, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      for (let i = 0; i < 15 && !id; i++) await page.waitForTimeout(1000);
      if (!id) { await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }); for (let i = 0; i < 40 && !id; i++) await page.waitForTimeout(1000); }
    } finally { page.off('request', look); }
    if (!id) throw new Error('Could not read the Flipkart ads account of this seller');
    await page.waitForTimeout(2000);
    return id as string;
  }

  /**
   * The page's own Download button (it carries Flipkart's session headers); its request is changed in flight to the month
   * wanted, so no calendar clicks. Refused if the page is not on PLA · Consolidated FSN Report.
   */
  private async download(page: Page, _sellerId: string, from: string, to: string): Promise<Buffer> {
    const URLRE = /\/fed-ads\/download\/table/;
    let wrong = '';
    await page.route(URLRE, async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}') as { reportId?: string; dateRange?: unknown };
      if (body.reportId !== 'sellerPlaConsolidatedFSNReport') { wrong = String(body.reportId); return route.abort(); }
      body.dateRange = { endDate: to, startDate: from };
      await route.continue({ postData: JSON.stringify(body) });
    });
    try {
      const resp = page.waitForResponse((r) => URLRE.test(r.url()), { timeout: 60_000 });
      const ok = await page.locator('[data-ftue-id="download-report"] button').first().evaluate((e) => { (e as HTMLElement).click(); return true; }).catch(() => false);
      if (!ok) throw new Error('Download button not found on Ads → Reports → Other Reports');
      const r = await resp.catch((e) => { throw new Error(wrong ? `The page is on report ${wrong}, not PLA · Consolidated FSN` : (e as Error).message); });
      const text = await r.text();
      if (r.status() !== 200 || !/^\uFEFF?Start Time/.test(text)) throw new Error(`Flipkart ads report ${from}..${to}: HTTP ${r.status()} ${text.slice(0, 120)}`);
      if (!text.includes(from)) throw new Error(`Flipkart returned another date range than ${from}..${to}`);
      await page.waitForTimeout(1500);
      return Buffer.from(text, 'utf8');
    } finally { await page.unroute(URLRE); }
  }

  private async save(orgId: string, from: string, to: string, buf: Buffer) {
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const doc = await this.db.$transaction(async (tx) => {
      const fileKey = await this.storage.put(buf, tx);
      return tx.document.create({ data: { organizationId: orgId, kind: KIND, title: `Flipkart ads spend ${from} to ${to}`, fileName: `flipkart-ads-spend-${from}-to-${to}.csv`, visibility: 'INTERNAL', fileKey, sha256, mimeType: 'text/csv', sizeBytes: buf.length, uploadedById: 'portal-bot', periodMonth: new Date(`${from.slice(0, 7)}-01T00:00:00Z`) } });
    });
    await this.audit.log({ action: 'document.upload', entity: 'Document', entityId: doc.id, organizationId: orgId, after: { kind: KIND, size: buf.length, sha256, by: 'portal-bot' } });
    return doc.id;
  }

  // ───────── Ads spend ↔ payment reconciliation ─────────

  async startReconcile(orgId: string, r: Range): Promise<string> {
    const months = monthsOf(r);
    if (typeof months === 'string') return months;
    if (!(await this.hasFlipkart(orgId))) return 'This client has no Flipkart seller account saved yet (connected, or with a store name).';
    const settle = months.filter((m) => m >= SETTLEMENT_FROM);
    const arg = `${months[0]}:${months[months.length - 1]}`;
    void (async () => {
      await this.spend(orgId, months);
      if (!settle.length) return this.reconcile(orgId, arg);
      // Settled Transactions (with the browser closed while Flipkart builds them); the reconciliation runs when they arrive.
      const msg = await this.reports.ownerFetch(orgId, { reports: ['SETTLEMENT'], from_month: settle[0], to_month: settle[settle.length - 1] }, `adsrecon:${arg}`);
      this.log.log(`recon ${orgId}: ${msg}`);
    })().catch((e) => this.alert(orgId, `Ads reconciliation failed: ${(e as Error).message.split('\n')[0].slice(0, 300)}`));
    return `Started: ads spend reports for ${months[0]} to ${months[months.length - 1]} (one per month) and the Settled Transactions reports${settle.length < months.length ? ` (Flipkart serves settlements only from ${SETTLEMENT_FROM})` : ''}. When both are in, the match (campaign by campaign) comes in this chat with an Excel file. Usually 5–10 minutes.`;
  }

  /** Compare and post. arg = "YYYY-MM:YYYY-MM". */
  async reconcile(orgId: string, arg: string) {
    const [from, to] = arg.split(':');
    const months = monthsOf({ from_month: from, to_month: to }) as string[];
    const adsDocs = await this.db.document.findMany({ where: { organizationId: orgId, kind: KIND, deletedAt: null, periodMonth: { gte: new Date(`${from}-01T00:00:00Z`), lte: new Date(`${to}-01T00:00:00Z`) } }, orderBy: { createdAt: 'desc' } });
    const setDocs = await this.db.document.findMany({ where: { organizationId: orgId, kind: SETTLEMENT_KIND, deletedAt: null, title: { startsWith: 'Flipkart Settled Transactions' } }, orderBy: { createdAt: 'desc' } });
    const pick = <T extends { title: string }>(docs: T[], m: string) => docs.find((d) => d.title.includes(` ${m}-01 to `));

    type Camp = { name: string; spend: number; revenue: number; redeem: number; gst: number; dates: Set<string> };
    const camps = new Map<string, Camp>();
    const camp = (id: string) => { let c = camps.get(id); if (!c) { c = { name: '', spend: 0, revenue: 0, redeem: 0, gst: 0, dates: new Set() }; camps.set(id, c); } return c; };
    // Commission invoices the owner attached in the owner chat (last 30 days): ads billed per campaign.
    const ownerMsgs = await this.db.ownerMessage.findMany({ where: { organizationId: orgId, sender: 'OWNER', createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) } }, select: { attachments: true } });
    const attIds = ownerMsgs.flatMap((m) => ((m.attachments as { id: string }[] | null) ?? []).map((a) => a.id));
    const invDocs = attIds.length ? await this.db.document.findMany({ where: { id: { in: attIds }, organizationId: orgId, deletedAt: null }, select: { fileKey: true, fileName: true } }) : [];
    const invoiced = new Map<string, number>(); let invGst = 0; const invFiles: string[] = [];
    for (const d of invDocs) {
      if (!/\.xlsx$/i.test(d.fileName)) continue;
      const lines = await this.storage.get(d.fileKey).then(parseCommissionInvoiceAds).catch(() => null);
      if (!lines) continue;
      invFiles.push(d.fileName);
      for (const x of lines) { invoiced.set(x.id, (invoiced.get(x.id) ?? 0) + x.amount); invGst += x.gst; }
    }
    let reversed = 0;
    const topupBy = new Map<string, number>();
    const monthly: { m: string; spend: number; redeem: number; gst: number; topup: number; refund: number; ads: boolean; settle: boolean }[] = [];
    const missing: string[] = [];
    for (const m of months) {
      const row = { m, spend: 0, redeem: 0, gst: 0, topup: 0, refund: 0, ads: false, settle: false };
      const a = pick(adsDocs, m);
      if (a) {
        row.ads = true;
        for (const x of parseAdsCsv(await this.storage.get(a.fileKey))) { const c = camp(x.campaign); c.name ||= x.name; c.spend += x.spend; c.revenue += x.revenue; row.spend += x.spend; }
      } else missing.push(`ads report ${m}`);
      const s = m >= SETTLEMENT_FROM ? pick(setDocs, m) : undefined;
      if (s) {
        row.settle = true;
        for (const x of parseSettlementAds(await this.storage.get(s.fileKey))) {
          if (x.type === 'redeem') { const c = camp(x.id); c.redeem += x.redeem; c.gst += x.gst; c.dates.add(x.date); row.redeem += x.redeem; row.gst += x.gst; reversed += x.reversal; }
          else if (x.type === 'topup') {
            row.topup += x.topup;
            // Topup IDs look like SPWT260719…ANPL: wallet entry date + kind (ANPL = ads now pay later, PC = other).
            const k = /^SPWT(\d\d)(\d\d)\d+([A-Z]+)$/.exec(x.id);
            const key = k ? `${k[3]} 20${k[1]}-${k[2]}` : 'other';
            topupBy.set(key, (topupBy.get(key) ?? 0) + x.topup);
          }
          else row.refund += x.refund + x.settled;
        }
      } else if (m >= SETTLEMENT_FROM) missing.push(`settlement ${m}`);
      monthly.push(row);
    }
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const inr = (n: number) => `₹${r2(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const sum = (k: 'spend' | 'redeem' | 'gst' | 'topup') => monthly.reduce((t, x) => t + x[k], 0);
    const [spend, redeem, gst, topup] = [sum('spend'), sum('redeem'), sum('gst'), sum('topup')];
    const list = [...camps.entries()].map(([id, c]) => ({ id, ...c, diff: c.redeem - c.spend }));
    const exact = list.filter((c) => c.spend > 0 && Math.abs(c.diff) < 1);
    const noAds = list.filter((c) => c.spend === 0 && c.redeem > 0).sort((a, b) => b.redeem - a.redeem);
    const moreCut = list.filter((c) => c.spend > 0 && c.diff >= 1).sort((a, b) => b.diff - a.diff);
    const lessCut = list.filter((c) => c.redeem >= 0 && c.diff <= -1).sort((a, b) => a.diff - b.diff);
    const top = (xs: typeof list, f: (c: (typeof list)[number]) => string) => xs.slice(0, 3).map(f).join('; ');
    const invTotal = [...invoiced.values()].reduce((t, v) => t + v, 0);
    const invList = [...new Set([...invoiced.keys(), ...camps.keys()])].map((id) => ({ id, inv: invoiced.get(id) ?? 0, redeem: camps.get(id)?.redeem ?? 0, spend: camps.get(id)?.spend ?? 0, dates: [...(camps.get(id)?.dates ?? [])].sort() }));
    const invNoSpend = invList.filter((c) => c.inv > 0 && c.spend === 0).sort((a, b) => b.inv - a.inv);
    const cutNotBilled = invList.filter((c) => c.redeem - c.inv >= 1).sort((a, b) => (b.redeem - b.inv) - (a.redeem - a.inv));
    const invoiceLines = invFiles.length ? [
      `Invoices (${invFiles.length} commission invoice file(s) you attached): ads billed ${inr(invTotal)} + GST ${inr(invGst)}`,
      `Settlement cut vs billed in these invoices: ${inr(redeem)} vs ${inr(invTotal)} → ${inr(redeem - invTotal)} cut but not in these invoices (${cutNotBilled.length} campaigns). Biggest: ${cutNotBilled.slice(0, 3).map((c) => `${c.id} cut ${inr(c.redeem)}, billed ${inr(c.inv)} (${c.dates.join(', ')})`).join('; ')}`,
      `Billed vs ads spend: ${inr(invTotal)} vs ${inr(spend)} → ${inr(invTotal - spend)}`,
      invNoSpend.length ? `Billed with no ad spend: ${inr(invNoSpend.reduce((t, c) => t + c.inv, 0))}. Biggest: ${invNoSpend.slice(0, 3).map((c) => `${c.id} ${inr(c.inv)}`).join('; ')}` : '',
      'The invoices may not cover every month: if a cut line is missing from them, the invoice of that month is not attached yet.',
    ].filter(Boolean) : [];

    // Redeem lines reversed in the same settlement are wallet usage, not deductions: campaign 'cut' lists would mislead.
    const walletOnly = reversed > 0 && Math.abs(reversed - (redeem + gst)) <= Math.max(1, (redeem + gst) * 0.01);
    const lines = [
      `Ads spend vs payment, Flipkart ${months[0]} to ${months[months.length - 1]}`,
      ...(spend === 0 && redeem === 0 && topup === 0 && !missing.length ? ['No ads spend and no ads deductions in these months: nothing to match.'] : []),
      `Ads report spend (without GST): ${inr(spend)}`,
      `Settlement: spent from the ads wallet (redeem) ${inr(redeem)} + GST ${inr(gst)}; taken from payouts into the wallet (topup) ${inr(topup)}`,
      ...(walletOnly
        ? [`IMPORTANT: every redeem line is reversed in the same settlement (Wallet Redeem Reversal ${inr(reversed)}): redeem is spending from the wallet, NOT money taken from the payout. Never call the redeem total a deduction or ask for it back. Money actually taken from payouts = topups only (${inr(topup)}).`]
        : [`Mismatch (redeem − ads spend, without GST): ${inr(redeem - spend)}; with GST ${inr(redeem + gst - spend * 1.18)}`]),
      topupBy.size ? `Topups by wallet entry (kind and month the spend happened): ${[...topupBy.entries()].sort().map(([k, v]) => `${k} ${inr(v)}`).join('; ')}. ANPL months should equal Flipkart's own ANPL spend statement (Ads → Wallet → type ANPL); any non-ANPL topup needs its own explanation.` : '',
      `Cash view: topups ${inr(topup)} vs ads spend with GST ${inr(spend * 1.18)} → ${inr(topup - spend * 1.18)} ${topup >= spend * 1.18 ? 'more taken (sitting in the wallet or older spend)' : 'less taken (paid from the wallet balance)'}`,
      `Exact match: ${exact.length} campaigns, ${inr(exact.reduce((t, c) => t + c.spend, 0))}`,
      walletOnly ? 'Ads report spend is paid two ways: ANPL (taken later from payouts as topups) and the prepaid wallet balance. Only ANPL months can be checked against Flipkart\'s ANPL statement; spend above ANPL was paid from the wallet balance, so ask Flipkart for the full wallet statement (all types) instead of calling it a wrong cut.' : '',
      !walletOnly && noAds.length ? `Cut with no ad spend in these months: ${inr(noAds.reduce((t, c) => t + c.redeem, 0))} (${noAds.length} lines). Biggest: ${top(noAds, (c) => `${c.id} ${inr(c.redeem)} on ${[...c.dates].sort().join(', ')}`)}` : '',
      !walletOnly && moreCut.length ? `Cut more than spent: ${inr(moreCut.reduce((t, c) => t + c.diff, 0))} (${moreCut.length} campaigns). Biggest: ${top(moreCut, (c) => `${c.id} spent ${inr(c.spend)}, cut ${inr(c.redeem)}`)}` : '',
      !walletOnly && lessCut.length ? `Spent more than cut: ${inr(-lessCut.reduce((t, c) => t + c.diff, 0))} (${lessCut.length} campaigns). Biggest: ${top(lessCut, (c) => `${c.id} spent ${inr(c.spend)}, cut ${inr(c.redeem)}`)}` : '',
      ...(walletOnly ? invoiceLines.filter((l) => !/^Settlement cut vs billed/.test(l)) : invoiceLines),
      missing.length ? `Missing files: ${missing.join(', ')}.` : '',
      'Note: Flipkart cuts ads from the wallet on its own dates (often weeks later), so single months rarely match; spend from before this range can appear here. Wallet statement (Ads → Wallet) confirms the rest.',
    ].filter(Boolean);

    const xls = writeXlsx([
      { name: 'Summary', rows: [['Month', 'Ads report spend', 'Settlement redeem', 'GST on ads', 'Topup from payout', 'Ads file', 'Settlement file'], ...monthly.map((x) => [x.m, r2(x.spend), r2(x.redeem), r2(x.gst), r2(x.topup), x.ads ? 'yes' : 'no', x.settle ? 'yes' : x.m < SETTLEMENT_FROM ? 'not in Reports Centre' : 'no']), ['Total', r2(spend), r2(redeem), r2(gst), r2(topup)]], widths: [10, 18, 18, 14, 18, 10, 22], boldRows: [0, monthly.length + 1], moneyCols: [1, 2, 3, 4] },
      { name: 'Campaigns', rows: [['Campaign ID', 'Campaign name', 'Ads report spend', 'Settlement redeem', 'Difference (redeem − spend)', 'GST', 'Redeem dates', 'Result'], ...list.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff)).map((c) => [c.id, c.name, r2(c.spend), r2(c.redeem), r2(c.diff), r2(c.gst), [...c.dates].sort().join(', '), Math.abs(c.diff) < 1 ? 'match' : c.spend === 0 ? 'cut, no spend in range' : c.diff > 0 ? 'cut more than spent' : 'spent more than cut'])], widths: [18, 40, 16, 16, 20, 12, 30, 22], boldRows: [0], moneyCols: [2, 3, 4, 5] },
      ...(invFiles.length ? [{ name: 'Invoice match', rows: [['Campaign ID', 'Ads report spend', 'Settlement redeem', 'Billed in invoices', 'Cut − billed', 'Billed − spend', 'Redeem dates'], ...invList.sort((x, y) => Math.abs(y.redeem - y.inv) - Math.abs(x.redeem - x.inv)).map((c) => [c.id, r2(c.spend), r2(c.redeem), r2(c.inv), r2(c.redeem - c.inv), r2(c.inv - c.spend), c.dates.join(', ')]), ['Total', r2(spend), r2(redeem), r2(invTotal), r2(redeem - invTotal), r2(invTotal - spend), ''], ['Invoice files', invFiles.join(', ')]] }] : []),
    ]);
    const sha256 = createHash('sha256').update(xls).digest('hex');
    const doc = await this.db.$transaction(async (tx) => tx.document.create({ data: { organizationId: orgId, kind: 'REPORT', title: `Flipkart ads vs payment ${months[0]} to ${months[months.length - 1]}`, fileName: `flipkart-ads-vs-payment-${months[0]}-to-${months[months.length - 1]}.xlsx`, visibility: 'INTERNAL', fileKey: await this.storage.put(xls, tx), sha256, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', sizeBytes: xls.length, uploadedById: 'portal-bot' } }));
    await this.audit.log({ action: 'owner_chat.ads_reconciled', entity: 'Document', entityId: doc.id, organizationId: orgId, after: { months, spend: r2(spend), redeem: r2(redeem), topup: r2(topup) } });
    await this.post(orgId, lines.join('\n'), [doc.id]);
  }

  // ───────── helpers ─────────

  private async hasFlipkart(orgId: string) {
    return Boolean(await this.db.marketplaceAccount.findFirst({ where: { organizationId: orgId, marketplace: 'FLIPKART', OR: [{ status: 'CONNECTED' }, { storeName: { not: null } }] } }));
  }
  private async post(orgId: string, body: string, ids: string[]) {
    const docs = ids.length ? await this.db.document.findMany({ where: { id: { in: ids }, organizationId: orgId }, select: { id: true, fileName: true, mimeType: true } }) : [];
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', body, attachments: docs.length ? (docs as unknown as Prisma.InputJsonValue) : undefined } });
  }
  private async alert(orgId: string, body: string) {
    this.log.warn(`${orgId}: ${body}`);
    await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body } });
  }
}
