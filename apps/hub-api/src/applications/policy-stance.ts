import type { PrismaService } from "../prisma/prisma.service";
import type { ComposePolicyStance } from "../deploy/compose-policy-rules";

/**
 * The enforcement stance of ONE app, read at deploy time: is it a new app (strict), or an existing one with admin exceptions
 * that have not expired and a grace date that has not passed? See compose-policy-rules.ts. Revoked and expired exceptions are
 * never returned.
 */
export async function loadPolicyStance(prisma: PrismaService, app: { id: string; policyLegacy?: boolean }): Promise<ComposePolicyStance> {
  const now = new Date();
  if (!app.policyLegacy) return { legacy: false, excusedRules: [], graceEndsAt: null, now: now.toISOString() };
  const [settings, exceptions] = await Promise.all([
    prisma.instanceSettings.findUnique({ where: { id: "singleton" }, select: { policyGraceEndsAt: true } }),
    prisma.policyException.findMany({ where: { appId: app.id, revokedAt: null, expiresAt: { gt: now } }, select: { rules: true } }),
  ]);
  return {
    legacy: true,
    excusedRules: [...new Set(exceptions.flatMap((e) => e.rules))],
    graceEndsAt: settings?.policyGraceEndsAt?.toISOString() ?? null,
    now: now.toISOString(),
  };
}
