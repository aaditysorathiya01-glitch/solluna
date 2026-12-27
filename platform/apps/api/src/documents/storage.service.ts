import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { keyFor, r2FromEnv, unseal } from '../chain/r2';

/**
 * Object storage behind one interface. MVP driver: Postgres (FileBlob) — transactional with the
 * Document row, tenant data stays in one backed-up store, no new infrastructure for 5–6 clients.
 * When the database fills up, files older than a week move to Cloudflare R2, encrypted (chain/chain.service.ts);
 * the row stays with empty data. Callers only see put/get/remove.
 */
@Injectable()
export class StorageService {
  private readonly r2 = r2FromEnv();
  constructor(private readonly db: PrismaService) {}

  async put(data: Buffer, tx: Prisma.TransactionClient = this.db): Promise<string> {
    const blob = await tx.fileBlob.create({ data: { data }, select: { id: true } });
    return `db:${blob.id}`;
  }

  async get(key: string): Promise<Buffer> {
    if (!key.startsWith('db:')) throw new NotFoundException('Unsupported storage key');
    const blob = await this.db.fileBlob.findUnique({ where: { id: key.slice(3) } });
    if (!blob) throw new NotFoundException('File not found');
    if (blob.data.length) return Buffer.from(blob.data);
    const moved = await this.r2?.get(`files/${blob.id}`);
    if (!moved) throw new NotFoundException('File not found');
    return unseal(moved, keyFor('files'));
  }

  async remove(keys: string[]) {
    const ids = keys.filter((k) => k.startsWith('db:')).map((k) => k.slice(3));
    if (!ids.length) return;
    const moved = await this.db.$queryRaw<{ id: string }[]>`SELECT id FROM "FileBlob" WHERE id = ANY(${ids}) AND length(data) = 0`;
    await this.db.fileBlob.deleteMany({ where: { id: { in: ids } } });
    for (const { id } of moved) await this.r2?.del(`files/${id}`).catch(() => undefined);
  }
}
