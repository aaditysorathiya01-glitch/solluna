// Flipkart tickets (1 Jan 2027): closed tickets, checks that were missed, work cut off by a restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
for (const k of ['JWT_SECRET', 'DATABASE_URL']) process.env[k] ??= 'test-only-not-a-secret-test-only-value';
const { FlipkartTicketService, ticketSlot } = createRequire(import.meta.url)('../dist/apps/api/src/portal/flipkart-ticket.service.js');
const old = new Date('2026-12-31T05:00:00Z'), later = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const V = { subject: 'Pickup refused', description: 'Long text', documentIds: [] };
function make(rows, page = {}) {
  const alerts = [], notes = [], asked = [], opened = [];
  const portalRun = {
    findMany: async ({ where }) => rows.filter((r) => r.kind === where.kind && (!where.status || where.status === r.status || where.status.in?.includes(r.status)) && (!where.createdAt?.lt || r.createdAt < where.createdAt.lt)).map((r) => structuredClone(r)),
    findUniqueOrThrow: async ({ where }) => structuredClone(rows.find((r) => r.id === where.id)),
    findFirst: async ({ where }) => rows.find((r) => r.kind === where.kind && r.createdAt >= where.createdAt.gte) ?? null,
    update: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), structuredClone(data)), create: async ({ data }) => { rows.push({ id: `n${rows.length}`, createdAt: new Date(), ...data }); },
  };
  const db = { portalRun, ownerMessage: { create: async ({ data }) => { alerts.push(data.body); } }, pipelineRun: { updateMany: async () => ({}) } };
  const shot = { page: { screenshot: async () => null, locator: () => ({ count: async () => 0 }) } };
  const bot = { configured: true, openPage: async () => { opened.push(1); return { holder: shot, close: async () => {} }; }, flipkartLogin: async () => {} };
  const agent = { ownerActions: new Map(), factProviders: [], ticketFollowUp: async (_o, t) => { asked.push(t); await page.work?.(rows); } };
  const s = new FlipkartTicketService(db, { log: async () => {} }, {}, { emit: async (e) => { notes.push(e); }, notifyStaff: async () => {} }, { teamStepListeners: [], clientTurnListeners: [] }, bot, { clientMessageListeners: [] }, agent);
  s.readTicket = async () => { if (page.fail) throw new Error('not shown'); return page; };
  s.understand = async () => ({ state: 'NEEDS_INFO', client_update: 'Flipkart replied.', reply_to_flipkart: null, missing_from_client: 'an invoice' });
  return { s, rows, alerts, notes, asked, opened };
}
const ticket = (track, more = {}) => ({ id: 't', organizationId: 'o', kind: 'FLIPKART_TICKET', status: 'SUBMITTED', createdAt: old, input: { values: V, track: { ticketId: 'IN1', status: 'Open', lastAgentAt: '', closed: false, slot: '', notified: true, ...track } }, ...more });
const at = (t) => new Date(`${t}:00+05:30`);

test('the check that should have happened last', () => {
  assert.deepEqual(['2027-01-01T09:59', '2027-01-01T10:00', '2027-01-01T17:59', '2027-01-01T18:00'].map((t) => ticketSlot(at(t))), ['2026-12-31-18', '2027-01-01-10', '2027-01-01-10', '2027-01-01-18']);
});
test('Flipkart closes the ticket: nobody is asked for more, no reply is tried, the owner hears what is next', async () => {
  const x = make([ticket()], { status: 'Resolved', from: 'Agent', at: 'Friday', body: 'We cannot help.', canReply: false, canReopen: false });
  await x.s.tick(at('2027-01-01T18:05')); await later();
  const tr = x.rows[0].input.track;
  assert.deepEqual([tr.closed, tr.need, tr.slot, tr.followUpAt], [true, undefined, '2027-01-01-18', undefined]);
  assert.match(x.notes[0].body, /has closed this ticket.*raise a new ticket/); assert.doesNotMatch(x.notes[0].body, /invoice/);
  assert.equal(x.asked[0].closed, 'Resolved');
  assert.match(await x.s.ownerReply('o', { ticket_id: 'IN1', message: 'Please look at this again, it is not solved.' }), /^Not sent: Flipkart has closed.*NEW ticket/);
  assert.match(await x.s.clientReply('o', { ticket_id: 'IN1', message: 'Here is the invoice you asked for.' }), /^Not sent: Flipkart has closed/);
  assert.equal(x.opened.length, 1, 'no browser for a reply that cannot be sent');
});
test('resolved, but it can be opened again: the manager decides; left alone it is finished, opened again it stays open', async () => {
  const resolved = { status: 'Resolved', from: 'Agent', at: 'Friday', body: 'Pickup is not possible.', canReply: false, canReopen: true };
  const x = make([ticket()], resolved); x.s.understand = async () => ({ state: 'CLOSED', client_update: 'Flipkart replied.', reply_to_flipkart: null, missing_from_client: null });
  await x.s.tick(at('2027-01-01T18:05')); await later(20);
  assert.deepEqual([x.asked[0].canReopen, x.asked[0].closed, x.asked[0].asked], [true, undefined, 'Long text']);
  assert.match(x.notes[0].body, /opens the ticket again if the problem is not solved/); assert.equal(x.rows[0].input.track.closed, true, 'solved: nothing was written');
  const y = make([ticket()], { ...resolved, work: async (rows) => { rows.push({ id: 'r', kind: 'FLIPKART_TICKET_REPLY', status: 'DONE', createdAt: new Date() }); } }); y.s.understand = x.s.understand;
  await y.s.tick(at('2027-01-01T18:05')); await later(20); assert.equal(y.rows[0].input.track.closed, false);
  const z = make([ticket({ reopens: 3 })], resolved); z.s.understand = x.s.understand;
  await z.s.tick(at('2027-01-01T18:05')); await later(20); assert.equal(z.asked[0].closed, 'Resolved', 'the fourth time is the owner\'s call');
});
test('a ticket closed before this existed is looked at once more, and only once', async () => {
  const thread = [{ from: 'SOLLUNA', at: 'x', text: 'Q' }, { from: 'FLIPKART', at: 'y', text: 'No.' }];
  const x = make([ticket({ closed: true, status: 'Resolved', lastAgentAt: 'Friday', thread }, { updatedAt: new Date() })], { status: 'Resolved', from: 'Agent', at: 'Friday', body: 'No.', canReply: false, canReopen: true });
  await x.s.tick(at('2027-01-01T18:05')); await later(20); await x.s.tick(at('2027-01-02T10:05')); await later(20);
  assert.deepEqual([x.opened.length, x.asked.length, x.notes.length], [1, 1, 0]);
});
test('an open ticket is answered as before', async () => {
  const x = make([ticket()], { status: 'Pending Seller Action', from: 'Agent', at: 'Friday', body: 'Send the invoice.', canReply: true });
  await x.s.tick(at('2027-01-01T18:05')); await later();
  assert.equal(x.rows[0].input.track.need.text, 'an invoice'); assert.equal(x.asked[0].closed, undefined);
});
test('a missed check is made up once, not in the hours of the other bots; three failures stop it with one alert', async () => {
  const ok = make([ticket({ slot: '2026-12-25-18' })], { status: 'Open', from: '', at: '', body: '', canReply: true });
  await ok.s.tick(at('2027-01-01T12:10')); assert.equal(ok.opened.length, 0);
  await ok.s.tick(at('2027-01-01T14:10')); await ok.s.tick(at('2027-01-01T14:20')); assert.equal(ok.opened.length, 1);
  const bad = make([ticket()], { fail: true });
  for (let i = 0; i < 5; i++) await bad.s.tick(at(`2027-01-01T18:${10 + i}`));
  assert.deepEqual([bad.opened.length, bad.alerts.length], [3, 1]);
});
test('restart: an unsent ticket is filled again, a pressed one never, a cut-off answer starts again unless it was sent', async () => {
  const run = (id, more) => ({ id, organizationId: 'o', kind: 'FLIPKART_TICKET', status: 'RUNNING', createdAt: old, input: { values: V, ...more } });
  const x = make([run('a'), run('b', { proceedAt: 'x' }), run('c', { tries: 2 })]); const filled = [];
  x.s.fill = async (id, submit) => { filled.push([id, submit]); };
  await x.s.recover(); await later();
  assert.deepEqual(filled, [['a', true]]); assert.deepEqual(x.rows.map((r) => r.status), ['RUNNING', 'FAILED', 'FAILED']);
  assert.equal(x.alerts.length, 2); assert.match(x.alerts[0], /My Tickets before raising it again/);
  const thread = [{ from: 'FLIPKART', at: 'x', text: 'Answer' }], cut = make([ticket({ thread, followUpAt: '2026-12-31T06:00:00Z' })]);
  await cut.s.recover(); await later(); assert.equal(cut.asked.length, 1);
  const sent = make([ticket({ thread, followUpAt: '2026-12-31T06:00:00Z' }), { id: 'r', kind: 'FLIPKART_TICKET_REPLY', status: 'DONE', createdAt: new Date() }]);
  await sent.s.recover(); await later(); assert.deepEqual([sent.asked.length, sent.rows[0].input.track.followUpAt], [0, undefined]);
});
