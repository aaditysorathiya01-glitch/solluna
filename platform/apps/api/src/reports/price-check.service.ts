import { BadRequestException, Controller, ForbiddenException, Get, Injectable, NotFoundException, OnModuleInit, Param, Query } from '@nestjs/common';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { AccessService } from '../common/access.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { EntitlementsService } from '../features/entitlements.service';
import { skuKey } from './flipkart-orders-pl';
import { OrdersPlService } from './orders-pl.service';
import { MIN_ORDERS, PriceBase, atPrice, priceBases } from './price-check';

const MAX_PRICE = 1_000_000;
const rs = (n: number) => `${n < 0 ? '-' : ''}₹${Math.abs(n).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const span = ([a, b]: [number, number]) => (rs(a) === rs(b) ? rs(a) : `${rs(a)} to ${rs(b)}`);

/**
 * Price and profit calculator (Premium, PROFITABILITY_PRICING; 30 Dec 2026): what a new price leaves per order, and the lowest
 * price without a loss, from the client's own published Flipkart months. Advice only: no price is changed anywhere.
 */
@Injectable()
export class PriceCheckService implements OnModuleInit {
  constructor(private readonly access: AccessService, private readonly ent: EntitlementsService, private readonly pl: OrdersPlService, private readonly agent: ManagerAgentService) {}

  onModuleInit() {
    this.agent.ownerActions.set('price_check', (orgId, input) => this.text(orgId, input as { product?: string; new_price?: number | null }));
  }

  private async included(orgId: string) { return this.ent.check(await this.ent.context(orgId), 'PROFITABILITY_PRICING').allowed; }

  /** Per SKU the newest of the last three published final months with enough orders. */
  private async bases(orgId: string): Promise<PriceBase[]> {
    const out = new Map<string, PriceBase>();
    for (const m of await this.pl.finalLines(orgId, 3)) for (const b of priceBases(m.lines, m.period, m.costConfirmed)) if (!out.has(skuKey(b.sku))) out.set(skuKey(b.sku), b);
    return [...out.values()].sort((a, b) => b.orders - a.orders);
  }

  async view(user: AuthUser, orgId: string) {
    await this.access.assertOrg(user, orgId);
    if (!(await this.included(orgId))) return { included: false, minOrders: MIN_ORDERS, skus: [] };
    return { included: true, minOrders: MIN_ORDERS, skus: (await this.bases(orgId)).map((b) => ({ ...b, floor: atPrice(b, b.value)?.floor ?? null })) };
  }

  async calc(user: AuthUser, orgId: string, sku: string | undefined, price: string | undefined) {
    await this.access.assertOrg(user, orgId);
    if (!(await this.included(orgId))) throw new ForbiddenException('The price calculator is part of the Premium plan');
    const p = Number(price);
    if (!sku || !price || !Number.isFinite(p) || p <= 0 || p > MAX_PRICE) throw new BadRequestException('Choose a product and enter a price above 0');
    const base = (await this.bases(orgId)).find((b) => skuKey(b.sku) === skuKey(sku));
    if (!base) throw new NotFoundException('Not enough delivered orders of this SKU yet');
    return { base, result: atPrice(base, p) };
  }

  async text(orgId: string, input?: { product?: string; new_price?: number | null }): Promise<string> {
    if (!(await this.included(orgId))) return 'The price and profit calculator is part of the Premium plan (Profitability & Pricing Strategy).';
    const all = await this.bases(orgId);
    if (!all.length) return `No numbers yet: a published final Flipkart P&L with at least ${MIN_ORDERS} delivered single-unit orders of a SKU is needed.`;
    const q = skuKey(String(input?.product ?? '')), price = Number(input?.new_price) > 0 && Number(input?.new_price) <= MAX_PRICE ? Number(input?.new_price) : null;
    const exact = all.filter((b) => skuKey(b.sku) === q || skuKey(b.item) === q);
    const hit = !q ? all : exact.length ? exact : all.filter((b) => skuKey(b.sku).includes(q) || skuKey(b.item).includes(q));
    if (!hit.length) return `No SKU like "${input?.product}" with enough orders. Known: ${all.slice(0, 15).map((b) => b.sku).join('; ')}.`;
    const lines = hit.slice(0, 8).map((b) => {
      const now = `- ${b.sku} (${b.month}, ${b.orders} kept orders): order value ${rs(b.value)}, Flipkart fees and taxes ${rs(b.cut)}, bank settlement ${rs(b.payout)}, returns cost ${rs(b.returnCost)} per kept order`;
      const r = atPrice(b, price ?? b.value);
      if (!r) return `${now}. Purchase cost missing: ask the client for it, no profit can be said.`;
      const est = b.costConfirmed ? '' : ' (estimated: purchase cost not confirmed)';
      return `${now}, purchase ${rs(b.cost!)}, profit ${rs(b.profit!)}${est}. No loss from an order value of ${rs(r.floor[1])}, or a bank settlement of ${rs(b.floorPayout!)}.${price === null ? '' : ` At ${rs(price)}: bank settlement ${span(r.payout)}, profit ${span(r.profit)} per order${r.profit[0] < 0 ? ' (can be a LOSS)' : ''}${r.ordersNeeded ? `; same total profit as that month needs ${r.ordersNeeded[0]} to ${r.ordersNeeded[1]} orders instead of ${b.orders}` : ''}.`}`;
    });
    return `Price and profit, Flipkart, from the client's own published P&L, one unit per order, before ads.\n${lines.join('\n')}${hit.length > 8 ? `\n(${hit.length - 8} more SKUs match; ask which one)` : ''}\nA new price is worked out with Flipkart's cut the same in rupees and the same in percent, so it is a range. Flipkart's fee steps can change it. Whether more or fewer people buy at the new price is not known. This is advice: a price change needs the client's approval.`;
  }
}

@Controller('price-check')
@CustomerOnly()
export class PriceCheckController {
  constructor(private readonly s: PriceCheckService) {}
  @Get() view(@CurrentUser() u: AuthUser) { return this.s.view(u, u.organizationId!); }
  @Get('calc') calc(@CurrentUser() u: AuthUser, @Query('sku') sku?: string, @Query('price') price?: string) { return this.s.calc(u, u.organizationId!, sku, price); }
}

@Controller('ops/clients/:orgId/price-check')
@StaffOnly()
export class OpsPriceCheckController {
  constructor(private readonly s: PriceCheckService) {}
  @Get() view(@CurrentUser() u: AuthUser, @Param('orgId') o: string) { return this.s.view(u, o); }
  @Get('calc') calc(@CurrentUser() u: AuthUser, @Param('orgId') o: string, @Query('sku') sku?: string, @Query('price') price?: string) { return this.s.calc(u, o, sku, price); }
}
