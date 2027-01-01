import { Logger } from '@nestjs/common';
import type { Page } from 'playwright-core';
import type { PrismaService } from '../common/prisma.service';
import type { PortalBotService } from './portal-bot.service';
import { FLIPKART_PAGES } from './flipkart-map';

/** One-time look (CHECK_DIAG=<organizationId>): what the last offers and ads checks saved, and what the two pages show. Read only. */
export async function checkDiag(db: PrismaService, bot: PortalBotService, orgId: string) {
  const log = new Logger('CheckDiag');
  const say = (k: string, v: unknown) => { const s = typeof v === 'string' ? v : JSON.stringify(v) ?? ''; for (let i = 0; i < Math.min(s.length, 30_000); i += 3000) log.log(`${k} ${i / 3000 + 1}: ${s.slice(i, i + 3000).replace(/\n/g, ' ⏎ ')}`); };
  const runs = await db.portalRun.findMany({ where: { organizationId: orgId, kind: { in: ['FLIPKART_OFFERS', 'FLIPKART_ADS_HEALTH'] } }, orderBy: { createdAt: 'desc' }, take: 24 });
  for (const r of runs) say('run', { kind: r.kind, at: r.createdAt, status: r.status, error: r.error, input: JSON.stringify(r.input).slice(0, 700) });
  const opened = await bot.openPage('ops-flipkart', orgId, 'PAGE_READ');
  try {
    const first = opened.holder.page;
    await bot.flipkartLogin(first, orgId);
    for (const key of ['offers', 'ads_campaigns']) {
      const page: Page = opened.holder.page, t0 = Date.now(), seen: string[] = [];
      page.on('response', (res) => { const q = res.request(); if (!/xhr|fetch/.test(q.resourceType()) || !/promo|offer|ads|campaign/i.test(res.url() + (q.postData() ?? '').slice(0, 200))) return; void res.text().then((b) => seen.push(`${Date.now() - t0}ms ${res.status()} ${q.method()} ${res.url().slice(0, 160)} BODY ${(q.postData() ?? '').slice(0, 300)} ANSWER ${b.length}: ${b.slice(0, 700)}`)).catch(() => undefined); });
      const text = async () => (await page.locator('body').innerText({ timeout: 15_000 }).catch((e: Error) => `ERR ${e.message.slice(0, 80)}`)).replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
      await page.goto(FLIPKART_PAGES.find((x) => x.key === key)!.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await page.waitForTimeout(10_000);
      say(`${key} 10s`, `${page.url()} ${await text()}`);
      await page.waitForTimeout(15_000);
      await bot.dismissPopups(page);
      say(`${key} 25s`, `${page.url()} ${await text()}`);
      say(`${key} frames`, page.frames().map((f) => f.url().slice(0, 120)));
      if (key === 'ads_campaigns') { await page.getByText('Last 30 days', { exact: true }).first().click({ timeout: 5000 }).catch(() => undefined); await page.waitForTimeout(8000); say('ads 30 days', await text()); }
      seen.slice(0, 25).forEach((x, i) => say(`${key} net ${i}`, x));
    }
  } finally { await opened.close(); log.log('diag end'); }
}
