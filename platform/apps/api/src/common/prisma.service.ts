import { Injectable, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { pace } from './pace';

const WRITE = /^(create|update|upsert|delete|executeRaw)/;
const DOWN = /P1001|P1002|P1017|Can't reach database server|Server has closed the connection|terminating connection|connection.*(closed|refused|reset)/i;

/** Rough size of an answer, for the monthly transfer limit of the free databases. */
function sizeOf(v: unknown, depth = 0): number {
  if (v === null || v === undefined) return 4;
  if (typeof v === 'string') return v.length + 4;
  if (typeof v !== 'object') return 8;
  if (v instanceof Date) return 28;
  if (v instanceof Uint8Array) return v.length * 1.05;
  if (depth > 8) return 50;
  let n = 0;
  for (const x of Array.isArray(v) ? v : Object.values(v)) n += sizeOf(x, depth + 1);
  return n;
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  /** Number of writes since the start: the copies are only updated when it moved. */
  writes = 0;
  lastWriteAt = 0;
  lastQueryAt = Date.now();
  failingSince = 0;
  private bytes = 0;
  takeBytes() { const n = this.bytes; this.bytes = 0; return n; }

  async onModuleInit() {
    this.$use(async (p, next) => {
      const write = WRITE.test(p.action);
      if (write && pace.frozen) throw new ServiceUnavailableException('SOLLUNA is being updated. Please try again in a few minutes.');
      this.lastQueryAt = Date.now();
      if (write) pace.onWrite(p.model, p.action, p.args);
      try {
        const r = await next(p);
        this.failingSince = 0;
        this.bytes += 200 + sizeOf(r);
        if (write) { this.writes++; this.lastWriteAt = Date.now(); pace.afterWrite(p.model, p.action, p.args, r); }
        return r;
      } catch (e) {
        const err = e as { code?: string; message?: string };
        if (DOWN.test(`${err.code ?? ''} ${err.message ?? ''}`)) this.failingSince ||= Date.now();
        throw e;
      }
    });
    await this.$connect();
  }
  async onModuleDestroy() { await this.$disconnect(); }
}
