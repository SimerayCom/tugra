import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { randomUUID } from "crypto";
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
}

export interface FleetJob {
  id: string;
  kind: string;
  userId: string;
  createdAt: string;
  finishedAt?: string;
  total: number;
  done: number;
  failed: number;
  skipped: string[];
  items: FleetJobItem[];
  /** Staged runs: the stages in order (server ids) and, when the run stopped early, why (later servers are "halted"). */
  stages?: string[][];
  haltedReason?: string;
}

/** A job in the list: what it is and how far it got, without the per-server lines and results. */
export type FleetJobSummary = Pick<FleetJob, "id" | "kind" | "createdAt" | "finishedAt" | "total" | "done" | "failed" | "haltedReason">;

const JOB_TTL_S = 24 * 3600;
const LIST_MAX = 20;
const userKey = (userId: string) => `fleet:jobs:user:${userId}`;
const key = (id: string) => `fleet:job:${id}`;

/**
 * A fleet operation runs here in the background instead of inside the HTTP request: the request gets the job id at once and the
 * panel follows it (GET /fleet/jobs/:id). A proxy timeout (Cloudflare's 100 s, a 524) or a closed tab no longer cuts it off, and
 * every server's line is visible while the rest still run. State lives in Redis for a day.
 */
@Injectable()
export class FleetJobsService {
  private readonly log = new Logger(FleetJobsService.name);

  constructor(private readonly redis: RedisService) {}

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
    run: (serverId: string) => Promise<R>;
    failed?: (result: R) => boolean;
  }): Promise<FleetJob> {
    const job: FleetJob = {
      id: randomUUID(),
      kind: opts.kind,
      userId: opts.userId,
      createdAt: new Date().toISOString(),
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
    run: (serverId: string) => Promise<R>;
    failed?: (result: R) => boolean;
    gate: (serverIds: string[]) => Promise<string | null>;
  }): Promise<FleetJob> {
    const stages = opts.stages.filter((g) => g.length > 0);
    const job: FleetJob = {
      id: randomUUID(),
      kind: opts.kind,
      userId: opts.userId,
      createdAt: new Date().toISOString(),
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

  private async driveStaged<R>(job: FleetJob, stages: string[][], opts: { run: (serverId: string) => Promise<R>; failed?: (result: R) => boolean; gate: (serverIds: string[]) => Promise<string | null> }): Promise<void> {
    let chain: Promise<void> = Promise.resolve();
    const update = (fn: () => void) => (chain = chain.then(async () => { fn(); await this.save(job); }).catch((e) => this.log.warn(`fleet job ${job.id}: could not record progress: ${String(e)}`)));
    const itemOf = (id: string) => job.items.find((i) => i.serverId === id)!;
    let reason: string | null = null;
    for (const stage of stages) {
      await Promise.all(
        stage.map(async (id) => {
          const item = itemOf(id);
          await update(() => { item.state = "running"; item.startedAt = new Date().toISOString(); });
          let result: R | { error: string };
          let bad: boolean;
          try {
            result = await opts.run(id);
            bad = opts.failed ? opts.failed(result) : false;
          } catch (e) {
            result = { error: e instanceof Error ? e.message : String(e) };
            bad = true;
          }
          await update(() => {
            item.state = bad ? "failed" : "done";
            item.finishedAt = new Date().toISOString();
            item.result = result;
            job.done += 1;
            if (bad) job.failed += 1;
          });
        }),
      );
      const failedHere = stage.filter((id) => itemOf(id).state === "failed");
      if (failedHere.length > 0) reason = `failed: ${failedHere.length} server(s) in this stage`;
      else {
        try {
          reason = await opts.gate(stage);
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
  }

  async get(userId: string, id: string): Promise<FleetJob> {
    const raw = await this.redis.get(key(id));
    const job = raw ? (JSON.parse(raw) as FleetJob) : null;
    // A job is only ever shown to the user who started it (it lists that user's servers and their results).
    if (!job || job.userId !== userId) throw new NotFoundException("job not found");
    return job;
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
        if (job.userId === userId) jobs.push(job);
      }),
    );
    return jobs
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

  private async drive<R>(job: FleetJob, opts: { targets: string[]; limit: number; run: (serverId: string) => Promise<R>; failed?: (result: R) => boolean }): Promise<void> {
    let next = 0;
    // Writes are serialized so two lines finishing together never overwrite each other's update.
    let chain: Promise<void> = Promise.resolve();
    const update = (fn: () => void) => (chain = chain.then(async () => { fn(); await this.save(job); }).catch((e) => this.log.warn(`fleet job ${job.id}: could not record progress: ${String(e)}`)));
    const worker = async () => {
      while (next < opts.targets.length) {
        const i = next++;
        const item = job.items[i];
        await update(() => { item.state = "running"; item.startedAt = new Date().toISOString(); });
        let result: R | { error: string };
        let bad: boolean;
        try {
          result = await opts.run(item.serverId);
          bad = opts.failed ? opts.failed(result) : false;
        } catch (e) {
          result = { error: e instanceof Error ? e.message : String(e) };
          bad = true;
        }
        await update(() => {
          item.state = bad ? "failed" : "done";
          item.finishedAt = new Date().toISOString();
          item.result = result;
          job.done += 1;
          if (bad) job.failed += 1;
        });
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.limit, opts.targets.length)) }, worker));
    await update(() => { job.finishedAt = new Date().toISOString(); });
  }

  private async save(job: FleetJob): Promise<void> {
    await this.redis.set(key(job.id), JSON.stringify(job), JOB_TTL_S);
  }
}
