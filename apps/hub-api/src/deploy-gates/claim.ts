import { Prisma, type Application, type Deployment, type DeploymentGate } from "@prisma/client";
import { isGitSourced } from "../applications/move-build";
import { decideGate, verdictOf, type CommitState, type GateDecision, type GateStopCode, type GateWaitCode } from "./decide";
import type { ScanRule, ScanStopCode } from "./scan/rule";
import { frozenUntil, readSettings, targetOf, type GateSettings } from "./settings";

/** The key of a deployment somebody started past the gate: `gate:<the stopped deployment>`. Only the hub makes such keys. */
export const GATE_KEY_PREFIX = "gate:";
export const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** Deployment.waitReason of a deployment that waits at the gate. */
export interface StoredGateWait {
  code: "gate";
  waits: Array<{ code: GateWaitCode; until: string | null }>;
}

const WAIT_CODES: ReadonlySet<string> = new Set<GateWaitCode>(["commit", "tests", "approval", "freeze"]);

/** Read a stored wait back (a JSON column); null when it is not one of the gate's. */
export function asGateWait(v: unknown): StoredGateWait | null {
  const o = v as { code?: unknown; waits?: unknown } | null;
  if (!o || typeof o !== "object" || o.code !== "gate" || !Array.isArray(o.waits)) return null;
  const waits = o.waits.flatMap((w: { code?: unknown; until?: unknown } | null) =>
    w && typeof w.code === "string" && WAIT_CODES.has(w.code) ? [{ code: w.code as GateWaitCode, until: typeof w.until === "string" ? w.until : null }] : [],
  );
  return waits.length ? { code: "gate", waits } : null;
}

/**
 * Deployments that run or are about to, without those that wait at the gate: such a wait can take days, and the app can be used, moved and
 * edited meanwhile like any other. Whatever changes is judged again before the deployment starts.
 */
export const NOT_AT_GATE = {
  OR: [{ status: "RUNNING" }, { waitReason: { equals: Prisma.DbNull } }, { waitReason: { path: ["code"], not: "gate" } }],
} satisfies Prisma.DeploymentWhereInput;

/** The last line of a deployment the gate stopped. */
export const STOP_LOGS: Record<GateStopCode, string> = {
  tests_failed: "Not started: the tests of this commit failed.",
  no_test_result: "Not started: there is no test result for this commit.",
  commit_unknown: "Not started: the commit could not be read from the repository, so its tests cannot be looked up.",
  approval_expired: "Not started: nobody approved it in time.",
};
/** Every reason a deployment can be stopped for at the gate. */
export const STOP_CODES = ["tests_failed", "no_test_result", "commit_unknown", "approval_expired", "vulnerable", "not_scanned"] as const satisfies readonly (GateStopCode | ScanStopCode)[];
export const REPLACED_LOG = "Replaced by a newer deployment while it waited at the gate.";

/** The commit that is known without asking anybody: the one the deployment, or else the app, is pinned to. */
export function pinnedCommit(app: Pick<Application, "gitCommit">, dep: Pick<Deployment, "commitSha">): string | null {
  const sha = (app.gitCommit || dep.commitSha || "").toLowerCase();
  return FULL_SHA.test(sha) ? sha : null;
}

type Db = Pick<Prisma.TransactionClient, "application" | "deploymentGate" | "testRun">;

export interface GateCheck {
  decision: GateDecision;
  /** The commit everything was judged for: the deployment has to build this one, not what the branch points at later. */
  commit: string | null;
}

/** Whether the gate concerns this deployment at all. Moves start what they stopped on another server; a preview follows its pull request. */
export function isGated(dep: Pick<Deployment, "kind" | "trigger" | "pastGate">, app: { isPreview: boolean }): boolean {
  return dep.kind === "DEPLOY" && dep.trigger !== "move" && !app.isPreview && !dep.pastGate;
}

/** What the image of this deployment has to be free of; null = nobody asks. Judged once it is built (scan/scan-gate.service.ts). */
export function scanRuleFor(dep: Pick<Deployment, "kind" | "trigger" | "pastGate">, app: { isPreview: boolean; deployGate: unknown }): ScanRule | null {
  return isGated(dep, app) ? (readSettings(app.deployGate)?.scan ?? null) : null;
}

/**
 * Judge the next deployment of an app. Called with the app's row locked, and it only reads and writes the database: what has to be asked
 * elsewhere (the commit a branch points at) is looked up by {@link DeployGatesService} and is read here once it is there. Null = no gate.
 */
export async function checkGate(tx: Db, appId: string, dep: Deployment, stored: unknown, now = new Date()): Promise<GateCheck | null> {
  const settings = readSettings(stored);
  if (!settings) return null;
  const app = await tx.application.findUnique({ where: { id: appId } });
  if (!app || !isGated(dep, app)) return null;

  const target = targetOf(app);
  let row = await tx.deploymentGate.findUnique({ where: { deploymentId: dep.id } });
  const asksForCommit = settings.approval || !!settings.testProfileId;
  if (row && row.target !== target) {
    // the app now deploys something else than what was looked at: it comes to the gate anew, with all the time there is for a test and an approval
    row = await tx.deploymentGate.update({ where: { deploymentId: dep.id }, data: { ...fresh(app, dep, target), approvedBy: null, approvedAt: null, forcedBy: null, forcedAt: null, toldAt: null, createdAt: now } });
  }
  if (!row && asksForCommit) row = await tx.deploymentGate.create({ data: { deploymentId: dep.id, appId, createdAt: now, ...fresh(app, dep, target) } });
  const commit = row?.commitSha ?? null;
  if (row?.forcedAt) return { decision: { verdict: "pass" }, commit };

  const decision = decideGate(settings, {
    now,
    since: row?.createdAt ?? now,
    commit: (row?.commitState as CommitState | undefined) ?? "none",
    approved: !!row?.approvedAt,
    run: await runOf(tx, app.teamId, settings, commit),
    frozenUntil: frozenUntil(settings.freezes, now),
  });
  if (decision.verdict === "wait" && !row) await tx.deploymentGate.create({ data: { deploymentId: dep.id, appId, createdAt: now, ...fresh(app, dep, target) } });
  if (decision.verdict === "stop") await tx.deploymentGate.update({ where: { deploymentId: dep.id }, data: { stopped: decision.code, toldAt: null } });
  return { decision, commit: asksForCommit ? commit : null };
}

function fresh(app: Application, dep: Deployment, target: string): Pick<DeploymentGate, "target" | "commitSha" | "commitState" | "lookups" | "lookAt"> {
  const commitSha = isGitSourced(app) ? pinnedCommit(app, dep) : null;
  return { target, commitSha, commitState: !isGitSourced(app) ? "none" : commitSha ? "known" : "looking", lookups: 0, lookAt: null };
}

/**
 * The newest run of the chosen profile for this very commit; a split run counts as one, by its parent. When that run has not come to a result
 * of its own, `verdict` is the newest one that has: a rerun that was cancelled does not wipe out the failure before it.
 */
export async function runOf(tx: Pick<Db, "testRun">, teamId: string, settings: GateSettings, commit: string | null) {
  if (!settings.testProfileId || !commit) return null;
  const where = { teamId, profileId: settings.testProfileId, commitSha: commit, parentId: null };
  const newest = await tx.testRun.findFirst({ where, orderBy: { createdAt: "desc" }, select: { id: true, state: true, result: true, revisionMatch: true } });
  if (!newest) return null;
  const own = verdictOf(newest);
  if (own) return { ...newest, verdict: own };
  const before = await tx.testRun.findFirst({
    where: { ...where, OR: [{ result: { in: ["FAILED", "TIMED_OUT"] } }, { result: "PASSED", OR: [{ revisionMatch: null }, { revisionMatch: true }] }] },
    orderBy: { createdAt: "desc" },
    select: { result: true, revisionMatch: true },
  });
  return { ...newest, verdict: before && verdictOf(before) };
}

/** The stored form of a wait. Its times are fixed points, so that a check every few seconds writes nothing new. */
export const storedWait = (d: Extract<GateDecision, { verdict: "wait" }>): StoredGateWait => ({ code: "gate", waits: d.waits.map((w) => ({ code: w.code, until: w.until?.toISOString() ?? null })) });
