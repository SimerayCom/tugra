import { ApiError, type DeploymentFailureShape, type DeploymentShape, type TugraClient } from "../client";
import { printJson, printLine } from "../output";

const POLL_MS = 5_000;
/** How long the hub may stay unreachable while a deploy is followed: it restarts during its own update. */
const LOST_MS = 5 * 60_000;

/** The exit code says how the deploy ended, so a CI step needs no parsing: 0 live, 1 failed, 2 not known (cancelled, or still running when the wait ended). */
export const exitCodeOf = (d: Pick<DeploymentShape, "status">): number => (d.status === "SUCCESS" ? 0 : d.status === "FAILED" ? 1 : 2);
export const isOver = (d: Pick<DeploymentShape, "status">): boolean => d.status !== "QUEUED" && d.status !== "RUNNING";
/** No answer, or one that says to come back (500 is what the panel answers while the hub behind it is away): worth asking again. Anything else (a removed app, a revoked token) stays as it is. */
export const isPassing = (e: unknown): boolean => e instanceof ApiError && [0, 429, 500, 502, 503, 504].includes(e.status);

const SERVING: Record<string, string> = {
  previous: "the previous version is still running",
  newer: "a newer deploy is running",
  this: "this version is running although it did not pass its check",
  running: "the app is running, but which version is not certain",
  down: "the app is down",
  none: "the app has no running version yet",
  offline: "the server is offline, so what runs now is not known",
};

export function formatFailure(f: DeploymentFailureShape): string[] {
  const why = f.code ? `${f.certain ? "why" : "probably"}: ${f.code}${f.variable ? ` (${f.variable})` : ""}` : "why: not known, see the log";
  return [why, ...f.excerpt.map((l) => `  ${l.line === null ? "" : `${l.line}: `}${l.text}`), ...(SERVING[f.serving] ? [`now: ${SERVING[f.serving]}`] : [])];
}

export interface Clock {
  now: () => number;
  sleep: () => Promise<void>;
}
const REAL: Clock = { now: () => Date.now(), sleep: () => new Promise((r) => setTimeout(r, POLL_MS)) };

/** Ask until it is over or the time is up; the last answer comes back either way. `onAnswer` hears every answer, the first one included. */
export async function follow<T>(get: () => Promise<T>, first: T, over: (t: T) => boolean, timeoutMs: number, onAnswer: (t: T) => void, clock: Clock = REAL): Promise<T> {
  const end = clock.now() + timeoutMs;
  let last = first;
  let answered = clock.now();
  onAnswer(last);
  while (!over(last) && clock.now() < end) {
    await clock.sleep();
    let next: T;
    try {
      next = await get();
    } catch (e) {
      if (!isPassing(e) || clock.now() - answered > LOST_MS) throw e;
      continue;
    }
    answered = clock.now();
    last = next;
    onAnswer(last);
  }
  return last;
}

/** Follow a deploy; `onChange` hears each status once. */
export function followDeployment(get: () => Promise<DeploymentShape>, first: DeploymentShape, timeoutMs: number, onChange: (d: DeploymentShape) => void, clock?: Clock): Promise<DeploymentShape> {
  let seen: string | null = null;
  return follow(get, first, isOver, timeoutMs, (d) => {
    if (d.status !== seen) onChange(d);
    seen = d.status;
  }, clock);
}

/** The app's recent deployments come without their logs; one that newer deploys pushed off that list is read on its own (its log is dropped: a CI log is no place for it). */
async function readDeployment(client: TugraClient, appId: string, id: string): Promise<DeploymentShape> {
  return (await client.listDeployments(appId)).find((d) => d.id === id) ?? { ...(await client.getDeployment(appId, id)), logs: null };
}

export async function deployAndWait(client: TugraClient, appId: string, opts: { timeoutMs: number; json?: boolean }, clock?: Clock): Promise<number> {
  try {
    await client.listDeployments(appId); // before anything starts: a token that cannot follow a deploy should not start one it was asked to follow
  } catch (e) {
    if (e instanceof ApiError && e.status === 403) throw new ApiError(403, `--wait cannot follow the deploy, so nothing was deployed: ${e.message} (the token needs read:logs besides deploy)`, e.code);
    throw e;
  }
  // detached: a long build would otherwise outlast the time a request may go without an answer
  const started = await client.deployApp(appId, { detach: true });
  let end: DeploymentShape;
  try {
    end = await followDeployment(() => readDeployment(client, appId, started.id), started, opts.timeoutMs, (d) => (opts.json ? undefined : printLine(`${d.id}  ${d.status}`)), clock);
  } catch (e) {
    process.stderr.write(`deploy ${started.id} was started, but how it ended is not known: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const failure = end.status === "FAILED" ? await client.getDeploymentFailure(appId, end.id).catch(() => null) : null;
  if (opts.json) printJson(failure ? { ...end, failure } : end);
  else if (failure) for (const l of formatFailure(failure)) printLine(l);
  if (!isOver(end)) process.stderr.write(`deploy ${end.id} is not finished; it goes on, only the wait ended\n`);
  return exitCodeOf(end);
}

export function parseMinutes(v: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 1440) throw new Error("--timeout must be minutes, up to 1440");
  return n;
}
