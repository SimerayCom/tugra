import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { Prisma, type TestLease, type TestRun, type TestWorker } from "@prisma/client";
import { AgentDisconnectedException, AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { maskLogText } from "../applications/log-mask";
import { AuditService } from "../audit/audit.service";
import { mapLimit } from "../importer/sources/map-limit";
import { PrismaService } from "../prisma/prisma.service";
import type { EndReason, RunResult, WaitReason } from "./dto";
import { TEST_EXECUTOR, type AttemptRef, type TestExecutor } from "./test-executor";

const BUSY_TICK_MS = 5_000;
const IDLE_TICK_MS = 30_000;
const AT_ONCE = 8;
/** A run whose worker went away before the test began is put back in the queue this many times in all. */
export const MAX_ATTEMPTS = 3;
/** Cleanups that answered "something is left", or could not be read, before the worker is closed for new runs. */
export const CLEAN_TRIES = 3;
/** No answer about a running test for this long: its verdict will not be known. */
export const LOST_MS = 10 * 60_000;
/** The same before the test was confirmed to have begun. */
export const START_LOST_MS = 2 * 60_000;
/** The worker's own watch stops a test at its limit; the hub gives it this long before it does so itself. */
const TIMEOUT_SLACK_MS = 30_000;
/** A run that has waited this long is not overtaken any more by smaller ones behind it. */
const AGING_MS = 10 * 60_000;
const UNVERIFIED_RETRY_MS = 60_000;
const QUEUE_LOOK = 200;
const KEEP_MS = 30 * 24 * 3_600_000;
const PRUNE_EVERY_MS = 3_600_000;
const OUTPUT_MAX = 60_000;

type Held = TestLease & { run: TestRun };
export type WorkerRow = TestWorker & { server: { name: string; teamId: string } };
export interface Need {
  teamId: string;
  cpuMilli: number;
  memMb: number;
}

/** What is stored of a test's output: its end, without terminal colours or NUL (which Postgres refuses), with credentials masked. */
export function cleanOutput(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u0000/g, "");
  return maskLogText(text, []).slice(-OUTPUT_MAX);
}

/**
 * Moves test runs along. PostgreSQL is the only record: every step reads what is there, asks the worker, and writes under the condition that
 * the run is still in the state and attempt it was read in. So a hub that stops anywhere continues from the rows when it is back, two passes at
 * once do no harm, and an answer about an older attempt changes nothing.
 *
 * The verdict of a test and the state of its cleanup are two things. A worker's room is given back only when the worker, asked, says that
 * nothing of the attempt is left. When it keeps saying otherwise it is quarantined: it takes no new run until that is settled, and the
 * engine keeps asking.
 */
@Injectable()
export class TestEngineService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TestEngineService.name);
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private pass: Promise<void> | null = null;
  private again = false;
  private prunedAt = 0;
  private readonly askedAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(TEST_EXECUTOR) private readonly executor: TestExecutor,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return; // specs call tick()
    this.plan(IDLE_TICK_MS);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.pass?.catch(() => undefined);
  }

  /** Something changed: look now instead of at the next tick. */
  kick(): void {
    if (process.env.NODE_ENV === "test" || this.stopped) return;
    this.plan(0);
  }

  private plan(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick()
        .catch((e) => this.logger.warn(`test run pass failed: ${e instanceof Error ? e.message : e}`))
        .then(() => this.busy())
        .then((busy) => this.plan(busy ? BUSY_TICK_MS : IDLE_TICK_MS), () => this.plan(IDLE_TICK_MS));
    }, ms);
    this.timer.unref();
  }

  private async busy(): Promise<boolean> {
    return (await this.prisma.testRun.count({ where: { state: { not: "FINISHED" } } })) > 0;
  }

  async enabled(): Promise<boolean> {
    return (await this.prisma.testEngineSettings.findUnique({ where: { id: "singleton" } }))?.enabled ?? false;
  }

  /** One pass; a call while one runs makes it go round once more. */
  async tick(): Promise<void> {
    if (this.pass) {
      this.again = true;
      return this.pass;
    }
    this.pass = (async () => {
      do {
        this.again = false;
        await this.once();
      } while (this.again && !this.stopped);
    })().finally(() => (this.pass = null));
    return this.pass;
  }

  private async once(): Promise<void> {
    const held = await this.prisma.testLease.findMany({ where: { releasedAt: null }, include: { run: true } });
    await mapLimit(held, AT_ONCE, async (l) => {
      try {
        await this.advance(l);
      } catch (e) {
        this.logger.warn(`test run ${l.runId}: ${e instanceof Error ? e.message : e}`);
      }
    });
    await this.settleOrphans();
    await this.settleCancelled();
    // Turned off: what runs is seen through to its cleanup, nothing new starts.
    if (await this.enabled()) await this.schedule();
    else await this.prisma.testRun.updateMany({ where: { state: "QUEUED", OR: [{ reason: null }, { reason: { not: "engine_off" } }] }, data: { reason: "engine_off" } });
    if (Date.now() - this.prunedAt > PRUNE_EVERY_MS) {
      this.prunedAt = Date.now();
      await this.prisma.testRun.deleteMany({ where: { state: "FINISHED", finishedAt: { lt: new Date(Date.now() - KEEP_MS) }, leases: { none: { releasedAt: null } } } });
    }
  }

  // ---- one attempt ----

  private async advance(l: Held): Promise<void> {
    const current = l.run.attempt === l.attempt;
    if (current && l.run.state === "STARTING") return this.begin(l);
    if (current && l.run.state === "RUNNING") return this.watch(l);
    return this.clean(l);
  }

  private ref(l: Held): AttemptRef {
    return { run: l.runId, attempt: l.attempt };
  }

  private async begin(l: Held): Promise<void> {
    const r = l.run;
    if (r.cancelRequestedAt) return this.end(l, "CANCELLED", null);
    let a;
    try {
      // The same attempt asked for twice is one container: after a restart this finds the one that is there.
      a = await this.executor.start(l.serverId, { ...this.ref(l), image: r.image, commit: r.commitSha, command: r.command, cpuMilli: r.cpuMilli, memMb: r.memMb, scratchMb: r.scratchMb, pids: r.pids, timeoutSec: r.timeoutSec });
    } catch (e) {
      if (Date.now() - l.seenAt.getTime() < START_LOST_MS) return;
      this.logger.warn(`test run ${r.id}: worker ${l.serverId} did not start it: ${e instanceof Error ? e.message : e}`);
      return this.putBack(l, "worker_lost");
    }
    if (!a.ok) {
      if (a.reason === "no_docker") return this.putBack(l, a.reason);
      return this.end(l, "ERROR", a.reason, { output: cleanOutput(a.detail) || null, ...(a.reason === "revision_mismatch" ? { revisionMatch: false } : {}) });
    }
    const now = new Date();
    await this.prisma.testRun.updateMany({ where: { id: r.id, attempt: l.attempt, state: "STARTING" }, data: { state: "RUNNING", startedAt: now, revisionMatch: a.revisionMatch } });
    await this.prisma.testLease.updateMany({ where: { id: l.id }, data: { seenAt: now } });
  }

  /** The test never began here. A container has no network and no volume, so an attempt that did begin unseen changed nothing outside itself. */
  private async putBack(l: Held, reason: EndReason): Promise<void> {
    if (l.attempt >= MAX_ATTEMPTS) return this.end(l, "ERROR", reason);
    await this.prisma.testRun.updateMany({ where: { id: l.runId, attempt: l.attempt, state: "STARTING" }, data: { state: "QUEUED", reason: null } });
    await this.clean(l);
  }

  private async watch(l: Held): Promise<void> {
    const r = l.run;
    if (r.cancelRequestedAt) return this.end(l, "CANCELLED", null, { output: await this.output(l) });
    const late = !!r.startedAt && Date.now() > r.startedAt.getTime() + r.timeoutSec * 1000 + TIMEOUT_SLACK_MS;
    let s;
    let output = "";
    try {
      s = await this.executor.status(l.serverId, this.ref(l));
      if (s.state === "ended") output = cleanOutput(await this.executor.logs(l.serverId, this.ref(l)));
    } catch (e) {
      if (Date.now() - l.seenAt.getTime() < LOST_MS) return;
      this.logger.warn(`test run ${r.id}: no answer from worker ${l.serverId}: ${e instanceof Error ? e.message : e}`);
      return this.end(l, "ERROR", "worker_lost");
    }
    await this.prisma.testLease.updateMany({ where: { id: l.id }, data: { seenAt: new Date() } });
    if (s.state === "missing") return this.end(l, "ERROR", "container_lost");
    if (s.state === "running") {
      const more = {
        ...(s.cpuMs !== null && BigInt(s.cpuMs) > (r.cpuMs ?? 0n) ? { cpuMs: BigInt(s.cpuMs) } : {}),
        ...(s.memPeakBytes !== null && BigInt(s.memPeakBytes) > (r.memPeakBytes ?? 0n) ? { memPeakBytes: BigInt(s.memPeakBytes) } : {}),
      };
      if (Object.keys(more).length) await this.prisma.testRun.updateMany({ where: { id: r.id, attempt: l.attempt, state: "RUNNING" }, data: more });
      if (late) return this.end(l, "TIMED_OUT", null, { output: await this.output(l) });
      return;
    }
    const at = { output, exitCode: s.exitCode };
    if (s.exitCode === null) return this.end(l, "ERROR", "container_lost", at);
    if (s.exitCode === 0) return this.end(l, "PASSED", null, at);
    if (s.oom) return this.end(l, "FAILED", "out_of_memory", at);
    // killed at its limit by the worker's own watch
    if (s.exitCode === 137 && s.ranMs !== null && s.ranMs >= r.timeoutSec * 1000 - 1000) return this.end(l, "TIMED_OUT", null, at);
    return this.end(l, "FAILED", null, at);
  }

  private async output(l: Held): Promise<string | null> {
    try {
      return cleanOutput(await this.executor.logs(l.serverId, this.ref(l)));
    } catch {
      return null; // the verdict does not wait for it
    }
  }

  /** Write the verdict once, for the attempt it belongs to, and start cleaning up. */
  private async end(l: Held, result: RunResult, reason: EndReason | null, more: Prisma.TestRunUpdateManyMutationInput = {}): Promise<void> {
    await this.prisma.testRun.updateMany({
      where: { id: l.runId, attempt: l.attempt, state: { in: ["STARTING", "RUNNING"] }, result: null },
      data: { ...more, state: "CLEANING", result, reason, endedAt: new Date() },
    });
    await this.clean(l);
  }

  // ---- cleanup ----

  private async clean(l: Held): Promise<void> {
    if (l.cleanTries >= CLEAN_TRIES && Date.now() - (this.askedAt.get(l.id) ?? 0) < UNVERIFIED_RETRY_MS) return;
    this.askedAt.set(l.id, Date.now());
    let left;
    try {
      left = await this.executor.cleanup(l.serverId, this.ref(l));
    } catch (e) {
      // Away is not a failed cleanup: it takes no run while it is away, and is asked again when it is back.
      if (e instanceof AgentOfflineException || e instanceof AgentDisconnectedException) return;
      return this.unverified(l, e instanceof Error ? e.message : String(e));
    }
    if (left.containers + left.volumes + left.networks > 0) return this.unverified(l, `${left.containers} container(s), ${left.volumes} volume(s), ${left.networks} network(s) left`);
    const at = new Date();
    const [released] = await this.prisma.$transaction([
      this.prisma.testLease.updateMany({ where: { id: l.id, releasedAt: null }, data: { releasedAt: at, receipt: { ...left, at: at.toISOString() } } }),
      this.prisma.testRun.updateMany({ where: { id: l.runId, attempt: l.attempt, state: "CLEANING" }, data: { state: "FINISHED", finishedAt: at } }),
    ]);
    this.askedAt.delete(l.id);
    if (released.count && l.cleanTries >= CLEAN_TRIES) await this.reopen(l.serverId);
  }

  private async unverified(l: Held, why: string): Promise<void> {
    this.logger.warn(`test run ${l.runId}: cleanup on ${l.serverId} is not verified: ${why}`);
    const { cleanTries } = await this.prisma.testLease.update({ where: { id: l.id }, data: { cleanTries: { increment: 1 } }, select: { cleanTries: true } });
    if (cleanTries < CLEAN_TRIES) return;
    const closed = await this.prisma.testWorker.updateMany({ where: { serverId: l.serverId, quarantinedAt: null }, data: { quarantinedAt: new Date(), quarantineReason: why.slice(0, 500) } });
    if (closed.count) await this.log("test_worker.quarantine", l.serverId, { runId: l.runId, attempt: l.attempt });
  }

  /** The last unsettled attempt on a quarantined worker is proven gone: it takes runs again. */
  private async reopen(serverId: string): Promise<void> {
    if (await this.prisma.testLease.count({ where: { serverId, releasedAt: null, cleanTries: { gte: CLEAN_TRIES } } })) return;
    const opened = await this.prisma.testWorker.updateMany({ where: { serverId, quarantinedAt: { not: null } }, data: { quarantinedAt: null, quarantineReason: null } });
    if (opened.count) await this.log("test_worker.reopen", serverId, {});
  }

  private async log(action: string, target: string, meta: Record<string, unknown>): Promise<void> {
    await this.audit.log({ actor: "system", action, target, meta }).catch((e) => this.logger.warn(`could not write the audit entry ${action}: ${e instanceof Error ? e.message : e}`));
  }

  /** The worker of a run was removed from Tugra, and its room with it: there is nobody left to ask. */
  private async settleOrphans(): Promise<void> {
    const gone = { state: { in: ["STARTING", "RUNNING", "CLEANING"] }, leases: { none: { releasedAt: null } } } satisfies Prisma.TestRunWhereInput;
    const now = new Date();
    await this.prisma.testRun.updateMany({ where: { ...gone, result: null }, data: { state: "FINISHED", result: "ERROR", reason: "worker_removed", endedAt: now, finishedAt: now } });
    await this.prisma.testRun.updateMany({ where: { ...gone, state: "CLEANING" }, data: { state: "FINISHED", finishedAt: now } });
  }

  /** A cancelled run that waits holds nothing: it is over. */
  async settleCancelled(): Promise<void> {
    const now = new Date();
    await this.prisma.testRun.updateMany({ where: { state: "QUEUED", cancelRequestedAt: { not: null } }, data: { state: "FINISHED", result: "CANCELLED", reason: null, endedAt: now, finishedAt: now } });
  }

  // ---- the queue ----

  /** The workers opened for these teams. One whose server changed hands since is not among them. */
  async workersOf(teamIds: string[]): Promise<WorkerRow[]> {
    const rows = await this.prisma.testWorker.findMany({ where: { teamId: { in: teamIds }, enabled: true }, include: { server: { select: { name: true, teamId: true } } } });
    return rows.filter((w) => w.server.teamId === w.teamId);
  }

  /** Why each of these workers cannot take the run now (null: it can), apart from the room others hold on it. */
  async waits(need: Need, workers: WorkerRow[], seen = new Map<string, Promise<WaitReason | null>>()): Promise<{ worker: WorkerRow; wait: WaitReason | null }[]> {
    return Promise.all(
      workers
        .filter((w) => w.teamId === need.teamId)
        .map(async (worker) => {
          if (need.cpuMilli > worker.cpuMilli || need.memMb > worker.memMb) return { worker, wait: "too_large" as const };
          if (worker.quarantinedAt) return { worker, wait: "quarantined" as const };
          const key = `${worker.serverId} ${need.memMb}`;
          if (!seen.has(key)) seen.set(key, this.executor.unavailable(worker.serverId, need.memMb));
          return { worker, wait: await seen.get(key)! };
        }),
    );
  }

  /** The one reason to show for a run that no worker takes: the one closest to being solved by itself. */
  static reasonOf(waits: { wait: WaitReason | null }[]): WaitReason | null {
    if (waits.length === 0) return "no_worker";
    if (waits.some((w) => w.wait === null)) return null;
    const order: WaitReason[] = ["no_room", "server_busy", "quarantined", "offline", "agent_outdated", "not_granted", "too_large"];
    return order.find((o) => waits.some((w) => w.wait === o)) ?? "no_worker";
  }

  private async schedule(): Promise<void> {
    const queue = await this.prisma.testRun.findMany({ where: { state: "QUEUED" }, orderBy: [{ priority: "asc" }, { createdAt: "asc" }, { id: "asc" }], take: QUEUE_LOOK });
    if (queue.length === 0) return;
    const workers = await this.workersOf([...new Set(queue.map((r) => r.teamId))]);
    const seen = new Map<string, Promise<WaitReason | null>>();
    const holding = new Set<string>(); // teams whose oldest run waits for room that smaller ones must not take from under it
    for (const run of queue) {
      let reason: WaitReason | null;
      if (holding.has(run.teamId)) reason = "waiting_turn";
      else {
        const waits = await this.waits(run, workers, seen);
        reason = TestEngineService.reasonOf(waits);
        if (reason === null) {
          reason = "no_room";
          for (const w of waits.filter((x) => x.wait === null).map((x) => x.worker)) {
            const got = await this.reserve(run, w.serverId);
            if (got === "full") continue;
            reason = null; // taken, or no longer waiting
            break;
          }
          if (reason && Date.now() - run.createdAt.getTime() > AGING_MS) holding.add(run.teamId);
        }
      }
      if (reason === null) this.again = true; // go on with it at once
      else if (reason !== run.reason) await this.prisma.testRun.updateMany({ where: { id: run.id, state: "QUEUED", attempt: run.attempt }, data: { reason } });
    }
  }

  /**
   * Take the room for one attempt. The worker's row is locked while what is held on it is added up, so two reservations at the same moment
   * cannot both see the last free place; the run is claimed in the same transaction, so it cannot be in two places either.
   */
  async reserve(run: Pick<TestRun, "id" | "attempt" | "cpuMilli" | "memMb">, serverId: string): Promise<"taken" | "full" | "gone"> {
    return this.prisma.$transaction(async (tx) => {
      const [w] = await tx.$queryRaw<{ cpuMilli: number; memMb: number; maxRuns: number }[]>`
        SELECT "cpuMilli", "memMb", "maxRuns" FROM "TestWorker" WHERE "serverId" = ${serverId} AND "enabled" AND "quarantinedAt" IS NULL FOR UPDATE`;
      if (!w) return "full";
      const held = await tx.testLease.aggregate({ where: { serverId, releasedAt: null }, _sum: { cpuMilli: true, memMb: true }, _count: true });
      if (held._count >= w.maxRuns || (held._sum.cpuMilli ?? 0) + run.cpuMilli > w.cpuMilli || (held._sum.memMb ?? 0) + run.memMb > w.memMb) return "full";
      const claimed = await tx.testRun.updateMany({ where: { id: run.id, state: "QUEUED", attempt: run.attempt }, data: { state: "STARTING", attempt: run.attempt + 1, reason: null } });
      if (claimed.count === 0) return "gone";
      await tx.testLease.create({ data: { runId: run.id, attempt: run.attempt + 1, serverId, cpuMilli: run.cpuMilli, memMb: run.memMb } });
      return "taken";
    });
  }
}
