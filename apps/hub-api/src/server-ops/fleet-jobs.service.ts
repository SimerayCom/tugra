import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { randomUUID } from "crypto";
import { RedisService } from "../redis/redis.service";

/** One server's line in a fleet job. */
export interface FleetJobItem {
  serverId: string;
  state: "pending" | "running" | "done" | "failed";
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
}

const JOB_TTL_S = 24 * 3600;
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
    const answer = structuredClone(job); // the state as started: the run below keeps changing `job`
    if (job.total > 0) void this.drive(job, opts);
    return answer;
  }

  async get(userId: string, id: string): Promise<FleetJob> {
    const raw = await this.redis.get(key(id));
    const job = raw ? (JSON.parse(raw) as FleetJob) : null;
    // A job is only ever shown to the user who started it (it lists that user's servers and their results).
    if (!job || job.userId !== userId) throw new NotFoundException("job not found");
    return job;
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
