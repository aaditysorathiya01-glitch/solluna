// Go-live (owner, 1 Jan 2027): demo logins and the automation login cannot sign in any more; their sessions end. Nothing is
// deleted and they stay "active", because a demo manager may be assigned to a real client's chat. Runs only with
// CLOSE_TEST_LOGINS=1. A super admin login is closed only when a real super admin signed in during the last 30 days.
import prismaPkg from '@prisma/client';
if (process.env.CLOSE_TEST_LOGINS !== '1') process.exit(0);
const db = new prismaPkg.PrismaClient();
const test = { OR: [{ email: { endsWith: '@demo.solluna.co.in' } }, { name: 'Automation (preview)', type: 'STAFF' }] };
try {
  const real = await db.user.count({ where: { staffRole: 'SUPER_ADMIN', isActive: true, lastLoginAt: { gt: new Date(Date.now() - 30 * 86_400_000) }, NOT: test } });
  const open = { AND: [test, { passwordHash: { not: null } }, { passwordHash: { not: 'closed' } }] };
  // The automation login is never the owner's own, so it always closes.
  const r = await db.user.updateMany({ where: real ? open : { AND: [open, { OR: [{ staffRole: null }, { staffRole: { not: 'SUPER_ADMIN' } }, { name: 'Automation (preview)' }] }] }, data: { passwordHash: 'closed', passwordChangedAt: new Date() } });
  const kept = await db.user.count({ where: open });
  console.log(`[test-logins] closed ${r.count}, still open ${kept}${kept ? ' (no real super admin signed in lately)' : ''}`);
} catch (e) { console.error(`[test-logins] skipped: ${e.message.split('\n').pop()}`); } finally { await db.$disconnect(); }
