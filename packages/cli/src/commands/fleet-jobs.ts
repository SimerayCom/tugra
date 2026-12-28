import type { CleanupPreviewShape, FleetJobRow, FleetJobShape, TugraClient } from "../client";
import { plain, printJson, printNote, printRow } from "../output";
import { follow, type Clock } from "./deploy-wait";

type Item = FleetJobShape["items"][number];
export type NameOf = (serverId: string) => string;

const KINDS: Record<string, string> = { "server-scan": "scan", cleanup: "cleanup", "patch-check": "update check", "patch-apply": "OS update" };
export const kindName = (kind: string): string => KINDS[kind] ?? kind;

export function bytes(n: number): string {
  const units = ["B", "kB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

const REMOVES: Record<string, string> = { images: "unused image layers", buildCache: "build cache", volumes: "UNUSED VOLUMES, with the data in them", journal: "old system journal" };
/** What a cleanup would remove from one server. */
export function formatPreview(name: string, p: CleanupPreviewShape): string[] {
  const keeps: Record<string, string> = { buildCache: ` (keeps ${p.cacheKeepGb} GB)`, journal: ` (keeps ${p.journalKeepMb} MB)` };
  return [
    `${name}: about ${bytes(p.totalBytes)}`,
    ...p.items.map((i) => `  ${REMOVES[i.kind] ?? i.kind}${i.count === null ? "" : `: ${i.count}`}${keeps[i.kind] ?? ""}, ${i.bytes === null ? "size not known" : bytes(i.bytes)}`),
    ...(p.volumes?.candidates ?? []).map((v) => `    ${v.name}, made ${v.createdAt}`),
    ...(p.volumes && p.volumes.state !== "listed" ? [`  unused volumes stay: ${p.volumes.state === "agent_outdated" ? "update the agent of this server to include them" : "the server could not list them"}`] : []),
  ];
}

interface PatchResult {
  online?: boolean;
  error?: string;
  exitCode?: number;
  servicesRestarted?: string[];
  servicesDown?: string[];
  updates?: { count: number; supported?: boolean; applyRunning?: boolean; securityCount?: number | null; checkFailed?: boolean; rebootRequired?: boolean; dpkgInterrupted?: unknown };
}

/** The hub calls a check done once the server answered, also when the answer holds no list of updates. */
const unread = (kind: string, item: Item): boolean => {
  const u = (item.result as PatchResult | undefined)?.updates;
  return kind === "patch-check" && item.state === "done" && (!u || !!u.checkFailed || u.supported === false);
};

/** One server's outcome in words; empty when its state says it all. */
export function resultText(kind: string, item: Item): string {
  const r = (item.result ?? {}) as PatchResult & { containers?: number; reclaimed?: string; volumes?: { removed: number; left: number } };
  if (r.online === false) return "the server's agent is offline";
  if (r.error) return plain(r.error).trim().slice(-500);
  if (item.state !== "done" && item.state !== "failed") return "";
  if (item.withheld) return "result not shown: the server was removed or you no longer have access to it";
  const services = [r.servicesRestarted?.length ? `started again: ${r.servicesRestarted.join(", ")}` : "", r.servicesDown?.length ? `STILL DOWN: ${r.servicesDown.join(", ")}` : ""];
  const parts =
    kind === "server-scan"
      ? [r.containers === undefined ? "" : `${r.containers} containers`]
      : kind === "cleanup"
        ? [r.reclaimed && r.reclaimed !== "0B" ? `freed ${r.reclaimed}` : r.volumes ? "" : "nothing to free", r.volumes ? `${r.volumes.removed} volumes removed, ${r.volumes.left} kept` : ""].filter(Boolean)
        : kind === "patch-check"
          ? !r.updates || unread(kind, item)
            ? [r.updates?.supported === false ? "its package manager is not supported, so the updates are not known" : "the updates could not be read"]
            : [
                r.updates.count ? `${r.updates.count} updates${r.updates.securityCount ? ` (${r.updates.securityCount} security)` : ""}` : "up to date",
                r.updates.rebootRequired ? "needs a reboot" : "",
                r.updates.dpkgInterrupted ? "an earlier update was cut off half way" : "",
                r.updates.applyRunning ? "an update runs there now, so this can change" : "",
              ]
          : kind === "patch-apply"
            ? [r.exitCode ? `the package manager ended with ${r.exitCode}` : "", ...services]
            : [];
  return parts.filter(Boolean).join(", ");
}

/** The part of a live log that was not shown yet. The hub sends only the end of a long log, so its start moves on. */
export function unseen(shown: string, now: string): string {
  if (now.startsWith(shown)) return now.slice(shown.length);
  for (let n = Math.min(shown.length, now.length); n > 0; n--) if (shown.endsWith(now.slice(0, n))) return now.slice(n);
  return now;
}

/** Tells what is new in each answer: a server that started or ended, and the lines it printed. */
export function jobPrinter(nameOf: NameOf, say: (line: string) => void): (job: FleetJobShape) => void {
  const states = new Map<string, string>();
  const logs = new Map<string, string>();
  return (job) => {
    for (const it of job.items) {
      const over = it.state !== "pending" && it.state !== "running";
      const before = logs.get(it.serverId) ?? "";
      // a line that is still being written waits for its end
      const log = plain(it.log ?? "");
      const lines = unseen(before, over ? log : log.slice(0, log.lastIndexOf("\n") + 1));
      if (states.get(it.serverId) !== it.state && it.state !== "pending" && !over) say(`${nameOf(it.serverId)}: started`);
      if (lines) {
        for (const l of lines.replace(/\n$/, "").split("\n")) say(`  ${job.items.length > 1 ? `${nameOf(it.serverId)}  ` : ""}${l}`);
        logs.set(it.serverId, before + lines);
      }
      if (over && states.get(it.serverId) !== it.state) {
        const text = resultText(job.kind, it);
        say(`${nameOf(it.serverId)}: ${it.state === "halted" ? "not started" : it.state}${text ? `, ${text}` : ""}`);
      }
      states.set(it.serverId, it.state);
    }
  };
}

/** The reason names servers by id; a person knows them by name. */
const haltText = (job: FleetJobShape, nameOf: NameOf): string => {
  const ids = new Set(job.items.map((i) => i.serverId));
  return plain(job.haltedReason ?? "").replace(/[\w-]+/g, (word) => (ids.has(word) ? nameOf(word) : word));
};

/** 0: every server asked for is done. 1: one failed, could not be read, was skipped or was not reached. 2: it still runs. */
export function jobExit(job: FleetJobShape): number {
  if (job.failed > 0 || job.haltedReason || job.skipped.length > 0 || job.items.some((i) => unread(job.kind, i))) return 1;
  return job.finishedAt ? 0 : 2;
}

export function jobSummary(job: FleetJobShape, nameOf: NameOf): string[] {
  return [
    `${kindName(job.kind)} ${job.id}: ${job.finishedAt ? "finished" : "running"}, ${job.done - job.failed} of ${job.total} done${job.failed ? `, ${job.failed} failed` : ""}`,
    ...(job.haltedReason ? [`stopped: ${haltText(job, nameOf)}`] : []),
    ...(job.skipped.length ? [`skipped by the hub (no permission, protected or removed): ${job.skipped.map(nameOf).join(", ")}`] : []),
  ];
}

export function jobRow(j: FleetJobRow): Record<string, unknown> {
  return {
    id: j.id,
    kind: kindName(j.kind),
    started: j.createdAt,
    state: !j.finishedAt ? "running" : j.haltedReason ? "stopped" : j.failed ? "failed" : "finished",
    progress: `${j.done}/${j.total}${j.failed ? ` (${j.failed} failed)` : ""}`,
  };
}

/**
 * Tell about jobs that were just started or asked for: once, or with `wait` until each is over. They run in the hub, so a wait that ends
 * early (its time is up, the hub stays away) stops nothing. The exit code is the worst of them. `list`: `--json` prints an array.
 */
export async function reportJobs(
  client: Pick<TugraClient, "getFleetJob">,
  jobs: FleetJobShape[],
  nameOf: NameOf,
  opts: { wait?: boolean; timeoutMs: number; json?: boolean; list?: boolean },
  clock: Clock = { now: () => Date.now(), sleep: () => new Promise((r) => setTimeout(r, 5_000)) },
): Promise<number> {
  const say = (l: string) => (opts.json ? undefined : printRow(l));
  const until = clock.now() + opts.timeoutMs;
  const ends: FleetJobShape[] = [];
  let lost = false;
  for (const job of jobs) {
    let last = job;
    if (opts.wait && !lost) {
      const print = jobPrinter(nameOf, say);
      try {
        await follow(() => client.getFleetJob(job.id), job, (j) => !!j.finishedAt, Math.max(0, until - clock.now()), (j) => {
          last = j;
          print(j);
        }, clock);
      } catch (e) {
        lost = true; // the hub will not answer for the others either
        printNote(`the ${kindName(job.kind)} was started and runs in the hub, but how it ends is not known: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    ends.push(last);
    for (const l of jobSummary(last, nameOf)) say(l);
    if (!last.finishedAt) say(`it goes on in the hub; follow it with: tugra fleet job ${last.id} --wait`);
  }
  if (opts.json) printJson(opts.list ? ends : ends[0]);
  const codes = ends.map(jobExit);
  if (codes.includes(1)) return 1;
  return opts.wait && codes.includes(2) ? 2 : 0;
}
