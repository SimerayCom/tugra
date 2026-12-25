import { Inject, Injectable, Optional } from "@nestjs/common";
import type { CodeParams } from "../../../core/dto";
import type { RunSnapshot, StepContext } from "../../../core/run-contract";
import { CAPABILITY_PORT, DATA_CODES, DATA_PORT, SOURCE_HOST_PORT, type CapabilityPort, type DataPort, type DataSnapshot, type SourceHostPort } from "../data-contract";
import { agentRunnerHost, migratorFlags, type MigratorPhase } from "../data-logic";
import { classifyAgentError, compOf, releaseIfOurs, type LaunchRecord } from "../handler-util";
import { MIGRATE_RUN_ROOT, buildLaunchScript, buildLauncherStatusScript, buildLauncherStopScript, parseLaunchOutput, parseLauncherStatus, type LauncherStatus, type LaunchTag } from "./migrator-launcher";
import { configuredHubUrl } from "../../../../common/hub-url";

/** Optional override of the run directory root on the source host (specs; production uses `/etc/tugra/migrate`). */
export const LAUNCHER_ROOT = Symbol("MIGRATION_RUN_LAUNCHER_ROOT");

export type RunnerFailure = { ok: false; code: string; params?: CodeParams; retryable: boolean };

/** Maximum launches of the migrator per step (a migrator that finishes without completing the work is not relaunched forever). */
export const MAX_LAUNCHES_PER_STEP = 3;
const SCRIPT_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 90_000;

/**
 * The `agent` source runner: starts, observes and stops the one-click migrator on the host the target agent lives on
 * (a same-host takeover). The migrator runs detached (see `migrator-launcher.ts`); this service only dispatches the
 * launcher scripts through the agent under the opt-in `migrate` capability and reads their results.
 */
@Injectable()
export class MigratorRunner {
  constructor(
    @Inject(SOURCE_HOST_PORT) private readonly host: SourceHostPort,
    @Inject(DATA_PORT) private readonly data: DataPort,
    @Inject(CAPABILITY_PORT) private readonly caps: CapabilityPort,
    @Optional() @Inject(LAUNCHER_ROOT) private readonly root: string = MIGRATE_RUN_ROOT,
  ) {}

  /** The agent runner needs an agent on the source host: the target itself on a same-host swap, else the one source host the hub recorded at create. */
  static available(run: RunSnapshot): boolean {
    return run.options.sourceRunner === "agent" && agentRunnerHost(run).ok;
  }

  /** The server whose agent runs the launcher scripts (`null` when the run has no usable source host: nothing is dispatched anywhere else). */
  static hostOf(run: RunSnapshot): string | null {
    const h = agentRunnerHost(run);
    return h.ok ? h.serverId : null;
  }

  /** Observe the recorded launch (read-only on the host). null = nothing launched yet, or the agent is unreachable. */
  async status(run: RunSnapshot, launch: LaunchRecord | undefined): Promise<LauncherStatus | null> {
    if (!launch) return null;
    try {
      const hostId = MigratorRunner.hostOf(run);
      if (!hostId) return null;
      const res = await this.host.run(hostId, buildLauncherStatusScript(run.id, launch.seq, this.root, launch.tag), "migrate", SCRIPT_TIMEOUT_MS);
      return parseLauncherStatus(res.output);
    } catch {
      return null; // an unreachable agent is "unknown", never "finished"
    }
  }

  /**
   * Launch one phase. Writes the launch record to the step's compensation BEFORE the effect (so a crash right after
   * still lets the next tick find the run directory), grants the capability if needed, rotates the op's token and starts
   * the detached runner.
   */
  async launch(ctx: StepContext, phase: MigratorPhase, snap: DataSnapshot): Promise<{ ok: true } | RunnerFailure> {
    const run = ctx.run;
    const runner = agentRunnerHost(run);
    if (!runner.ok || run.options.sourceRunner !== "agent") return { ok: false, code: runner.ok ? DATA_CODES.agentNeedsSameHost : runner.code, retryable: false };
    const hubBase = configuredHubUrl() ?? snap.hubBase ?? "";
    if (!hubBase) return { ok: false, code: DATA_CODES.hubUrlUnknown, retryable: false };

    const granted = await this.caps.ensureMigrate(ctx.actor.userId, runner.serverId);
    if (!granted.ok) return { ok: false, code: granted.reason === "forbidden" ? DATA_CODES.capabilityDenied : DATA_CODES.capabilityMissingTarget, retryable: false };
    const prior = compOf(ctx);
    if (granted.added) await ctx.recordCompensation({ capAdded: true });

    // `seq` only ever grows (it names a fresh run directory); the budget counts from the last explicit retry, so a human pressing
    // retry after "too-many-launches" gets a new set of attempts instead of the same refusal
    const seq = (prior.launchSeq ?? 0) + 1;
    const budgetFrom = ctx.trigger === "retry" ? (prior.launchSeq ?? 0) : (prior.launchBudgetFrom ?? 0);
    if (seq - budgetFrom > MAX_LAUNCHES_PER_STEP) return { ok: false, code: DATA_CODES.launcherFailed, params: { reason: "too-many-launches" }, retryable: true };
    const tag: LaunchTag = ctx.step.key === "DATA_FINAL" ? "final" : "seed";
    await ctx.recordCompensation({ launchSeq: seq, launchBudgetFrom: budgetFrom, launch: { seq, phase, at: ctx.now().toISOString(), tag } satisfies LaunchRecord });
    await ctx.assertLease();

    let token: string;
    try {
      token = (await this.data.issueToken(run, hubBase)).token;
    } catch {
      return { ok: false, code: DATA_CODES.launcherFailed, params: { reason: "token-refused" }, retryable: true };
    }
    let script: string;
    try {
      script = buildLaunchScript({ runId: run.id, attempt: seq, hubBase, token, flags: migratorFlags(phase, run, snap), root: this.root, tag });
    } catch {
      return { ok: false, code: DATA_CODES.launcherFailed, params: { reason: "invalid-input" }, retryable: false };
    }
    try {
      const res = await this.host.run(runner.serverId, script, "migrate", SCRIPT_TIMEOUT_MS);
      const outcome = parseLaunchOutput(res.output);
      if (outcome === "started" || outcome === "already") return { ok: true };
      return { ok: false, code: DATA_CODES.launcherFailed, params: { reason: outcome }, retryable: true };
    } catch (e) {
      const kind = classifyAgentError(e);
      return { ok: false, code: kind === "offline" ? DATA_CODES.agentOffline : kind === "forbidden" ? DATA_CODES.capabilityDenied : DATA_CODES.launcherFailed, params: { reason: kind }, retryable: true };
    }
  }

  /** Stop the migrator's own containers (abort path). Returns true when the host confirmed or there was nothing to do. */
  async stop(ctx: StepContext): Promise<boolean> {
    const run = ctx.run;
    const hostId = MigratorRunner.hostOf(run);
    if (!MigratorRunner.available(run) || !hostId) return true;
    let addedNow = false;
    try {
      const granted = await this.caps.ensureMigrate(ctx.actor.userId, hostId);
      if (!granted.ok) return false;
      addedNow = granted.added;
      const res = await this.host.run(hostId, buildLauncherStopScript(), "migrate", STOP_TIMEOUT_MS);
      return !res.output.includes("TUGRA_MIG\tfailed");
    } catch {
      return false;
    } finally {
      await releaseIfOurs(ctx, this.caps, addedNow).catch(() => undefined); // least privilege: the grant ends with the abort
    }
  }
}
