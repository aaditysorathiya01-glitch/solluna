import { Injectable, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Page } from 'playwright-core';
import { PrismaService } from '../common/prisma.service';
import { ManagerAgentService } from '../chat/manager-agent.service';
import { PortalBotService, isBlocked } from './portal-bot.service';
import { FLIPKART_PAGES } from './flipkart-map';

/**
 * Every manager can open any allowed Flipkart Seller Hub page of its client and read it (owner, 14 Dec 2026).
 * Read only: the bot opens the page, waits, reads the visible text and takes a screenshot; it clicks nothing.
 */
@Injectable()
export class FlipkartPageViewService implements OnModuleInit {
  constructor(private readonly db: PrismaService, private readonly bot: PortalBotService, private readonly agent: ManagerAgentService) {}

  onModuleInit() {
    this.agent.ownerActions.set('view_flipkart_page', (orgId, input) => this.view(orgId, input as { page?: string }));
  }

  /** Signs in and hands the page to `read`, which opens the address itself (so it can listen first). Read only, like view(). */
  async use<T>(orgId: string, key: string, read: (page: Page, url: string) => Promise<T>): Promise<T> {
    const p = FLIPKART_PAGES.find((x) => x.key === key);
    if (!p?.open || isBlocked(p.url)) throw new Error('This page is never opened by the bot.');
    const opened = await this.bot.openPage('ops-flipkart', orgId, 'PAGE_READ');
    try {
      await this.bot.flipkartLogin(opened.holder.page, orgId);
      return await read(opened.holder.page, p.url);
    } finally { await opened.close(); }
  }

  async view(orgId: string, input: { page?: string }): Promise<string> {
    const p = FLIPKART_PAGES.find((x) => x.key === input.page);
    if (!p) return `Unknown page. Use one of: ${FLIPKART_PAGES.filter((x) => x.open).map((x) => x.key).join(', ')}`;
    if (!p.open || isBlocked(p.url)) return `${p.menu} → ${p.name} is a payments / bank / wallet / loans page. The bot never opens it; the owner checks it by hand.`;
    if (!this.bot.configured) return 'The portal bot is not set up on this server.';
    const opened = await this.bot.openPage('ops-flipkart', orgId, 'PAGE_READ');
    const page = opened.holder.page;
    try {
      await this.bot.flipkartLogin(page, orgId);
      await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await page.waitForTimeout(10_000);
      await this.bot.dismissPopups(page);
      const text = (await page.locator('body').innerText({ timeout: 15_000 }).catch(() => ''))
        .replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim().slice(0, 9000);
      const png = await page.screenshot({ type: 'png' }).catch(() => null);
      await this.db.portalRun.create({ data: { organizationId: orgId, kind: 'FLIPKART_VIEW', status: 'DONE', input: { page: p.key, url: page.url() }, shots: (png ? [{ step: p.name, png: png.toString('base64') }] : []) as unknown as Prisma.InputJsonValue } });
      return `Opened ${p.menu} → ${p.name} (read only, nothing clicked). Page text:\n${text || '(the page showed no text)'}`;
    } catch (e) {
      return `Could not read ${p.name}: ${(e as Error).message.split('\n')[0].slice(0, 300)}`;
    } finally {
      await opened.close();
    }
  }
}
