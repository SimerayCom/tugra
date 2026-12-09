import { ConflictException } from "@nestjs/common";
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
    prisma.policyException.findMany({ where: { appId: app.id, revokedAt: null, expiresAt: { gt: now } }, select: { id: true, rules: true, expiresAt: true } }),
  ]);
  return {
    legacy: true,
    excusedRules: [...new Set(exceptions.flatMap((e) => e.rules))],
    graceEndsAt: settings?.policyGraceEndsAt?.toISOString() ?? null,
    now: now.toISOString(),
    // what the decision can rely on, and (filled by decideViolations) what it did rely on: the deployment records those ids
    exceptions: exceptions.map((e) => ({ id: e.id, rules: e.rules, expiresAt: e.expiresAt.toISOString() })),
    usedExceptionIds: new Set<string>(),
  };
}

/** Value-free: it names no exception, rule, path or variable. */
export const POLICY_EXCEPTION_GONE =
  "the running version of this app relies on a policy exception that has expired or been revoked, so it cannot be started or restarted; redeploy it after changing the compose file, or ask an instance admin for a new exception";

/**
 * START / RESTART gate. A deployment that went through only because an admin exception excused a critical rule recorded that
 * exception (Deployment.policyExceptionIds). The version it left running is allowed to keep running, but once any exception it relied
 * on has expired or been revoked it must not be brought back up: the next deploy is judged afresh. Throws a Conflict; reads only.
 */
export async function assertServingExceptionsActive(prisma: PrismaService, app: { servingDeploymentId?: string | null }): Promise<void> {
  if (!app.servingDeploymentId) return;
  const dep = await prisma.deployment.findUnique({ where: { id: app.servingDeploymentId }, select: { policyExceptionIds: true } });
  const ids = [...new Set(dep?.policyExceptionIds ?? [])];
  if (ids.length === 0) return;
  const live = await prisma.policyException.findMany({ where: { id: { in: ids }, revokedAt: null, expiresAt: { gt: new Date() } }, select: { id: true } });
  if (live.length < ids.length) throw new ConflictException(POLICY_EXCEPTION_GONE);
}

/** The exception ids the spec's policy decision used (empty for a new app or a deploy that needed none). */
export function usedPolicyExceptionIds(spec: { composePolicy?: { usedExceptionIds?: Set<string> } }): string[] {
  return [...(spec.composePolicy?.usedExceptionIds ?? [])];
}
