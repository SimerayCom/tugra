/**
 * The exit-code contract of the main deploy command, as ONE pure function shared by the live deploy path and
 * the hub-restart adoption path — so a recovered deploy is judged by exactly the rules the live one would have
 * applied, against the plan that was frozen when the command was dispatched (not the app's config of today).
 *
 *   0 → healthy & live (SUCCESS)
 *   3 → the new version failed its PRE-cutover health gate and the PREVIOUS one is still serving — but only the
 *       rolling/recreate scripts emit 3 with that meaning, and only when a previous live version actually existed
 *       (hadPrev); otherwise a plain hard-cutover build that happens to exit 3 is a hard failure.
 *   4 → rolling only: POST-cutover soak failed and the script already restarted the previous container → the old
 *       version is provably live again (auto-rollback).
 *   anything else → hard failure.
 *
 * Swarm service deploys (plan.swarm) use their own contract: 0 converged, 3 = Swarm auto-rolled-back to the previous
 * spec (the app is still serving), anything else failed.
 */
import { AGENT_CUT_MARK } from "../deploy/failure-reason";

export interface DeployOutcomePlan {
  rolling: boolean;
  recreate: boolean;
  isCompose: boolean;
  /** A previous SUCCESS image existed to fall back to (recreate: the prev row at dispatch; rolling: any kept image). */
  hadPrev: boolean;
  /** Swarm service deploy (the main command is the manager's `docker service` rollout). Exit 3 there means Swarm's
   *  native --update-failure-action rollback restored the previous spec — no hadPrev/rolling/recreate needed. */
  swarm?: boolean;
}

export interface DeployOutcome {
  ok: boolean;
  rolledBack: boolean;
  /** The rolling script's post-cutover watch failed and there was no previous version to go back to
   *  (`TUGRA_ROLLOUT: soak_failed_no_prev`, exit 0): the new version is left running as before, but the deploy is NOT a success
   *  (no SUCCESS row, no post-deploy hook, a failure notice). */
  keptUnhealthy: boolean;
}

/** The rolling script's own marker for "watch failed, nothing to revert to, new version kept running". */
export const SOAK_FAILED_NO_PREV = "soak_failed_no_prev";

export function decideDeployOutcome(exitCode: number, plan: DeployOutcomePlan, rolloutState: string | null = null): DeployOutcome {
  const ok = exitCode === 0;
  if (plan.swarm) return { ok, rolledBack: exitCode === 3, keptUnhealthy: false };
  if (ok && plan.rolling && !plan.isCompose && rolloutState === SOAK_FAILED_NO_PREV) return { ok: false, rolledBack: false, keptUnhealthy: true };
  let rolledBack = false;
  if (exitCode === 3 && !plan.isCompose && (plan.recreate || plan.rolling)) rolledBack = plan.hadPrev;
  if (exitCode === 4 && plan.rolling && !plan.isCompose) rolledBack = true;
  return { ok, rolledBack, keptUnhealthy: false };
}

/**
 * Everything the adoption finalizer needs to settle a deploy the way executeDeploy would have, frozen at dispatch
 * (stored as Deployment.dispatchPlan). Pure data — no secrets (tags/refs only).
 */
export interface DispatchPlan extends DeployOutcomePlan {
  v: 1;
  isGitCompose: boolean;
  /** GIT or git-compose: the deployed-commit marker in the output is trusted. */
  gitSourced: boolean;
  /** runTag(app, dep.id) for a non-compose deploy (the image tag recorded on SUCCESS); null for compose. */
  runTag: string | null;
  registryRef: string | null;
  /** The app was RUNNING before this deploy (the live path's wasRunning). */
  wasRunning: boolean;
  /** A post-deploy hook was configured at dispatch (classic path): adoption runs it after a SUCCESS, as the live
   *  path would have. */
  postDeploy: boolean;
  /** Head of the build-server phase output (GIT app with a separate build server): carries the commit marker and
   *  the build log so an adopted deploy records them like the live path. null when no build-server phase ran. */
  buildLogHead: string | null;
  /** The deploy's marker nonce (build-cap.ts isMarkNonce): the adopted output's `TUGRA_TREE=`/`TUGRA_FAILURE=` lines count only with it. Absent on older rows. */
  markNonce?: string | null;
  /** The deploy's input fingerprint (deploy/input-fingerprint.ts), recorded on SUCCESS by an adopted deploy as the live path would. Absent on older rows. */
  inputFingerprint?: string | null;
  /** The Cloudflare ranges tag the deploy's lock was rendered with (null = not locked), written to the app on SUCCESS. Absent on older rows. */
  originLockRanges?: string | null;
  /** The Authenticated Origin Pulls setting the deploy was rendered with (config-snapshot.ts originPullTag). Absent on older rows. */
  originPull?: string;
}

export function isDispatchPlan(v: unknown): v is DispatchPlan {
  const p = v as Partial<DispatchPlan> | null;
  return !!p && typeof p === "object" && p.v === 1 && typeof p.rolling === "boolean" && typeof p.recreate === "boolean" && typeof p.isCompose === "boolean" && typeof p.hadPrev === "boolean";
}

/** A row whose main command was a swarm `docker service` rollout (dispatch plan flagged `swarm`). Such a rollout is
 *  never cancellable: killing the agent's poll script would not stop Swarm rolling the service. */
export function isSwarmDispatch(row: { dispatchPlan?: unknown }): boolean {
  return isDispatchPlan(row.dispatchPlan) && row.dispatchPlan.swarm === true;
}

/** The stored deployment log is capped at this many UTF-16 units. */
export const DEPLOY_LOG_MAX = 65536;
/** How much of a post-deploy hook's output is always kept (its tail carries the TUGRA_POSTDEPLOY verdict). */
const HOOK_TAIL_KEEP = 8192;
const LOG_CUT_NOTE = "\n…(deploy output truncated to keep the post-deploy result)\n";

/**
 * The deployment log with a post-deploy hook's output appended, within DEPLOY_LOG_MAX. When both do not fit, the deploy output is cut
 * (with a note) rather than the hook's: the hook's own verdict is the last thing it prints and would otherwise be lost exactly when the
 * deploy output already filled the record (P24).
 */
export function appendHookOutput(log: string, hook: string, max = DEPLOY_LOG_MAX): string {
  const joined = `${log}\n${hook}`;
  if (joined.length <= max) return joined;
  const tail = hook.length > HOOK_TAIL_KEEP ? hook.slice(hook.length - HOOK_TAIL_KEEP) : hook;
  const room = Math.max(0, max - tail.length - LOG_CUT_NOTE.length);
  let head = log.slice(0, room);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1); // never half a character
  return `${head}${LOG_CUT_NOTE}${tail}`.slice(0, max);
}

/** How much of the end of a failed deploy's output is always kept. */
const END_KEEP = 16 * 1024;

/**
 * The log of a FAILED deploy, with its end. The agent keeps only the head of a long output, and what went wrong is at the end: when the
 * output was cut there, the last lines the live stream saw (`last`) take the place of the part of the head that does not fit with them.
 * An output that is whole but too long to store keeps its own end the same way.
 */
export function withStreamEnd(output: string, last: readonly string[] | null | undefined, max = DEPLOY_LOG_MAX): string {
  const text = output.trimEnd();
  const agentCut = text.endsWith(`\n${AGENT_CUT_MARK}`);
  if (!agentCut && output.length <= max) return output;
  const body = agentCut ? text.slice(0, -AGENT_CUT_MARK.length - 1) : text;
  const own = body.slice(-Math.min(END_KEEP, Math.floor(max / 2)));
  const end = agentCut ? (last ?? []).join("\n") : own.slice(own.indexOf("\n") + 1);
  if (!end) return output.slice(0, max);
  const head = body.slice(0, Math.max(0, max - end.length - AGENT_CUT_MARK.length - 2));
  return `${head.slice(0, head.lastIndexOf("\n") + 1)}${AGENT_CUT_MARK}\n${end}`; // whole lines only on both sides of the cut
}

/** The log line a deploy kept running after a failed watch carries, so the record says why it is FAILED while still serving. */
export const KEPT_UNHEALTHY_NOTE =
  "TUGRA: the new version failed its post-cutover health watch and there was no previous version to go back to. It was left running so the app is not down, but this deploy did not succeed: check the app and deploy a fix.";

export function withKeptUnhealthyNote(logs: string, kept: boolean): string {
  return kept ? `${logs.slice(0, DEPLOY_LOG_MAX - KEPT_UNHEALTHY_NOTE.length - 1)}\n${KEPT_UNHEALTHY_NOTE}` : logs;
}

