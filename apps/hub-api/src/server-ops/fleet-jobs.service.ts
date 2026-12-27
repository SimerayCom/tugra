import { Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { randomUUID } from "crypto";
import { AuditService } from "../audit/audit.service";
import { maskSecretAssignments } from "../applications/deployment-log-mask";
import { TeamAccessService } from "../common/team-access.service";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";

/** One server's line in a fleet job. */
export interface FleetJobItem {
  serverId: string;
  state: "pending" | "running" | "done" | "failed" | "halted";
  /** Staged runs: the stage this server belongs to (0 = the canary). */
  stage?: number;
  startedAt?: string;
  finishedAt?: string;
  /** The per-server result of the operation (its own shape per job kind), set when the item ends. */
  result?: unknown;
  /** The last lines the operation printed, as they come in; secret-looking values are masked. */
  log?: string;
  /** Set for a reader who may no longer operate this server, or when it was removed: `result` and `log` were left out. Never stored. */
  withheld?: true;
}

export interface FleetJob {
  id: string;
  kind: string;
  userId: string;
  createdAt: string;
  /** Rewritten while the hub drives the job: one that stands still belongs to a hub process that is gone. */
  beatAt?: string;
  finishedAt?: string;
  total: number;
  done: number;
  failed: number;
  skipped: string[];
  items: FleetJobItem[];
  /** Staged runs: the stages in order (server ids) and, when the run stopped early, why (later servers are "halted"). */
  stages?: string[][];
  haltedReason?: string;
  /** Set when its starter stopped it: the servers that had not started are "halted", the ones already running were left to finish. */
  stoppedAt?: string;
}

/** A job in the list: what it is and how far it got, without the per-server lines and results. */
export type FleetJobSummary = Pick<FleetJob, "id" | "kind" | "createdAt" | "finishedAt" | "total" | "done" | "failed" | "haltedReason">;

/** What a job's `run` gets besides the server id. */
export interface JobLine {
  /** Add output to the server's live log. */
  log: (text: string) => void;
}

type RunOne<R> = (serverId: string, line: JobLine) => Promise<R>;
type Update = (fn: () => void) => Promise<void>;

const JOB_TTL_S = 7 * 24 * 3600;
const BEAT_MS = 20_000;
/** No beat for this long: the hub that ran the job stopped. */
export const JOB_STALE_MS = 90_000;
/** Live log: how much of the raw output is kept to mask from, how much of it is shown, and how often it is written at most. */
const LOG_RAW_MAX = 16_384;
const LOG_SHOWN_MAX = 8_192;
const LOG_SAVE_MS = 1_000;
const LIST_MAX = 20;
/** `haltedReason` of a run its starter stopped; clients that know `stoppedAt` use words of their own. */
export const STOPPED_REASON = "stopped on request";
const userKey = (userId: string) => `fleet:jobs:user:${userId}`;
const key = (id: string) => `fleet:job:${id}`;

/**
 * A fleet operation runs here in the background instead of inside the HTTP request: the request gets the job id at once and the
 * panel follows it (GET /fleet/jobs/:id). A proxy timeout (Cloudflare's 100 s, a 524) or a closed tab no longer cuts it off, and
 * every server's line is visible while the rest still run. State lives in Redis for a week; the outcome stays in the audit log.
 */
@Injectable()
export class FleetJobsService {
  private readonly log = new Logger(FleetJobsService.name);
  /** The jobs this process drives: their state is changed here, never over the driver's head in the store. */
  private readonly live = new Map<string, { job: FleetJob; update: Update }>();

  constructor(
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  /**
   * Start `run` for each target with at most `limit` in flight, record each line as it starts and ends, and return the job at once.
   * `run` resolves with the server's result; `failed(result)` says whether that result counts as a failure.
   */
  async start<R>(opts: {
    kind: string;
    userId: string;
    targets: string[];
    skipped: string[];
    limit: number;
    run: RunOne<R>;
    failed?: (result: R) => boolean;
  }): Promise<FleetJob> {
    const now = new Date().toISOString();
    const job: FleetJob = {
      id: randomUUID(),
      kind: opts.kind,
      userId: opts.userId,
      createdAt: now,
      beatAt: now,
      total: opts.targets.length,
      done: 0,
      failed: 0,
      skipped: opts.skipped,
      items: opts.targets.map((serverId) => ({ serverId, state: "pending" })),
    };
    if (job.total === 0) job.finishedAt = job.createdAt;
    await this.save(job);
    await this.index(job);
    const answer = structuredClone(job); // the state as started: the run below keeps changing `job`
    if (job.total > 0) void this.drive(job, opts);
    return answer;
  }

  /**
   * A staged run: the stages go one after another (servers of a stage in parallel); after each stage `gate` checks the stage's
   * servers and, when it answers a reason, the run stops there and every later server is marked "halted" with nothing done to it.
   * A failed server also stops the run. Used for changes that can take apps down (the container engine): canary first, small
   * groups, stop on the first problem.
   */
  async startStaged<R>(opts: {
    kind: string;
    userId: string;
    stages: string[][];
    skipped: string[];
    run: RunOne<R>;
    failed?: (result: R) => boolean;
    gate: (serverIds: string[]) => Promise<string | null>;
  }): Promise<FleetJob> {
    const stages = opts.stages.filter((g) => g.length > 0);
    const now = new Date().toISOString();
    const job: FleetJob = {
      id: randomUUID(),
      kind: opts.kind,
      userId: opts.userId,
      createdAt: now,
      beatAt: now,
      total: stages.reduce((n, g) => n + g.length, 0),
      done: 0,
      failed: 0,
      skipped: opts.skipped,
      stages,
      items: stages.flatMap((g, i) => g.map((serverId) => ({ serverId, state: "pending" as const, stage: i }))),
    };
    if (job.total === 0) job.finishedAt = job.createdAt;
    await this.save(job);
    await this.index(job);
    const answer = structuredClone(job);
    if (job.total > 0) void this.driveStaged(job, stages, opts);
    return answer;
  }

  private async driveStaged<R>(job: FleetJob, stages: string[][], opts: { run: RunOne<R>; failed?: (result: R) => boolean; gate: (serverIds: string[]) => Promise<string | null> }): Promise<void> {
    const { update, close } = this.open(job);
    const itemOf = (id: string) => job.items.find((i) => i.serverId === id)!;
    let reason: string | null = null;
    for (const stage of stages) {
      await Promise.all(stage.map((id) => this.runItem(job, itemOf(id), update, opts)));
      const ran = stage.filter((id) => itemOf(id).state !== "halted");
      if (ran.length === 0) break; // stopped before this stage
      const failedHere = ran.filter((id) => itemOf(id).state === "failed");
      if (failedHere.length > 0) reason = `failed: ${failedHere.length} server(s) in this stage`;
      else {
        try {
          reason = await opts.gate(ran);
        } catch (e) {
          reason = `health check could not run: ${e instanceof Error ? e.message : String(e)}`;
        }
      }
      if (reason) break;
    }
    await update(() => {
      if (reason) {
        job.haltedReason = reason;
        for (const it of job.items) if (it.state === "pending") it.state = "halted";
      }
      job.finishedAt = new Date().toISOString();
    });
    close();
    await this.record(job);
  }

  /** Writes to one job are serialized, so two lines finishing together never overwrite each other's update; a beat tells that it is still driven. */
  private open(job: FleetJob): { update: Update; close: () => void } {
    let chain: Promise<void> = Promise.resolve();
    const update: Update = (fn) => (chain = chain.then(async () => { fn(); await this.save(job); }).catch((e) => this.log.warn(`fleet job ${job.id}: could not record progress: ${String(e)}`)));
    const beat = setInterval(() => void update(() => { job.beatAt = new Date().toISOString(); }), BEAT_MS);
    beat.unref();
    this.live.set(job.id, { job, update });
    return {
      update,
      close: () => {
        clearInterval(beat);
        this.live.delete(job.id);
      },
    };
  }

  private async runItem<R>(job: FleetJob, item: FleetJobItem, update: Update, opts: { run: RunOne<R>; failed?: (result: R) => boolean }): Promise<void> {
    let mine = false as boolean;
    await update(() => {
      if (item.state !== "pending") return; // the run was stopped before this server's turn
      mine = true;
      item.state = "running";
      item.startedAt = new Date().toISOString();
    });
    if (!mine) return;
    const live = liveLog(item, update);
    let result: R | { error: string };
    let bad: boolean;
    try {
      result = await opts.run(item.serverId, live.line);
      bad = opts.failed ? opts.failed(result) : false;
    } catch (e) {
      result = { error: e instanceof Error ? e.message : String(e) };
      bad = true;
    }
    live.close();
    await update(() => {
      item.state = bad ? "failed" : "done";
      item.finishedAt = new Date().toISOString();
      item.result = result;
      job.done += 1;
      if (bad) job.failed += 1;
    });
  }

  /** The outcome outlives the job itself: one line per server that was worked on, so it is in that server's history and its team's log. */
  private async record(job: FleetJob): Promise<void> {
    for (const item of job.items) {
      if (item.state !== "done" && item.state !== "failed") continue;
      try {
        await this.audit?.log({ actor: job.userId, action: "fleet.job.finished", target: item.serverId, meta: { job: job.id, kind: job.kind, ok: item.state === "done" } });
      } catch (e) {
        this.log.warn(`fleet job ${job.id}: could not record its outcome: ${String(e)}`);
      }
    }
  }

  /**
   * A job nobody drives any more (the hub was restarted or updated while it ran) is ended instead of reading as running for ever. What was
   * running has an unknown outcome and counts as failed; what had not started was never touched.
   */
  private async settle(raw: string): Promise<FleetJob> {
    const job = JSON.parse(raw) as FleetJob;
    const seen = job.beatAt ?? job.createdAt;
    if (job.finishedAt || Date.now() - Date.parse(seen) < JOB_STALE_MS) return job;
    if (job.items.some((i) => i.state === "pending")) job.haltedReason = "the hub restarted while this ran";
    for (const it of job.items) {
      if (it.state === "pending") it.state = "halted";
      if (it.state !== "running") continue;
      it.state = "failed";
      it.finishedAt = seen;
      it.result = { error: "the hub restarted while this ran; look at the server to see how far it got" };
      job.done += 1;
      job.failed += 1;
    }
    job.finishedAt = seen;
    // Only one reader ends it (and records that), and never over what a hub that still drives it has just written.
    const won = await this.redis.compareAndSet(key(job.id), raw, JSON.stringify(job), JOB_TTL_S);
    if (won) {
      await this.record(job);
      return job;
    }
    const now = await this.redis.get(key(job.id));
    return now ? (JSON.parse(now) as FleetJob) : job;
  }

  async get(userId: string, id: string): Promise<FleetJob> {
    const raw = await this.redis.get(key(id));
    const job = raw ? (JSON.parse(raw) as FleetJob) : null;
    // A job is only ever shown to the user who started it (it lists that user's servers and their results).
    if (!raw || !job || job.userId !== userId) throw new NotFoundException("job not found");
    const readable = await this.readable(userId, [job]);
    if (!readable.has(job.id)) throw new NotFoundException("job not found");
    return this.onlyLines(await this.settle(raw), readable.get(job.id)!);
  }

  /**
   * Which of these jobs the caller may read now: servers:ops on every server of the job that still exists (and at least one does).
   * The value is those servers: the line of a server that is gone is left out. A job with no server line holds nothing to guard.
   */
  private async readable(userId: string, jobs: FleetJob[]): Promise<Map<string, Set<string>>> {
    const ids = [...new Set(jobs.flatMap((j) => j.items.map((i) => i.serverId)))];
    const [servers, perms]: [Array<{ id: string; teamId: string }>, Map<string, Set<string>>] = ids.length
      ? await Promise.all([this.prisma.server.findMany({ where: { id: { in: ids } }, select: { id: true, teamId: true } }), this.access.permissionsByTeam(userId)])
      : [[], new Map()];
    const teamOf = new Map(servers.map((s) => [s.id, s.teamId]));
    const out = new Map<string, Set<string>>();
    for (const job of jobs) {
      const there = job.items.map((i) => i.serverId).filter((id) => teamOf.has(id));
      const allowed = there.every((id) => perms.get(teamOf.get(id)!)?.has("servers:ops"));
      if (job.items.length === 0 || (there.length > 0 && allowed)) out.set(job.id, new Set(there));
    }
    return out;
  }

  private onlyLines(job: FleetJob, servers: Set<string>): FleetJob {
    return job.items.every((i) => servers.has(i.serverId)) ? job : { ...job, items: job.items.filter((i) => servers.has(i.serverId)) };
  }

  /**
   * Stop a job: the servers that have not started are left out ("halted"), the ones that run now are left to finish. Asking again, or asking
   * for a job that is over or has nothing left to start, changes nothing and answers the job as it is.
   */
  async stop(userId: string, id: string): Promise<FleetJob> {
    await this.get(userId, id); // only the starter's own job; one whose hub is gone is ended here
    const driven = this.live.get(id);
    let left: string[] = [];
    let answer: FleetJob;
    if (driven) {
      await driven.update(() => { left = haltWaiting(driven.job); });
      answer = structuredClone(driven.job);
    } else {
      [answer, left] = await this.stopStored(userId, id);
    }
    for (const serverId of left) {
      try {
        await this.audit?.log({ actor: userId, action: "fleet.job.stopped", target: serverId, meta: { job: id, kind: answer.kind } });
      } catch (e) {
        this.log.warn(`fleet job ${id}: could not record that it was stopped: ${String(e)}`);
      }
    }
    return answer;
  }

  /** A job this process does not drive (the hub was just restarted): written only over the very state that was read. */
  private async stopStored(userId: string, id: string): Promise<[FleetJob, string[]]> {
    for (let i = 0; i < 5; i++) {
      const raw = await this.redis.get(key(id));
      if (!raw) break;
      const job = JSON.parse(raw) as FleetJob;
      const left = haltWaiting(job);
      if (left.length === 0 || (await this.redis.compareAndSet(key(id), raw, JSON.stringify(job), JOB_TTL_S))) return [job, left];
    }
    return [await this.get(userId, id), []];
  }

  /** The caller's own jobs, newest first: the same rule as get(). Expired ones drop out of the index. */
  async list(userId: string): Promise<FleetJobSummary[]> {
    const ids = await this.redis.smembers(userKey(userId));
    const jobs: FleetJob[] = [];
    await Promise.all(
      ids.map(async (id) => {
        const raw = await this.redis.get(key(id));
        if (!raw) {
          await this.redis.srem(userKey(userId), id);
          return;
        }
        const job = JSON.parse(raw) as FleetJob;
        if (job.userId === userId) jobs.push(await this.settle(raw));
      }),
    );
    const readable = await this.readable(userId, jobs);
    return jobs
      .filter((j) => readable.has(j.id))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, LIST_MAX)
      .map(({ id, kind, createdAt, finishedAt, total, done, failed, haltedReason }) => ({ id, kind, createdAt, finishedAt, total, done, failed, haltedReason }));
  }

  /** Remember the job under its starter so it can be found again. A failure here never stops the job itself. */
  private async index(job: FleetJob): Promise<void> {
    try {
      await this.redis.sadd(userKey(job.userId), job.id);
      await this.redis.expire(userKey(job.userId), JOB_TTL_S);
    } catch (e) {
      this.log.warn(`fleet job ${job.id}: could not list it: ${String(e)}`);
    }
  }

  private async drive<R>(job: FleetJob, opts: { limit: number; run: RunOne<R>; failed?: (result: R) => boolean }): Promise<void> {
    const { update, close } = this.open(job);
    let next = 0;
    const worker = async () => {
      while (next < job.items.length) await this.runItem(job, job.items[next++]!, update, opts);
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.limit, job.items.length)) }, worker));
    await update(() => { job.finishedAt = new Date().toISOString(); });
    close();
    await this.record(job);
  }

  private async save(job: FleetJob): Promise<void> {
    await this.redis.set(key(job.id), JSON.stringify(job), JOB_TTL_S);
  }
}

/** Leave out every server of a job that has not started; answers which ones. */
function haltWaiting(job: FleetJob): string[] {
  const waiting = job.finishedAt ? [] : job.items.filter((i) => i.state === "pending");
  if (waiting.length === 0) return [];
  for (const it of waiting) it.state = "halted";
  job.stoppedAt = new Date().toISOString();
  job.haltedReason = STOPPED_REASON;
  return waiting.map((i) => i.serverId);
}

/** Collects an item's output. The mask runs over the kept raw text each time, so a value that arrives in two pieces is hidden too. */
function liveLog(item: FleetJobItem, update: Update): { line: JobLine; close: () => void } {
  let raw = "";
  let cut = false;
  let timer: NodeJS.Timeout | null = null;
  const show = () => {
    // a cut starts at a line of its own: the rest of a broken one could be the rest of a value
    const from = (text: string, max: number) => (text.length > max ? text.slice(text.indexOf("\n", text.length - max) + 1 || text.length) : text);
    const kept = cut ? raw.slice(raw.indexOf("\n") + 1 || raw.length) : raw;
    item.log = from(maskSecretAssignments(kept), LOG_SHOWN_MAX);
  };
  return {
    line: {
      log: (text) => {
        raw += text;
        if (raw.length > LOG_RAW_MAX) {
          raw = raw.slice(-LOG_RAW_MAX);
          cut = true;
        }
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          void update(show);
        }, LOG_SAVE_MS);
        timer.unref();
      },
    },
    close: () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (raw) show(); // saved with the item's end
    },
  };
}
