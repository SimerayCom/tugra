import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { MAX_EXCEPTION_DAYS, type GrantPolicyExceptionInput } from "./dto";

export interface PolicyExceptionView {
  id: string;
  appId: string;
  appName: string | null;
  rules: string[];
  reason: string;
  grantedBy: string;
  grantedAt: string;
  expiresAt: string;
  status: "active" | "expired" | "revoked";
}

/**
 * Time-boxed exceptions to the compose policy for EXISTING apps. Instance owner only (the controller), recorded, audited, and
 * with a visible expiry: never longer than 30 days, never for a new app, never for a warning (warnings have the grace window),
 * and never extended in place - a further exception is a new record with a new reason and a new audit entry.
 */
@Injectable()
export class PolicyExceptionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async grant(adminId: string, input: GrantPolicyExceptionInput): Promise<PolicyExceptionView> {
    const app = await this.prisma.application.findUnique({ where: { id: input.appId }, select: { id: true, name: true, policyLegacy: true } });
    if (!app) throw new NotFoundException("application not found");
    if (!app.policyLegacy) throw new BadRequestException("this app was created under the policy: it is enforced from its first deploy and has no exception path");
    if (input.days > MAX_EXCEPTION_DAYS) throw new BadRequestException(`an exception lasts at most ${MAX_EXCEPTION_DAYS} days`);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + input.days * 86_400_000);
    const rules = [...new Set(input.rules)].sort();
    const row = await this.prisma.policyException.create({ data: { appId: app.id, rules, reason: input.reason, grantedBy: adminId, grantedAt: now, expiresAt } });
    await this.audit.log({ actor: adminId, action: "policy.exception.granted", target: app.id, meta: { exceptionId: row.id, rules, reason: input.reason, days: input.days, expiresAt: expiresAt.toISOString() } });
    return this.view(row, app.name, now);
  }

  async revoke(adminId: string, id: string): Promise<void> {
    const row = await this.prisma.policyException.findUnique({ where: { id } });
    if (!row || row.revokedAt) throw new NotFoundException("exception not found");
    await this.prisma.policyException.update({ where: { id }, data: { revokedAt: new Date(), revokedBy: adminId } });
    await this.audit.log({ actor: adminId, action: "policy.exception.revoked", target: row.appId, meta: { exceptionId: id, rules: row.rules } });
  }

  /** Active exceptions, plus the ones that ended in the last 30 days (so an expiry is never silent). */
  async list(): Promise<PolicyExceptionView[]> {
    const now = new Date();
    const since = new Date(now.getTime() - 30 * 86_400_000);
    const rows = await this.prisma.policyException.findMany({ where: { OR: [{ expiresAt: { gt: since } }, { revokedAt: { gt: since } }] }, orderBy: { expiresAt: "asc" }, take: 500 });
    const apps = await this.prisma.application.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.appId))] } }, select: { id: true, name: true } });
    const names = new Map(apps.map((a) => [a.id, a.name]));
    return rows.map((r) => this.view(r, names.get(r.appId) ?? null, now));
  }

  private view(r: { id: string; appId: string; rules: string[]; reason: string; grantedBy: string; grantedAt: Date; expiresAt: Date; revokedAt: Date | null }, appName: string | null, now: Date): PolicyExceptionView {
    return {
      id: r.id,
      appId: r.appId,
      appName,
      rules: r.rules,
      reason: r.reason,
      grantedBy: r.grantedBy,
      grantedAt: r.grantedAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      status: r.revokedAt ? "revoked" : r.expiresAt > now ? "active" : "expired",
    };
  }
}
