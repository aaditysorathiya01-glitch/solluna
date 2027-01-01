import { Controller, Get, Injectable } from '@nestjs/common';
import { StaffOnly } from '../auth/decorators';
import { RazorpayClient } from '../billing/razorpay.client';
import { ChainService } from '../chain/chain.service';
import { config } from '../common/config';
import { PrismaService } from '../common/prisma.service';

export type LaunchItem = { key: string; group: 'open' | 'paid' | 'proof'; label: string; ok: boolean; note: string };
const NAMES: Record<string, string> = { NEON: 'Neon', SUPABASE: 'Supabase', AIVEN: 'Aiven' };
const on = (name: string) => !!process.env[name] && process.env[name] !== 'false';
const istDay = (ms: number) => new Date(ms + 5.5 * 3_600_000).toISOString().slice(0, 10);

/** What is still missing before SOLLUNA opens (docs/plans/GO_LIVE_PLAN.md). Reads only; never shows a setting's value. */
@Injectable()
export class LaunchCheckService {
  constructor(private readonly db: PrismaService, private readonly chain: ChainService, private readonly rzp: RazorpayClient) {}

  async check(now = Date.now()): Promise<{ items: LaunchItem[]; checkedAt: string }> {
    const days = [1, 2, 3].map((n) => istDay(now - n * 86_400_000)); // the last three full days
    const from = new Date(`${days[2]}T00:00:00+05:30`); const to = new Date(`${istDay(now)}T00:00:00+05:30`);
    const bot = process.env.BOT_ADMIN_EMAIL?.toLowerCase();
    const [chain, keys, demo, automation, webhook, paid, labelsOn, labelRuns, stockRuns, tracked] = await Promise.all([
      this.chain.status(), this.rzp.keysWork(),
      this.db.user.count({ where: { isActive: true, passwordHash: { not: 'closed' }, email: { endsWith: '@demo.solluna.co.in' } } }),
      bot ? this.db.user.count({ where: { email: bot, isActive: true, passwordHash: { not: 'closed' } } }) : 0,
      this.db.auditLog.findFirst({ where: { action: 'payment.webhook_ok' }, select: { id: true } }),
      this.db.invoice.count({ where: { paymentId: { not: null } } }),
      this.db.labelAutoSetting.findMany({ where: { enabled: true }, select: { organizationId: true } }),
      this.db.labelAutoRun.findMany({ where: { day: { in: days }, dry: false }, select: { organizationId: true, day: true, status: true } }),
      this.db.portalRun.findMany({ where: { kind: 'FLIPKART_STOCK', status: 'DONE', createdAt: { gte: from, lt: to } }, select: { organizationId: true, createdAt: true, input: true } }),
      this.db.stockItem.findMany({ where: { openingSetAt: { not: null } }, distinct: ['organizationId'], select: { organizationId: true } }),
    ]);

    const switches = [on('PREVIEW_MODE') && 'test mode', on('PREVIEW_BANNER') && 'test banner', on('PREVIEW_DEMO_SUBSCRIPTIONS') && 'demo plans', on('EXPOSE_AUTH_LINKS') && 'reset links on screen'].filter(Boolean);
    const copies = chain.on ? chain.copies : [];
    const missing = chain.on ? chain.missing : ['SUPABASE', 'AIVEN'];
    const lastBackup = chain.on ? chain.backups.last : null;
    const backupFresh = !!lastBackup && now - Date.parse(lastBackup.at) < 36 * 3_600_000;
    const testKeys = !!config.razorpay.keyId?.startsWith('rzp_test_');
    const labelGaps = days.flatMap((day) => labelsOn.filter((s) => !labelRuns.some((r) => r.organizationId === s.organizationId && r.day === day && r.status === 'DONE')));
    const stockGaps = days.flatMap((day) => tracked.flatMap((t) => ['orders', 'returns'].filter((what) => !stockRuns.some((r) => {
      const i = r.input as { what?: string; dry?: boolean };
      return r.organizationId === t.organizationId && istDay(r.createdAt.getTime()) === day && i?.what === what && !i?.dry;
    }))));

    const items: LaunchItem[] = [
      { key: 'copies', group: 'open', label: 'Second and third copy of the data', ok: !missing.length && copies.length > 0 && copies.every((c) => c.ok),
        note: missing.length ? `Not connected: ${missing.map((m) => NAMES[m] ?? m).join(', ')}` : copies.every((c) => c.ok) ? 'All copies are up to date' : 'A copy is still being made or needs a look (Database tab)' },
      { key: 'backup', group: 'open', label: 'Nightly backup', ok: backupFresh,
        note: chain.on && chain.backups.on ? (backupFresh ? 'The last backup was opened and checked' : chain.backups.error ?? 'The first backup runs after 3 AM') : 'Cloudflare R2 is not connected' },
      { key: 'key', group: 'open', label: 'Encryption key', ok: !!process.env.DATA_ENCRYPTION_KEY, note: process.env.DATA_ENCRYPTION_KEY ? 'Set. Keep a copy in your password manager: a backup cannot be used without it' : 'DATA_ENCRYPTION_KEY is not set' },
      { key: 'address', group: 'open', label: 'Site address', ok: /^https:\/\/([a-z]+\.)?solluna\.co\.in$/.test(config.appUrl) && config.cookieSecure, note: config.appUrl },
      { key: 'switches', group: 'open', label: 'Test settings off', ok: !switches.length, note: switches.length ? `Still on: ${switches.join(', ')}` : 'All off' },
      { key: 'demo', group: 'open', label: 'Demo and automation logins off', ok: !demo && !automation,
        note: [demo && `${demo} demo login${demo > 1 ? 's' : ''} still work`, automation && 'the automation login still works'].filter(Boolean).join('; ') || 'None is active' },
      { key: '2fa', group: 'open', label: 'Second step at admin sign-in', ok: config.requireAdmin2fa, note: config.requireAdmin2fa ? 'Required' : 'Switched off' },
      { key: 'email', group: 'open', label: 'E-mail sending', ok: !!config.resendApiKey, note: config.resendApiKey ? 'Connected' : 'No key: reset and sign-up mails are not sent' },
      { key: 'bots', group: 'open', label: 'Flipkart bot', ok: !!process.env.STEEL_API_KEY && !!process.env.OPS_FLIPKART_PASSWORD && !!process.env.OPS_MAIL_INBOUND_SECRET && !!process.env.ANTHROPIC_API_KEY,
        note: [!process.env.STEEL_API_KEY && 'cloud browser', !process.env.OPS_FLIPKART_PASSWORD && 'Flipkart login', !process.env.OPS_MAIL_INBOUND_SECRET && 'ops mailbox', !process.env.ANTHROPIC_API_KEY && 'Claude key'].filter(Boolean).map((x) => `Missing: ${x}`).join('; ') || 'Browser, login, mailbox and Claude are set' },

      { key: 'razorpay', group: 'paid', label: 'Razorpay live keys', ok: keys === true && !testKeys,
        note: keys === null && !this.rzp.configured ? 'Not connected: clients cannot pay online' : keys === false ? 'Razorpay refuses these keys' : keys === null ? 'Razorpay could not be asked, try again' : testKeys ? 'Test keys work. Live keys come after KYC' : 'Live keys work' },
      { key: 'webhook', group: 'paid', label: 'Razorpay webhook', ok: !!config.razorpay.webhookSecret && !!webhook,
        note: !config.razorpay.webhookSecret ? 'Webhook secret is not set' : webhook ? 'Razorpay has reached us' : `Secret is set, nothing received yet. Address: ${config.appUrl}/api/billing/webhook/razorpay` },
      { key: 'gst', group: 'paid', label: 'GST invoice details', ok: !!(config.supplier.legalName && config.supplier.gstin && config.supplier.address), note: config.supplier.gstin ? 'Set' : 'Legal name, GSTIN or address is missing' },
      { key: 'payment', group: 'paid', label: 'One real payment with invoice', ok: paid > 0 && !testKeys, note: paid ? `${paid} paid invoice${paid > 1 ? 's' : ''}${testKeys ? ', made with test keys' : ''}` : 'None yet' },

      { key: 'labels', group: 'proof', label: 'Daily labels, last 3 days', ok: labelsOn.length > 0 && !labelGaps.length,
        note: !labelsOn.length ? 'No client has daily labels on' : labelGaps.length ? `${labelGaps.length} of ${days.length * labelsOn.length} runs missing or failed` : 'Every run finished' },
      { key: 'stock', group: 'proof', label: 'Stock and returns checks, last 3 days', ok: tracked.length > 0 && !stockGaps.length,
        note: !tracked.length ? 'No client has entered stock' : stockGaps.length ? `${stockGaps.length} of ${days.length * tracked.length * 2} checks missing or failed` : 'Every check finished' },
    ];
    return { items, checkedAt: new Date(now).toISOString() };
  }
}

@Controller('admin/launch-check')
@StaffOnly('SUPER_ADMIN')
export class LaunchCheckController {
  constructor(private readonly launch: LaunchCheckService) {}
  @Get() check() { return this.launch.check(); }
}
