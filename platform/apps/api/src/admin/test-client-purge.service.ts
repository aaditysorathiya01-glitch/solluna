import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../common/audit.service';
import { parse } from '../common/zod';
import type { AuthUser } from '../auth/auth.types';

/**
 * Deletes a TEST client and every row of its tenant (owner, 12 Nov 2026). Preview environments only, super admin only,
 * and the exact account email must be typed again. Real clients are never deleted this way.
 */
@Injectable()
export class TestClientPurgeService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService) {}

  async purge(actor: AuthUser, input: unknown) {
    if (process.env.PREVIEW_MODE !== 'true') throw new ForbiddenException('Test clients can only be deleted on the preview environment');
    const { email, confirm } = parse(z.object({ email: z.string().trim().toLowerCase().email(), confirm: z.string().trim().toLowerCase() }), input);
    if (email !== confirm) throw new BadRequestException('Type the same email in both boxes to confirm');
    const user = await this.db.user.findUnique({ where: { email } });
    if (user && user.type !== 'CUSTOMER') throw new ForbiddenException('Staff accounts cannot be deleted here');
    // A half-deleted test client (no users left) is found by its contact email.
    const orgId = user?.organizationId ?? (await this.db.organization.findFirst({ where: { contactEmail: email, users: { none: {} } }, select: { id: true } }))?.id;
    if (!orgId) throw new NotFoundException('No client account with this email');
    return this.remove(actor, orgId, email);
  }

  /** Delete one test client by its id; confirm = the client's exact legal name (preview only). */
  async purgeOrg(actor: AuthUser, input: unknown) {
    if (process.env.PREVIEW_MODE !== 'true') throw new ForbiddenException('Test clients can only be deleted on the preview environment');
    const { organizationId, confirm } = parse(z.object({ organizationId: z.string().trim().min(5), confirm: z.string().trim() }), input);
    const org = await this.db.organization.findUnique({ where: { id: organizationId }, select: { id: true, legalName: true } });
    if (!org) throw new NotFoundException('No such client');
    if (org.legalName !== confirm) throw new BadRequestException('Type the client\'s exact legal name to confirm');
    const staff = await this.db.user.count({ where: { organizationId, type: { not: 'CUSTOMER' } } });
    if (staff) throw new ForbiddenException('This organisation has staff accounts; not deleted');
    return this.remove(actor, organizationId, org.legalName);
  }

  private async remove(actor: AuthUser, orgId: string, label: string) {
    const email = label;
    const users = (await this.db.user.findMany({ where: { organizationId: orgId }, select: { id: true } })).map((u) => u.id);

    // Every model with an organizationId column, plus user-owned rows; FK order is resolved by retrying in passes.
    const client = this.db as unknown as Record<string, { deleteMany: (a: unknown) => Promise<{ count: number }> }>;
    const lc = (n: string) => n.charAt(0).toLowerCase() + n.slice(1);
    const steps: { model: string; where: unknown }[] = [];
    // Child rows that reach the tenant only through a parent (no organizationId column of their own).
    steps.push({ model: 'message', where: { conversation: { organizationId: orgId } } });
    steps.push({ model: 'message', where: { senderId: { in: users } } });
    steps.push({ model: 'ticketComment', where: { ticket: { organizationId: orgId } } });
    steps.push({ model: 'marketplaceCredential', where: { marketplaceAccount: { organizationId: orgId } } });
    steps.push({ model: 'adChangeLog', where: { campaign: { organizationId: orgId } } });
    for (const m of Prisma.dmmf.datamodel.models) {
      const fields = m.fields.map((f) => f.name);
      if (m.name === 'Organization' || m.name === 'User') continue;
      if (fields.includes('organizationId')) steps.push({ model: lc(m.name), where: { organizationId: orgId } });
      else if (fields.includes('userId') && fields.includes('id')) steps.push({ model: lc(m.name), where: { userId: { in: users } } });
    }
    steps.push({ model: 'auditLog', where: { actorId: { in: users } } });
    steps.push({ model: 'user', where: { organizationId: orgId } });

    let pending = steps; let removed = 0;
    for (let pass = 0; pass < 8 && pending.length; pass++) {
      const next: typeof steps = [];
      for (const s of pending) {
        try { removed += (await client[s.model].deleteMany({ where: s.where })).count; } catch { next.push(s); }
      }
      if (next.length === pending.length && pass > 0) break;
      pending = next;
    }
    if (pending.length) throw new BadRequestException(`Could not delete: ${pending.map((p) => p.model).join(', ')}`);
    await this.db.organization.delete({ where: { id: orgId } });
    await this.audit.log({ actor, action: 'client.test_deleted', entity: 'Organization', entityId: orgId, after: { email, rows: removed } });
    return { deleted: true, email, rows: removed };
  }

  /**
   * Portal-bot TEST runs of a real client (preview only): brand-approval dry runs and form checks outside a pipeline,
   * Amazon case dry runs (never sent), rejected / failed test tickets, new-listing "try" runs. Real submitted tickets,
   * mappings, listings and report files stay.
   */
  async purgeTestRuns(actor: AuthUser, input: unknown) {
    if (process.env.PREVIEW_MODE !== 'true') throw new ForbiddenException('Only on the preview environment');
    const { organizationId } = parse(z.object({ organizationId: z.string().trim().min(5) }), input);
    const runs = await this.db.portalRun.findMany({ where: { organizationId }, select: { id: true, kind: true, status: true, input: true } });
    const title = (r: { input: unknown }) => String((r.input as { title?: string } | null)?.title ?? '');
    const test = runs.filter((r) =>
      r.kind === 'FLIPKART_BRAND_APPROVAL' && r.status !== 'SUBMITTED'
      || r.kind === 'AMAZON_TICKET' && r.status !== 'SUBMITTED'
      || r.kind === 'FLIPKART_TICKET' && ['REJECTED', 'FAILED'].includes(r.status)
      || r.kind === 'FLIPKART_NEW_LISTING' && /^try:/i.test(title(r)));
    const { count } = await this.db.portalRun.deleteMany({ where: { id: { in: test.map((r) => r.id) } } });
    await this.audit.log({ actor, action: 'portal_bot.test_runs_deleted', entity: 'Organization', entityId: organizationId, organizationId, after: { count, kinds: [...new Set(test.map((r) => r.kind))] } });
    return { deleted: count, kept: runs.length - count };
  }
}
