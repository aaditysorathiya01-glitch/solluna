import { Controller, Get, Injectable, Logger, OnModuleInit, Param, Res } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { AccessService } from '../common/access.service';
import { PrismaService } from '../common/prisma.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { StorageService } from '../documents/storage.service';
import { StoredLine, parseSettlement } from './flipkart-orders-pl';
import { OrdersPlService } from './orders-pl.service';
import { DUE_DAYS, PaymentCheck, checkPayments, joinChecks, unpaidIds } from './payment-check';
import { plWindow } from './pl-window';
import { readXlsx } from './xlsx';
import { writeXlsx } from './xlsx-writer';

const MONTHS_BACK = 6;
interface Meta { settledThrough?: string | null; provisional?: unknown; payCheck?: { through: string; docs: string[]; paid: Record<string, number> } }
interface FinalMonth { id: string; period: string; documentIds: string[]; meta: Meta; settledThrough: string; unpaid: string[]; check: PaymentCheck }
const nextDay = (d: string) => new Date(Date.parse(d) + 86_400_000).toISOString().slice(0, 10);
const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const rs = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

/**
 * Payment check (28 Dec 2026): the final Flipkart P&L months of the last half year, checked order by order (payment-check.ts).
 * An order paid late is in a LATER month's settlement report, so those files are read too, in the background, and what they
 * paid is kept on the month (meta.payCheck). Saved reports only: no bot, no payments page is opened. The client sees
 * published months only. A new month with something to look at goes once to the owner's private chat.
 */
@Injectable()
export class PaymentCheckService implements OnModuleInit {
  private readonly log = new Logger('PaymentCheck');
  private readonly running = new Map<string, Promise<void>>();
  constructor(private readonly db: PrismaService, private readonly access: AccessService, private readonly storage: StorageService, private readonly pl: OrdersPlService, private readonly agent: ManagerAgentService) {}

  onModuleInit() {
    this.agent.ownerActions.set('payment_check', (orgId, input) => this.text(orgId, (input as { client?: boolean } | undefined)?.client === true));
    this.pl.finalListeners.push(async (orgId, period) => {
      await this.refresh(orgId);
      if (period !== plWindow().lastDue) return; // older months are history, not news
      const r = await this.result(orgId, false);
      if (r.due.count || r.fees.length) await this.db.ownerMessage.create({ data: { organizationId: orgId, sender: 'MANAGER', kind: 'alert', body: `Payment check (Flipkart)\n${this.lines(r).join('\n')}\nFull list: Reports → Payment check. Nothing was sent to Flipkart.` } });
    });
  }

  /** The newest final report of each month, oldest month first. The order lines are big: read and checked month by month, then dropped. */
  private async finals(orgId: string, publishedOnly: boolean): Promise<FinalMonth[]> {
    const since = new Date(); since.setUTCMonth(since.getUTCMonth() - MONTHS_BACK - 1, 1);
    const rows = await this.db.ordersPl.findMany({ where: { organizationId: orgId, marketplace: 'FLIPKART', status: 'DONE', periodMonth: { gte: since }, ...(publishedOnly ? { publishedAt: { not: null } } : {}) }, orderBy: { createdAt: 'desc' }, select: { id: true, periodMonth: true, documentIds: true, meta: true } });
    const out = new Map<string, Omit<FinalMonth, 'unpaid' | 'check'>>();
    for (const r of rows) {
      const meta = (r.meta ?? {}) as unknown as Meta, period = r.periodMonth.toISOString().slice(0, 7);
      if (meta.provisional || !meta.settledThrough || out.has(period)) continue;
      out.set(period, { id: r.id, period, documentIds: r.documentIds, meta, settledThrough: meta.settledThrough });
    }
    const months: FinalMonth[] = [];
    for (const m of [...out.values()].sort((a, b) => a.period.localeCompare(b.period)).slice(-MONTHS_BACK)) {
      const lines = ((await this.db.ordersPl.findUnique({ where: { id: m.id }, select: { lines: true } }))?.lines ?? []) as unknown as StoredLine[];
      months.push({ ...m, unpaid: unpaidIds(lines), check: checkPayments([{ period: m.period, lines, settledThrough: m.settledThrough, through: m.meta.payCheck?.through ?? m.settledThrough, paid: m.meta.payCheck?.paid ?? {} }]) });
    }
    return months;
  }

  /** Settlement files of later months that this month was not compared with yet. */
  private waiting(months: FinalMonth[], m: FinalMonth) {
    if (!m.unpaid.some((id) => !(id in (m.meta.payCheck?.paid ?? {})))) return [];
    const done = new Set([...m.documentIds, ...(m.meta.payCheck?.docs ?? [])]);
    return months.filter((x) => x.period > m.period).flatMap((x) => x.documentIds).filter((d) => !done.has(d));
  }

  /** One run per client at a time; a second caller waits for the same run. */
  refresh(orgId: string): Promise<void> {
    const now = this.running.get(orgId);
    if (now) return now;
    const p = this.compare(orgId).finally(() => this.running.delete(orgId));
    this.running.set(orgId, p);
    return p;
  }

  private async compare(orgId: string) {
    const months = await this.finals(orgId, false);
    const todo = months.map((m) => ({ m, docs: this.waiting(months, m) })).filter((x) => x.docs.length);
    if (!todo.length) return;
    const docs = await this.db.document.findMany({ where: { id: { in: [...new Set(todo.flatMap((x) => x.docs))] }, organizationId: orgId }, select: { id: true, kind: true, fileKey: true } });
    const state = todo.map(({ m, docs: ids }) => ({ m, ids, want: new Set(m.unpaid), paid: { ...(m.meta.payCheck?.paid ?? {}) }, spans: [] as { from: string; to: string }[] }));
    for (const d of docs.filter((x) => x.kind === 'FLIPKART_SETTLEMENT_REPORT')) { // one file in memory at a time
      const file = await this.storage.get(d.fileKey).then((b) => parseSettlement(readXlsx(b))).catch((e: Error) => { this.log.warn(`payment check ${orgId}: settlement file ${d.id} not read (${e.message.slice(0, 120)})`); return null; });
      if (!file) continue;
      for (const s of state) {
        if (!s.ids.includes(d.id)) continue;
        for (const id of s.want) if (file.byItem[id] && !(id in s.paid)) s.paid[id] = Math.round(file.byItem[id].bank * 100) / 100;
        if (file.from && file.to) s.spans.push({ from: file.from, to: file.to });
      }
    }
    for (const s of state) {
      // "Looked through until" moves on only over days the files really cover, without a gap.
      let through = s.m.meta.payCheck?.through ?? s.m.settledThrough;
      for (const x of s.spans.sort((a, b) => a.from.localeCompare(b.from))) if (x.from <= nextDay(through) && x.to > through) through = x.to;
      const payCheck = { through, docs: [...new Set([...(s.m.meta.payCheck?.docs ?? []), ...s.ids])], paid: s.paid };
      await this.db.ordersPl.update({ where: { id: s.m.id }, data: { meta: { ...s.m.meta, payCheck } as unknown as Prisma.InputJsonValue } });
    }
  }

  private async result(orgId: string, publishedOnly: boolean) {
    const months = await this.finals(orgId, publishedOnly);
    return { ...joinChecks(months.map((m) => m.check)), months: months.map((m) => ({ period: m.period, through: m.meta.payCheck?.through ?? m.settledThrough })), pending: months.some((m) => this.waiting(months, m).length > 0) };
  }

  async view(user: AuthUser, orgId: string) {
    await this.access.assertOrg(user, orgId);
    const r = await this.result(orgId, user.type === 'CUSTOMER');
    if (r.pending) void this.refresh(orgId).catch((e) => this.log.warn(`payment check ${orgId}: ${(e as Error).message}`)); // reads files: never inside the request
    return r;
  }

  private lines(r: Awaited<ReturnType<PaymentCheckService['result']>>) {
    const amount = r.due.amount ? `, about ${rs(r.due.amount)}${r.due.unpriced ? ` (${r.due.unpriced} not counted: no usual payout known)` : ''}` : '';
    const wait = r.unpaid.length - r.due.count;
    return [
      `Delivered, no payment found ${DUE_DAYS}+ days after the order: ${r.due.count}${amount}.`,
      ...(wait ? [`Newer delivered orders without a payment, may still come: ${wait}.`] : []),
      `Charged far more than usual for the same SKU: ${r.fees.length}${r.fees.length ? `, ${rs(r.feeExtra)} extra` : ''}. Can be a longer delivery distance or a wrong weight.`,
      `Money taken for cancelled orders: ${r.cuts.length}${r.cuts.length ? `, ${rs(r.cutTotal)}` : ''}.`,
    ];
  }

  async text(orgId: string, client: boolean): Promise<string> {
    const r = await this.result(orgId, client);
    if (!r.months.length) return 'No final Flipkart P&L month yet, so payments cannot be checked. A month is final after the 20th of the next month.';
    if (r.pending) void this.refresh(orgId).catch(() => undefined);
    const due = r.unpaid.filter((x) => x.due);
    const list = (title: string, rows: string[]) => (rows.length ? `\n${title}:\n${rows.slice(0, 10).map((x) => `- ${x}`).join('\n')}${rows.length > 10 ? `\n- and ${rows.length - 10} more in Reports → Payment check` : ''}` : '');
    return `Flipkart payment check, orders of ${r.months[0].period} to ${r.months.at(-1)!.period}, payments seen until ${day(r.months.map((m) => m.through).sort().at(-1)!)}.${r.pending ? ' Later settlement files are being compared now, so some of these may turn out to be paid.' : ''}\n${this.lines(r).join('\n')}`
      + list('No payment found', due.map((x) => `order ${x.orderId}, item ${x.id}, ${x.sku}, ${x.date}${x.expected === null ? '' : `, usually pays ${rs(x.expected)}`}`))
      + list('Charged more than usual', r.fees.map((x) => `order ${x.orderId}, item ${x.id}, ${x.sku}: ${rs(x.charged)}, usually ${rs(x.usual)}`))
      + '\nThis comes from Flipkart\'s own reports. It is a list to check, not proof of a mistake by Flipkart: say "no payment found", never "Flipkart owes". A Flipkart ticket can be raised with the order IDs when the client asks.';
  }

  async xlsx(user: AuthUser, orgId: string) {
    const r = await this.view(user, orgId);
    const until = r.months.map((m) => m.through).sort().at(-1) ?? '';
    return { fileName: `Flipkart-payment-check-${until || 'none'}.xlsx`, buf: writeXlsx([
      { name: 'No payment found', boldRows: [0], widths: [24, 24, 12, 30, 6, 12, 16, 22], moneyCols: [6], rows: [['Order ID', 'Order item ID', 'Order date', 'SKU', 'Qty', 'Days', 'Usual payout', 'Status'], ...r.unpaid.map((x) => [x.orderId, x.id, x.date, x.sku, x.qty, x.days, x.expected, x.due ? 'Check with Flipkart' : 'May still come'])] },
      { name: 'Charged more than usual', boldRows: [0], widths: [24, 24, 12, 30, 6, 14, 14, 14], moneyCols: [5, 6, 7], rows: [['Order ID', 'Order item ID', 'Order date', 'SKU', 'Qty', 'Charged', 'Usual', 'Extra'], ...r.fees.map((x) => [x.orderId, x.id, x.date, x.sku, x.qty, x.charged, x.usual, x.extra])] },
      { name: 'Cancelled orders', boldRows: [0], widths: [24, 24, 12, 30, 14], moneyCols: [4], rows: [['Order ID', 'Order item ID', 'Order date', 'SKU', 'Amount taken'], ...r.cuts.map((x) => [x.orderId, x.id, x.date, x.sku, x.amount])] },
    ]) };
  }
}

const send = (res: Response, f: { fileName: string; buf: Buffer }) => {
  res.set({ 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': `attachment; filename="${f.fileName}"`, 'cache-control': 'private, no-store' });
  res.send(f.buf);
};

@Controller('payment-check')
@CustomerOnly()
export class PaymentCheckController {
  constructor(private readonly s: PaymentCheckService) {}
  @Get() view(@CurrentUser() u: AuthUser) { return this.s.view(u, u.organizationId!); }
  @Get('list.xlsx') async xlsx(@CurrentUser() u: AuthUser, @Res() res: Response) { send(res, await this.s.xlsx(u, u.organizationId!)); }
}

@Controller('ops/clients/:orgId/payment-check')
@StaffOnly()
export class OpsPaymentCheckController {
  constructor(private readonly s: PaymentCheckService) {}
  @Get() view(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.view(u, o); }
  @Get('list.xlsx') async xlsx(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Res() res: Response) { send(res, await this.s.xlsx(u, o)); }
}
