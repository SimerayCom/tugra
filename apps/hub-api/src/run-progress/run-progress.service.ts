import { HttpException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { maskSecretAssignments } from "../applications/deployment-log-mask";
import { TeamAccessService } from "../common/team-access.service";
import { RedisService } from "../redis/redis.service";
import { runContext } from "./run-context";

export interface RunLine {
  id: string;
  name: string;
  state: "pending" | "running" | "done" | "failed" | "halted";
  startedAt?: string;
  finishedAt?: string;
  /** Why the line failed, in the words the request answers with. */
  error?: string;
}

/** How far a long request got. */
export interface RunProgressView {
  kind: string;
  startedAt: string;
  finishedAt?: string;
  total: number;
  done: number;
  failed: number;
  /** The hub stopped while this ran: what was running has an unknown outcome. */
  interrupted?: true;
  items: RunLine[];
}

interface Stored extends RunProgressView {
  teamId: string;
  beatAt: string;
}

/** What the work tells about itself. Every call is safe without a listener: then it does nothing. */
export interface RunTracker {
  start(id: string): void;
  /** `error` makes it a failed line. */
  end(id: string, error?: string | null): void;
}

const SILENT: RunTracker = { start: () => undefined, end: () => undefined };
const TTL_S = 24 * 3600;
const BEAT_MS = 20_000;
export const RUN_STALE_MS = 90_000;
const MAX_LINES = 1000;
const redisKey = (userId: string, key: string) => `run:progress:${userId}:${key}`;
const text = (s: string, max: number) => maskSecretAssignments(s).slice(0, max);

/** Run `work` with its progress recorded when the service is there and the client asked for it; without either it just runs. */
export function withProgress<T>(runs: RunProgressService | undefined, of: { kind: string; userId: string; teamId: string; items: { id: string; name: string }[] }, work: (run: RunTracker) => Promise<T>): Promise<T> {
  return runs ? runs.track(of, work) : work(SILENT);
}

/**
 * Progress of work that runs inside one request (an import, a volume restore). The client names its request with x-run-key and reads the
 * lines at GET /run-progress/:key while it runs, also after a reload or when a proxy gave up on the request: the work goes on in the hub.
 * Kept in Redis for a day. Recording never fails or slows the work itself.
 */
@Injectable()
export class RunProgressService {
  private readonly log = new Logger(RunProgressService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly access: TeamAccessService,
  ) {}

  async track<T>(of: { kind: string; userId: string; teamId: string; items: { id: string; name: string }[] }, work: (run: RunTracker) => Promise<T>): Promise<T> {
    const key = runContext.getStore()?.key;
    if (!key) return work(SILENT);
    const now = new Date().toISOString();
    const items: RunLine[] = of.items.slice(0, MAX_LINES).map((i) => ({ id: i.id, name: text(i.name, 200), state: "pending" }));
    const run: Stored = { kind: of.kind, teamId: of.teamId, startedAt: now, beatAt: now, total: items.length, done: 0, failed: 0, items };
    const lines = new Map(items.map((i) => [i.id, i]));

    // One write at a time, always of the latest state: many quick lines become one write.
    let writing: Promise<void> | null = null;
    let dirty = false;
    const save = (): Promise<void> => {
      dirty = true;
      writing ??= (async () => {
        while (dirty) {
          dirty = false;
          try {
            await this.redis.set(redisKey(of.userId, key), JSON.stringify(run), TTL_S);
          } catch (e) {
            this.log.warn(`could not record the progress of ${of.kind}: ${String(e)}`);
          }
        }
        writing = null;
      })();
      return writing;
    };
    const settle = (line: RunLine, error?: string | null) => {
      if (line.state === "done" || line.state === "failed") return;
      line.state = error ? "failed" : "done";
      line.finishedAt = new Date().toISOString();
      if (error) line.error = text(error, 500);
      run.done += 1;
      if (error) run.failed += 1;
    };
    const tracker: RunTracker = {
      start: (id) => {
        const line = lines.get(id);
        if (!line || line.state !== "pending") return;
        line.state = "running";
        line.startedAt = new Date().toISOString();
        void save();
      },
      end: (id, error) => {
        const line = lines.get(id);
        if (!line) return;
        settle(line, error);
        void save();
      },
    };

    void save();
    const beat = setInterval(() => {
      run.beatAt = new Date().toISOString();
      void save();
    }, BEAT_MS);
    beat.unref();
    try {
      // one request is one run: work inside it that records progress of its own stays silent
      const result = await runContext.run(undefined, () => work(tracker));
      // a line the work did not mention had nothing to do
      for (const line of items) settle(line);
      return result;
    } catch (e) {
      // only the hub's own answers are repeated: an unexpected error may carry anything
      const reason = e instanceof HttpException ? e.message : "it stopped with an unexpected error";
      for (const line of items) {
        if (line.state === "running") settle(line, reason);
        else if (line.state === "pending") line.state = "halted";
      }
      throw e;
    } finally {
      clearInterval(beat);
      run.finishedAt = new Date().toISOString();
      void save();
    }
  }

  /** The caller's own request, while they are still a member of the team it worked for. */
  async get(userId: string, key: string): Promise<RunProgressView> {
    const raw = await this.redis.get(redisKey(userId, key.toLowerCase()));
    const run = raw ? (JSON.parse(raw) as Stored) : null;
    if (!run || !(await this.access.membershipPermissions(userId, run.teamId))) throw new NotFoundException("no progress recorded for this request");
    const { teamId: _team, beatAt, ...view } = run;
    if (view.finishedAt || Date.now() - Date.parse(beatAt) < RUN_STALE_MS) return view;
    // nobody writes it any more: the hub was restarted while it ran
    const cut = view.items.filter((i) => i.state === "running").length;
    return {
      ...view,
      interrupted: true,
      finishedAt: beatAt,
      done: view.done + cut,
      failed: view.failed + cut,
      items: view.items.map((i) =>
        i.state === "running" ? { ...i, state: "failed" as const, finishedAt: beatAt, error: "the hub restarted while this ran; look at it to see how far it got" } : i.state === "pending" ? { ...i, state: "halted" as const } : i,
      ),
    };
  }
}
