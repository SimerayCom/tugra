import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type TestProfile, type TestRun } from "@prisma/client";
import { createHash } from "node:crypto";
import { AuditService } from "../audit/audit.service";
import { canAccessProject, isScoped, TeamAccessService } from "../common/team-access.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  NO_ROOM_FOR_SHARD_WORD,
  PRIORITIES,
  priorityName,
  roomForShardWord,
  type CreateTestProfileInput,
  type ListTestRunsInput,
  type PlanTestRunInput,
  type PriorityName,
  type RunResult,
  type RunState,
  type SaveTestProfileInput,
  type SaveTestWorkerInput,
  type SubmitTestRunInput,
  type SubmittedTestRunView,
  type TestArch,
  type TestOs,
  type TestPlanView,
  type TestProfileView,
  type TestResultsView,
  type TestRunListView,
  type TestRunView,
  type TestWorkerView,
  type WaitReason,
} from "./dto";
import { shardCommands, type FileTime, type ShardReport } from "./shards";
import { describeLiving, isFree, livesOn } from "./test-worker-role";
import { archOf, MAX_OPEN_RUNS, TestEngineService, waitedUntil } from "./test-engine.service";

const HISTORY = 20;

const LAST_LEASE = {
  leases: { orderBy: { attempt: "desc" }, take: 1, select: { attempt: true, serverId: true, releasedAt: true, cleanTries: true, worker: { select: { server: { select: { name: true, teamId: true } } } } } },
  parts: {
    orderBy: { shardIndex: "asc" },
    select: {
      shardIndex: true, state: true, result: true, reason: true, attempt: true, startedAt: true, endedAt: true,
      leases: { orderBy: { attempt: "desc" }, select: { releasedAt: true, cleanTries: true, worker: { select: { server: { select: { name: true, teamId: true } } } } } },
    },
  },
} satisfies Prisma.TestRunInclude;
type RunRow = Prisma.TestRunGetPayload<{ include: typeof LAST_LEASE }>;

const isDuplicate = (e: unknown): boolean => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
const iso = (d: Date | null): string | null => d?.toISOString() ?? null;

type Spec = Pick<TestRun, "profileId" | "image" | "os" | "arch" | "commitSha" | "command" | "cpuMilli" | "memMb" | "scratchMb" | "pids" | "timeoutSec">;
/** What decides the outcome of a run, in a fixed order: the same digest means the same thing would run. */
export function inputDigest(s: Spec, shards = 1): string {
  return createHash("sha256").update(JSON.stringify([s.profileId, s.image, s.os, s.arch, s.commitSha, s.command, s.cpuMilli, s.memMb, s.scratchMb, s.pids, s.timeoutSec, ...(shards > 1 ? [shards] : [])])).digest("hex");
}

/** Test runs as people and their tools see them: profiles, submissions, results and workers. The engine moves them along. */
@Injectable()
export class TestRunsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly engine: TestEngineService,
  ) {}

  // ---- the owner's switch ----

  async settings(): Promise<{ enabled: boolean }> {
    return { enabled: await this.engine.enabled() };
  }

  async setEnabled(userId: string, enabled: boolean): Promise<{ enabled: boolean }> {
    await this.prisma.testEngineSettings.upsert({ where: { id: "singleton" }, create: { id: "singleton", enabled }, update: { enabled } });
    await this.audit.log({ actor: userId, action: "instance.test_engine.update", target: "test-engine", meta: { enabled } });
    this.engine.kick();
    return { enabled };
  }

  // ---- profiles ----

  async listProfiles(userId: string, teamId?: string): Promise<TestProfileView[]> {
    const rows = await this.prisma.testProfile.findMany({ where: await this.visible(userId, teamId), orderBy: [{ name: "asc" }, { id: "asc" }] });
    return rows.map(profileView);
  }

  async createProfile(userId: string, input: CreateTestProfileInput): Promise<TestProfileView> {
    const { teamId, ...p } = input;
    await this.access.requirePermission(userId, teamId, "apps:config");
    await this.checkProject(userId, teamId, p.projectId);
    const row = await this.saved(() => this.prisma.testProfile.create({ data: { ...p, teamId, priority: PRIORITIES[p.priority] } }));
    await this.audit.log({ actor: userId, action: "test_profile.create", target: row.id, teamId, meta: { name: row.name, image: row.image } });
    return profileView(row);
  }

  async updateProfile(userId: string, id: string, input: SaveTestProfileInput): Promise<TestProfileView> {
    const old = await this.profile(userId, id);
    await this.access.requirePermission(userId, old.teamId, "apps:config");
    await this.checkProject(userId, old.teamId, input.projectId);
    if ((input.shards ?? old.shards) > 1 && !roomForShardWord(input.command)) throw new BadRequestException(`command: ${NO_ROOM_FOR_SHARD_WORD}`);
    const row = await this.saved(() => this.prisma.testProfile.update({ where: { id }, data: { ...input, priority: PRIORITIES[input.priority] } }));
    await this.audit.log({ actor: userId, action: "test_profile.update", target: id, teamId: old.teamId, meta: { name: row.name, image: row.image } });
    return profileView(row);
  }

  async deleteProfile(userId: string, id: string): Promise<void> {
    const old = await this.profile(userId, id);
    await this.access.requirePermission(userId, old.teamId, "apps:config");
    await this.prisma.testProfile.delete({ where: { id } });
    await this.audit.log({ actor: userId, action: "test_profile.delete", target: id, teamId: old.teamId, meta: { name: old.name } });
  }

  // ---- runs ----

  async plan(userId: string, input: PlanTestRunInput): Promise<TestPlanView> {
    const p = await this.profile(userId, input.profileId);
    const spec = specOf(p, input);
    const [enabled, workers, queuedAhead, done, previous] = await Promise.all([
      this.engine.enabled(),
      this.engine.workersOf([p.teamId]),
      this.prisma.testRun.count({ where: { teamId: p.teamId, state: "QUEUED", priority: { lte: p.priority } } }),
      this.prisma.testRun.findMany({
        where: { profileId: p.id, parentId: null, state: "FINISHED", result: { in: ["PASSED", "FAILED"] }, startedAt: { not: null }, endedAt: { not: null } },
        orderBy: { createdAt: "desc" },
        take: HISTORY,
        select: { startedAt: true, endedAt: true },
      }),
      this.prisma.testRun.findFirst({
        where: { teamId: p.teamId, parentId: null, inputDigest: inputDigest(spec, p.shards), result: { in: ["PASSED", "FAILED"] }, endedAt: { not: null } },
        orderBy: { endedAt: "desc" },
        select: { id: true, result: true, endedAt: true },
      }),
    ]);
    const waits = await this.engine.waits(p, workers);
    const room = await this.heldOn(workers.map((w) => w.serverId));
    const now = waits.map(({ worker: w, wait }) => {
      const h = room.get(w.serverId) ?? { cpuMilli: 0, memMb: 0, runs: 0 };
      const full = h.runs >= w.maxRuns || h.cpuMilli + p.cpuMilli > w.cpuMilli || h.memMb + p.memMb > w.memMb;
      return { serverId: w.serverId, name: w.server.name, wait: wait ?? (full ? ("no_room" as const) : null) };
    });
    const secs = done.map((r) => (r.endedAt!.getTime() - r.startedAt!.getTime()) / 1000).sort((a, b) => a - b);
    const at = (q: number): number => Math.round(secs[Math.min(secs.length - 1, Math.ceil(q * secs.length) - 1)] * 10) / 10;
    return {
      enabled,
      profileId: p.id,
      profileName: p.name,
      image: spec.image,
      commit: spec.commitSha,
      command: p.command,
      cpuMilli: p.cpuMilli,
      memMb: p.memMb,
      timeoutSec: p.timeoutSec,
      priority: priorityName(p.priority),
      wait: enabled ? TestEngineService.reasonOf(now) : "engine_off",
      queuedAhead,
      workers: now,
      history: secs.length ? { runs: secs.length, medianSec: at(0.5), p95Sec: at(0.95) } : null,
      previous: previous ? { id: previous.id, result: previous.result as RunResult, endedAt: previous.endedAt!.toISOString() } : null,
    };
  }

  async submit(userId: string, input: SubmitTestRunInput): Promise<SubmittedTestRunView> {
    const p = await this.profile(userId, input.profileId);
    await this.access.requirePermission(userId, p.teamId, "apps:deploy");
    const spec = specOf(p, input);
    const digest = inputDigest(spec, p.shards);
    // Asked before: the answer is that run, also when the engine was turned off or the profile edited since.
    const known = await this.byKey(p.teamId, input.idempotencyKey);
    if (known) return this.duplicate(userId, known, digest, p.id, input);
    if (!(await this.engine.enabled())) throw new ConflictException({ message: "test runs are turned off on this Tugra", code: "TEST_ENGINE_OFF" });
    const split = p.shards > 1;
    if ((await this.prisma.testRun.count({ where: { teamId: p.teamId, state: { not: "FINISHED" } } })) + (split ? 1 + p.shards : 1) > MAX_OPEN_RUNS) {
      throw new ConflictException({ message: `this team already has ${MAX_OPEN_RUNS} unfinished test runs`, code: "TEST_QUEUE_FULL" });
    }
    const data = { ...spec, teamId: p.teamId, projectId: p.projectId, profileName: p.name, priority: p.priority, idempotencyKey: input.idempotencyKey, inputDigest: digest, requestedBy: userId };
    // The run that was asked for holds no room and is never scheduled: its parts are, like any other run. A key cannot hold a "#", so theirs are free.
    const parts = split ? shardCommands(p.command, p.shards, await this.fileTimes(p.id)).map((command, i) => ({ ...data, command, shardIndex: i, idempotencyKey: `${input.idempotencyKey}#${i}` })) : [];
    let row: RunRow;
    try {
      row = await this.prisma.testRun.create({
        data: split ? { ...data, state: "RUNNING", shardCount: p.shards, parts: { create: parts } } : data,
        include: LAST_LEASE,
      });
    } catch (e) {
      if (!isDuplicate(e)) throw e;
      const other = await this.byKey(p.teamId, input.idempotencyKey); // the same key at the same moment
      if (!other) throw e;
      return this.duplicate(userId, other, digest, p.id, input);
    }
    await this.audit.log({ actor: userId, action: "test_run.submit", target: row.id, teamId: p.teamId, meta: { profile: p.name, commit: row.commitSha, image: row.image } });
    this.engine.kick();
    return { ...runView(row, true), duplicate: false };
  }

  async list(userId: string, q: ListTestRunsInput): Promise<TestRunListView> {
    const where: Prisma.TestRunWhereInput = {
      ...(await this.visible(userId, q.teamId)),
      parentId: null,
      ...(q.profileId ? { profileId: q.profileId } : {}),
      ...(q.state ? { state: q.state === "finished" ? "FINISHED" : { not: "FINISHED" } } : {}),
    };
    const [enabled, perms, rows] = await Promise.all([
      this.engine.enabled(),
      this.access.permissionsByTeam(userId),
      this.prisma.testRun.findMany({ where, include: LAST_LEASE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) }),
    ]);
    const page = rows.slice(0, q.limit);
    return { enabled, runs: page.map((r) => runView(r, !!perms.get(r.teamId)?.has("apps:deploy"))), nextCursor: rows.length > q.limit ? page[page.length - 1].id : null };
  }

  async get(userId: string, id: string): Promise<TestRunView> {
    const r = await this.run(userId, id);
    return runView(r, await this.mayDeploy(userId, r.teamId));
  }

  async results(userId: string, id: string): Promise<TestResultsView> {
    const r = await this.run(userId, id);
    // What a test prints is read by whoever may run it, like an app's logs are by whoever may configure it.
    await this.access.requirePermission(userId, r.teamId, "apps:deploy");
    const leases = await this.prisma.testLease.findMany({
      where: r.shardCount ? { run: { parentId: id } } : { runId: id },
      orderBy: [{ run: { shardIndex: "asc" } }, { attempt: "asc" }],
      include: { run: { select: { shardIndex: true } } },
    });
    return {
      id: r.id,
      commit: r.commitSha,
      image: r.image,
      revisionMatch: r.revisionMatch,
      state: r.state as RunState,
      result: r.result as RunResult | null,
      reason: r.reason as TestRunView["reason"],
      exitCode: r.exitCode,
      output: r.output ?? "",
      command: r.command,
      attempts: leases.map((l) => ({
        shard: l.run.shardIndex === null ? null : l.run.shardIndex + 1,
        attempt: l.attempt,
        serverId: l.serverId,
        acquiredAt: l.acquiredAt.toISOString(),
        releasedAt: iso(l.releasedAt),
        receipt: l.receipt as TestResultsView["attempts"][number]["receipt"],
      })),
    };
  }

  /** Cancelling twice, or after the verdict, changes nothing and answers with the run as it is. */
  async cancel(userId: string, id: string, reason?: string): Promise<TestRunView> {
    const r = await this.run(userId, id);
    await this.access.requirePermission(userId, r.teamId, "apps:deploy");
    const asked = await this.prisma.testRun.updateMany({
      where: { id, result: null, state: { in: ["QUEUED", "STARTING", "RUNNING"] }, cancelRequestedAt: null },
      data: { cancelRequestedAt: new Date(), cancelReason: reason || null },
    });
    if (asked.count) {
      await this.audit.log({ actor: userId, action: "test_run.cancel", target: id, teamId: r.teamId, meta: { state: r.state, ...(reason ? { reason } : {}) } });
      await this.engine.settleCancelled();
      await this.engine.settleParents();
      this.engine.kick();
    }
    return this.get(userId, id);
  }

  // ---- workers ----

  async workers(userId: string, teamId?: string): Promise<TestWorkerView[]> {
    const teams = await this.teams(userId, teamId);
    const rows = await this.prisma.testWorker.findMany({ where: { teamId: { in: teams }, server: { teamId: { in: teams } } }, include: { server: { select: { name: true, teamId: true, arch: true } } }, orderBy: { createdAt: "asc" } });
    const mine = rows.filter((w) => w.server.teamId === w.teamId);
    const held = await this.heldOn(mine.map((w) => w.serverId));
    return Promise.all(
      mine.map(async (w) => {
        const h = held.get(w.serverId) ?? { cpuMilli: 0, memMb: 0, runs: 0 };
        const [{ wait }] = await this.engine.waits({ teamId: w.teamId, os: w.os, arch: null, cpuMilli: 0, memMb: 0 }, [w]);
        return {
          serverId: w.serverId, serverName: w.server.name, teamId: w.teamId, enabled: w.enabled, cpuMilli: w.cpuMilli, memMb: w.memMb, maxRuns: w.maxRuns, besideApps: w.besideApps, os: w.os as TestOs, arch: archOf(w.server.arch),
          usedCpuMilli: h.cpuMilli, usedMemMb: h.memMb, runs: h.runs, wait, quarantinedAt: iso(w.quarantinedAt),
        };
      }),
    );
  }

  /** Open a server to test runs, or change how much they may take of it. What already runs there is not touched. */
  async saveWorker(userId: string, serverId: string, input: SaveTestWorkerInput): Promise<TestWorkerView> {
    const server = await this.server(userId, serverId);
    const old = await this.prisma.testWorker.findUnique({ where: { serverId } });
    if (old && old.teamId !== server.teamId) await this.requireIdle(serverId); // it changed hands: the old team's runs end first
    if (input.enabled && !input.besideApps) {
      const living = await livesOn(this.prisma, serverId);
      if (!isFree(living)) {
        throw new ConflictException({ message: `this server already holds ${describeLiving(living)}; tests run on a server of their own unless you allow them beside apps (besideApps)`, code: "TEST_WORKER_HOSTS_APPS" });
      }
    }
    await this.prisma.testWorker.upsert({ where: { serverId }, create: { ...input, serverId, teamId: server.teamId }, update: { ...input, teamId: server.teamId } });
    await this.audit.log({ actor: userId, action: "test_worker.update", target: serverId, teamId: server.teamId, meta: { ...input } });
    this.engine.kick();
    return (await this.workers(userId, server.teamId)).find((w) => w.serverId === serverId)!;
  }

  async removeWorker(userId: string, serverId: string): Promise<void> {
    const server = await this.server(userId, serverId);
    await this.requireIdle(serverId);
    const gone = await this.prisma.testWorker.deleteMany({ where: { serverId, leases: { none: { releasedAt: null } } } });
    if (gone.count) await this.audit.log({ actor: userId, action: "test_worker.delete", target: serverId, teamId: server.teamId });
  }

  private async requireIdle(serverId: string): Promise<void> {
    if (await this.prisma.testLease.count({ where: { serverId, releasedAt: null } })) {
      throw new ConflictException({ message: "a test run still holds room on this server, or was not proven to be cleaned up; turn the worker off and wait for it", code: "TEST_WORKER_BUSY" });
    }
  }

  // ---- shared ----

  private async server(userId: string, serverId: string): Promise<{ teamId: string }> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId }, select: { teamId: true } });
    if (!server || !(await this.access.membershipAccess(userId, server.teamId))) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "servers:manage");
    return server;
  }

  private async heldOn(serverIds: string[]): Promise<Map<string, { cpuMilli: number; memMb: number; runs: number }>> {
    const rows = await this.prisma.testLease.groupBy({ by: ["serverId"], where: { serverId: { in: serverIds }, releasedAt: null }, _sum: { cpuMilli: true, memMb: true }, _count: true });
    return new Map(rows.map((r) => [r.serverId, { cpuMilli: r._sum.cpuMilli ?? 0, memMb: r._sum.memMb ?? 0, runs: r._count }]));
  }

  private async teams(userId: string, teamId?: string): Promise<string[]> {
    const mine = await this.access.teamIds(userId);
    if (teamId && !mine.includes(teamId)) throw new ForbiddenException("not a member of this team");
    return teamId ? [teamId] : mine;
  }

  /** The profiles and runs the member may see: a member held to some projects sees those projects' only. */
  private async visible(userId: string, teamId?: string): Promise<{ OR: { teamId: string; projectId?: { in: string[] } }[] }> {
    const byTeam = await this.access.accessByTeam(userId);
    if (teamId && !byTeam.has(teamId)) throw new ForbiddenException("not a member of this team");
    return { OR: [...byTeam].filter(([t]) => !teamId || t === teamId).map(([t, m]) => (isScoped(m) ? { teamId: t, projectId: { in: m.accessedProjects } } : { teamId: t })) };
  }

  private async mayDeploy(userId: string, teamId: string): Promise<boolean> {
    return !!(await this.access.membershipPermissions(userId, teamId))?.has("apps:deploy");
  }

  /** Not there and not yours read the same. */
  private async profile(userId: string, id: string): Promise<TestProfile> {
    const p = await this.prisma.testProfile.findUnique({ where: { id } });
    if (!p || !canAccessProject(await this.access.membershipAccess(userId, p.teamId), p.projectId)) throw new NotFoundException("test profile not found");
    return p;
  }

  private async run(userId: string, id: string): Promise<RunRow> {
    const r = await this.prisma.testRun.findUnique({ where: { id }, include: LAST_LEASE });
    if (!r || !canAccessProject(await this.access.membershipAccess(userId, r.teamId), r.projectId)) throw new NotFoundException("test run not found");
    return r;
  }

  /** How long each test file took when a split run of this profile last passed: what the next one is cut by. */
  private async fileTimes(profileId: string): Promise<FileTime[]> {
    const last = await this.prisma.testRun.findFirst({
      where: { profileId, shardCount: { not: null }, state: "FINISHED", result: "PASSED" },
      orderBy: { endedAt: "desc" },
      select: { parts: { select: { shardReport: true } } },
    });
    return last?.parts.flatMap((p) => (p.shardReport as unknown as ShardReport | null)?.files ?? []) ?? [];
  }

  private byKey(teamId: string, idempotencyKey: string): Promise<RunRow | null> {
    return this.prisma.testRun.findUnique({ where: { teamId_idempotencyKey: { teamId, idempotencyKey } }, include: LAST_LEASE });
  }

  private async duplicate(userId: string, r: RunRow, digest: string, profileId: string, input: SubmitTestRunInput): Promise<SubmittedTestRunView> {
    // A profile edited since the first call does not make a retry of that call a different request.
    const asked = r.profileId === profileId && r.commitSha === input.commit && r.image.endsWith(`@${input.digest}`);
    if (r.inputDigest !== digest && !asked) throw new ConflictException({ message: "this idempotency key was already used for a different test run", code: "IDEMPOTENCY_KEY_REUSED" });
    return { ...runView(r, await this.mayDeploy(userId, r.teamId)), duplicate: true };
  }

  private async checkProject(userId: string, teamId: string, projectId: string | null): Promise<void> {
    if (!projectId) return;
    const project = await this.prisma.project.findUnique({ where: { id: projectId }, select: { teamId: true } });
    if (project?.teamId !== teamId) throw new BadRequestException("projectId: not a project of this team");
    await this.access.requireProjectAccess(userId, teamId, projectId);
  }

  private async saved(write: () => Promise<TestProfile>): Promise<TestProfile> {
    try {
      return await write();
    } catch (e) {
      if (isDuplicate(e)) throw new ConflictException({ message: "a test profile with this name already exists", code: "TEST_PROFILE_NAME_TAKEN" });
      throw e;
    }
  }
}

function specOf(p: TestProfile, input: PlanTestRunInput): Spec {
  return {
    profileId: p.id, image: `${p.image}@${input.digest}`, os: p.os, arch: p.arch, commitSha: input.commit, command: p.command,
    cpuMilli: p.cpuMilli, memMb: p.memMb, scratchMb: p.scratchMb, pids: p.pids, timeoutSec: p.timeoutSec,
  };
}

function profileView(p: TestProfile): TestProfileView {
  return {
    id: p.id, teamId: p.teamId, projectId: p.projectId, name: p.name, image: p.image, os: p.os as TestOs, arch: p.arch as TestArch | null, command: p.command, cpuMilli: p.cpuMilli, memMb: p.memMb, scratchMb: p.scratchMb,
    pids: p.pids, timeoutSec: p.timeoutSec, priority: priorityName(p.priority) as PriorityName, shards: p.shards, createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString(),
  };
}

/** What is known of the cleanup. A split run holds no room itself: it is clean when all of its parts are. */
function cleanupOf(r: RunRow): TestRunView["cleanup"] {
  const held: { releasedAt: Date | null; cleanTries: number }[] = r.shardCount ? r.parts.flatMap((p) => p.leases) : r.leases;
  const open = held.filter((l) => !l.releasedAt);
  if (!held.length) return "none";
  if (open.some((l) => l.cleanTries > 0)) return "unverified";
  return open.length || r.parts.some((p) => p.state !== "FINISHED") ? "pending" : "verified";
}

function runView(r: RunRow, mayDeploy: boolean): TestRunView {
  const lease = r.leases[0];
  // one that went to another team since: its name is theirs
  const nameOf = (server?: { name: string; teamId: string }): string | null => (server?.teamId === r.teamId ? server.name : null);
  return {
    id: r.id,
    teamId: r.teamId,
    projectId: r.projectId,
    profileId: r.profileId,
    profileName: r.profileName,
    commit: r.commitSha,
    image: r.image,
    revisionMatch: r.revisionMatch,
    state: r.state as RunState,
    result: r.result as RunResult | null,
    reason: r.reason as TestRunView["reason"],
    waits: Object.entries(waitedUntil(r, new Date()))
      .map(([reason, ms]) => ({ reason: reason as WaitReason, seconds: Math.round(ms / 100) / 10 }))
      .sort((a, b) => b.seconds - a.seconds),
    os: r.os as TestOs,
    arch: r.arch as TestArch | null,
    priority: priorityName(r.priority),
    attempt: r.attempt,
    exitCode: r.exitCode,
    cancelRequested: !!r.cancelRequestedAt,
    shards: r.shardCount ?? 1,
    requestedBy: r.requestedBy,
    serverId: lease?.serverId ?? null,
    serverName: nameOf(lease?.worker.server),
    cpuMilli: r.cpuMilli,
    memMb: r.memMb,
    timeoutSec: r.timeoutSec,
    cpuSec: r.cpuMs === null ? null : Number(r.cpuMs) / 1000,
    memPeakMb: r.memPeakBytes === null ? null : Math.round(Number(r.memPeakBytes) / 104_857.6) / 10,
    cleanup: cleanupOf(r),
    canCancel: mayDeploy && !r.result && !r.cancelRequestedAt && r.state !== "FINISHED",
    createdAt: r.createdAt.toISOString(),
    startedAt: iso(r.startedAt),
    endedAt: iso(r.endedAt),
    finishedAt: iso(r.finishedAt),
    ...(r.shardCount
      ? {
          parts: r.parts.map((p) => ({
            index: p.shardIndex ?? 0,
            state: p.state as RunState,
            result: p.result as RunResult | null,
            reason: p.reason as TestRunView["reason"],
            attempt: p.attempt,
            serverName: nameOf(p.leases[0]?.worker.server),
            startedAt: iso(p.startedAt),
            endedAt: iso(p.endedAt),
          })),
        }
      : {}),
  };
}
