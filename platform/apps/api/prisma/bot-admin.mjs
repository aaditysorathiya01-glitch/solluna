// Preview only (owner approved, 8 Dec 2026): keeps one super-admin login for automated checks (portal bot probes, test runs)
// in step with Render env: BOT_ADMIN_EMAIL + BOT_ADMIN_PASSWORD + BOT_ADMIN_TOTP_SECRET (base32). Does nothing outside
// PREVIEW_MODE=true. Shows under staff as "Automation (preview)"; switching it off there (or removing the env vars) stops it.
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import prismaPkg from '@prisma/client';

const { BOT_ADMIN_EMAIL: email, BOT_ADMIN_PASSWORD: password, BOT_ADMIN_TOTP_SECRET: totp } = process.env;
if (process.env.PREVIEW_MODE !== 'true' || !email || !password || !totp) process.exit(0);
if (/solluna\.co\.in/i.test(process.env.APP_URL ?? '')) { console.error('[bot-admin] refused on the production domain'); process.exit(0); }

// Same format as apps/api/src/common/crypto.ts encrypt().
const key = createHash('sha256').update(`solluna-data-key:${process.env.DATA_ENCRYPTION_KEY || process.env.JWT_SECRET}`).digest();
const iv = randomBytes(12);
const c = createCipheriv('aes-256-gcm', key, iv);
const ct = Buffer.concat([c.update(totp.replace(/\s+/g, '').toUpperCase(), 'utf8'), c.final()]);
const twoFactorSecret = ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');

const db = new prismaPkg.PrismaClient();
try {
  const data = { type: 'STAFF', staffRole: 'SUPER_ADMIN', name: 'Automation (preview)', passwordHash: await bcrypt.hash(password, 12), twoFactorSecret, twoFactorEnabledAt: new Date(), emailVerified: new Date() };
  const existing = await db.user.findUnique({ where: { email } });
  if (existing && existing.type !== 'STAFF') throw new Error('that e-mail belongs to a client account');
  if (existing && !existing.isActive) console.log('[bot-admin] switched off by an admin; left as is');
  else {
    if (existing) await db.user.update({ where: { email }, data });
    else await db.user.create({ data: { email, ...data } });
    console.log('[bot-admin] ready');
  }
} catch (e) {
  console.error(`[bot-admin] skipped: ${e.message}`);
} finally {
  await db.$disconnect();
}
