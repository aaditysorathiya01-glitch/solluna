import { Logger } from '@nestjs/common';

/**
 * Background work without keeping the database awake (owner, 27 Dec 2026). Neon's free plan counts the time
 * the database is awake and it only sleeps after 5 minutes without a query, so timers must not ask it
 * "anything new?" all day.
 *
 *  - Busy (a person uses the site, a job was queued, a bot works): every timer runs at its own pace.
 *  - Quiet: no timer touches the database. All of them run together once every 30 minutes (on :00 and :30,
 *    so the fixed times 8, 10, 11, 1, 4, 6, 7, 9 are met) and at the exact time of any job saved for later.
 */
const HOT_MS = 2 * 60_000;
const GRID_MS = 30 * 60_000;
const LONG_MS = 5_000; // a timer still working after this is a bot at work, not a look at an empty queue

/** Tables whose rows wait for a timer. A write here means there is something to do now or at that time. */
const QUEUES = new Set(['AgentRun', 'LabelCropJob', 'ProductLookup', 'OrdersPl', 'PlImport', 'PortalRun', 'LabelAutoRun', 'SpfClaim', 'ReportFetch', 'ManagerWelcome']);
const DUE_FIELDS = ['nextAt', 'dueAt'];

type Job = { ms: number; fn: () => unknown; last: number; startedAt: number };

export class Pace {
  private jobs: Job[] = [];
  private lastReal: number;
  private grid: number;
  private wakes: number[] = [];
  private timer?: NodeJS.Timeout;
  /** Set while the databases are being swapped: nothing starts. */
  frozen = false;
  /** Cloud browsers open now. */
  bots = 0;
  readonly always: boolean;

  constructor(private readonly now: () => number = Date.now, always = process.env.DB_PACE === 'off') {
    this.always = always;
    this.lastReal = now();
    this.grid = Math.floor(now() / GRID_MS);
  }

  every(ms: number, fn: () => unknown) {
    this.jobs.push({ ms, fn, last: this.now(), startedAt: 0 });
    this.timer ??= setInterval(() => this.step(), 1000).unref();
  }

  /** Real activity: a request from the site or a job in a queue. */
  touch() { this.lastReal = this.now(); }

  wakeAt(at: Date) {
    const t = at.getTime();
    if (t > this.now() && !this.wakes.includes(t)) this.wakes.push(t);
  }

  get hot() {
    const now = this.now();
    return this.always || this.bots > 0 || now - this.lastReal < HOT_MS || this.jobs.some((j) => j.startedAt && now - j.startedAt > LONG_MS);
  }
  get working() { const now = this.now(); return this.jobs.some((j) => j.startedAt && now - j.startedAt > LONG_MS); }
  get running() { return this.jobs.some((j) => j.startedAt); }
  get idleMs() { return this.now() - this.lastReal; }

  step() {
    if (this.frozen) return;
    const now = this.now();
    const grid = Math.floor(now / GRID_MS);
    const due = this.wakes.some((t) => t <= now);
    const wake = grid !== this.grid || due;
    this.grid = grid;
    if (due) this.wakes = this.wakes.filter((t) => t > now);
    const hot = this.hot;
    for (const j of this.jobs) {
      if (j.startedAt || !(wake || (hot && now - j.last >= j.ms))) continue;
      j.last = now;
      j.startedAt = now;
      void Promise.resolve().then(() => j.fn()).catch((e) => Logger.warn((e as Error).message, 'Pace')).finally(() => { j.startedAt = 0; });
    }
  }

  /** Called for every write the app makes. */
  onWrite(model: string | undefined, action: string, args: unknown) {
    // A login code is deleted at its expiry (10 minutes), also when nothing else is going on.
    if (model === 'OpsMail') { const at = (args as { data?: { otpExpiresAt?: unknown } } | undefined)?.data?.otpExpiresAt; if (at instanceof Date) this.wakeAt(at); return; }
    if (!model || !QUEUES.has(model) || !/^(create|update|upsert)/.test(action)) return;
    const a = args as { data?: unknown; create?: unknown; update?: Record<string, unknown> } | undefined;
    // "Make sure today's row exists" upserts change nothing and must not keep the database awake.
    if (action === 'upsert' && !Object.keys(a?.update ?? {}).length) return;
    const rows = [a?.data, a?.create, a?.update].flat().filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
    for (const r of rows) for (const f of DUE_FIELDS) if (r[f] instanceof Date) this.wakeAt(r[f] as Date);
  }
  /** After the write: only when rows really changed (a clean-up that matched nothing is not work). */
  afterWrite(model: string | undefined, action: string, args: unknown, result: unknown) {
    if (!model || !QUEUES.has(model) || !/^(create|update|upsert)/.test(action)) return;
    if (/Many$/.test(action) && !(result as { count?: number } | null)?.count) return;
    if (action === 'upsert' && !Object.keys((args as { update?: object } | undefined)?.update ?? {}).length) return;
    this.touch();
  }
}

export const pace = new Pace();
