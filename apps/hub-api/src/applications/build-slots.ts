import type { Prisma } from "@prisma/client";
import { BUILD_FLOOR_MIB, BUILD_LIMIT_MAX_MIB } from "../deploy/build-cap";

/**
 * When an image build may start on a server. A build (a Nuxt or Next production build, a `nest build`) easily takes 2-4 GiB and it
 * shares the box with the apps that already serve traffic: two at once on a 4 GiB server ran it out of memory and took every site on it
 * down (VenuePlus frontend, 3 Dec 2026). The rule, in order:
 *
 *  1. An operator's upper limit for the server (optional; null = automatic) is never exceeded.
 *  2. A build always starts when no other build runs on its build host (the build guard caps its memory on the host, build-cap.ts).
 *  3. A further build starts only when the host's free memory, minus what the builds already running there are expected to need, still
 *     holds this build's own need plus a headroom. Needs come from each app's measured build peaks (×1.25), else a high default.
 *  4. No fresh memory reading of the host: wait (a server crash is always worse than waiting).
 *
 * The answer is a {@link BuildWait} the panel shows on the queued deploy ("needs ~X GB, Y GB free"); the build host is the app's build
 * server, else its own server.
 */
export const GIB = 1024 ** 3;
/** What a build is expected to need when its app has no measured build yet: high on purpose (a Nuxt/Next build). */
export const DEFAULT_BUILD_NEED_BYTES = 3 * GIB;
/** Margin over the highest measured peak. */
export const BUILD_NEED_MARGIN = 1.25;
/** Memory left free for the running apps when a further build is admitted. */
export const BUILD_ADMIT_HEADROOM_BYTES = 512 * 1024 ** 2;
/** A memory reading older than this is not trusted for admitting a further build. */
export const METRIC_FRESH_MS = 3 * 60 * 1000;
/** How many measured builds of an app size its next one (the highest of them counts). Wide on purpose: a build that reuses cached
 *  steps peaks far below one that has to run them, and the next one may have to run them all again. */
export const BUILD_NEED_HISTORY = 30;
/** The highest upper limit an operator can set. */
export const BUILD_SLOTS_MAX = 8;
/** The disk a build needs when the app has no image size on record (build-cap.ts uses the same floor). */
export const MIN_BUILD_DISK_BYTES = 5 * GIB;

/** Why a queued deploy waits for its build. `ram`: not enough free memory; `cap`: the server's upper limit; `unknown`: no fresh reading;
 *  `cleanup`: a cleanup has the server for the moment (common/cleanup-hold.ts). */
export interface BuildWait {
  code: "ram" | "cap" | "unknown" | "cleanup";
  needBytes: number;
  freeBytes: number | null;
  running: number;
  limit: number | null;
}

/** The expected memory need of an app's next build: its highest measured peak of the last builds × margin, else the default. */
export function buildNeedBytes(peaks: readonly (bigint | number | null | undefined)[]): number {
  const known = peaks.map((p) => (p == null ? 0 : Number(p))).filter((n) => Number.isFinite(n) && n > 0);
  if (!known.length) return DEFAULT_BUILD_NEED_BYTES;
  return Math.ceil(Math.max(...known) * BUILD_NEED_MARGIN);
}

/** The disk an app's next build needs: twice its last image, at least {@link MIN_BUILD_DISK_BYTES}. */
export function buildDiskNeedBytes(lastImageBytes: bigint | number | null | undefined): number {
  const n = lastImageBytes == null ? 0 : Number(lastImageBytes);
  return Math.max(MIN_BUILD_DISK_BYTES, Number.isFinite(n) ? n * 2 : 0);
}

/** The free memory of a host from its latest metric sample, or null when there is none or it is not fresh. */
export function freeMemoryOf(sample: { ts: Date; memUsed: bigint | number; memTotal: bigint | number } | null | undefined, now: number): number | null {
  if (!sample) return null;
  if (now - sample.ts.getTime() > METRIC_FRESH_MS) return null;
  const free = Number(sample.memTotal) - Number(sample.memUsed);
  return Number.isFinite(free) && free >= 0 ? free : null;
}

/** May a build that needs `needBytes` start now? null = yes; otherwise why it waits. */
export function admitBuild(i: { needBytes: number; runningNeeds: readonly number[]; freeBytes: number | null; limit: number | null }): BuildWait | null {
  const running = i.runningNeeds.length;
  const base = { needBytes: i.needBytes, freeBytes: i.freeBytes, running, limit: i.limit };
  if (i.limit !== null && running >= i.limit) return { code: "cap", ...base };
  if (running === 0) return null;
  if (i.freeBytes === null) return { code: "unknown", ...base };
  const reserved = i.runningNeeds.reduce((a, b) => a + b, 0);
  return i.freeBytes - reserved >= i.needBytes + BUILD_ADMIT_HEADROOM_BYTES ? null : { code: "ram", ...base };
}

/** The operator's upper limit in force: a whole number 1..{@link BUILD_SLOTS_MAX}, else null (automatic). */
export function buildLimitOf(server: { maxConcurrentBuilds?: number | null }): number | null {
  const set = server.maxConcurrentBuilds;
  return typeof set === "number" && Number.isInteger(set) && set >= 1 ? Math.min(BUILD_SLOTS_MAX, set) : null;
}

/** The memory limit (MiB) the operator set for the builds of a server, or null (automatic; also when it cannot be read). */
export async function loadBuildMemoryLimit(prisma: Pick<Prisma.TransactionClient, "server">, serverId: string): Promise<number | null> {
  try {
    const set = (await prisma.server.findUnique({ where: { id: serverId }, select: { buildMemoryLimitMb: true } }))?.buildMemoryLimitMb;
    return typeof set === "number" && set >= BUILD_FLOOR_MIB ? Math.min(BUILD_LIMIT_MAX_MIB, Math.floor(set)) : null;
  } catch {
    return null;
  }
}

/** The fields of an app that decide whether, and where, its deploy builds an image. */
export interface BuildShape {
  source: string;
  gitUrl?: string | null;
  serverId: string;
  buildServerId?: string | null;
  clusterId?: string | null;
}

/**
 * The server a deploy of this app builds on, or null when it builds nothing the gate covers: an image app (a pull), a compose stack
 * stored in Tugra (its own `build:` sections are rare and run through compose), and a swarm app (it builds on the cluster's manager,
 * resolved at deploy time, with its own gate).
 */
export function buildHostOf(app: BuildShape): string | null {
  if (app.clusterId) return null;
  const builds = app.source === "GIT" || (app.source === "COMPOSE" && !!app.gitUrl);
  if (!builds) return null;
  return app.buildServerId || app.serverId;
}

/** Whether a queued deploy is gated as a build: a normal deploy is; a rollback reuses a kept image, and an app move's own deploy runs on
 *  an image built before anything stopped (and must not wait behind other builds while the app is down). */
export function takesBuildSlot(dep: { kind?: string | null; idempotencyKey?: string | null }): boolean {
  if ((dep.kind ?? "DEPLOY") !== "DEPLOY") return false;
  return !(dep.idempotencyKey ?? "").startsWith("move:");
}

/** The RUNNING deploys that count as builds on `host` (the same rules as {@link buildHostOf} and {@link takesBuildSlot}). A deploy whose
 *  build is over (the deploy script's nonce-signed marker) does not: the rest of it, cut-over, soak and health check, builds nothing. */
export function runningBuildsWhere(host: string): Prisma.DeploymentWhereInput {
  return {
    status: "RUNNING",
    kind: "DEPLOY",
    buildFinishedAt: null,
    OR: [{ idempotencyKey: null }, { NOT: { idempotencyKey: { startsWith: "move:" } } }],
    application: {
      clusterId: null,
      AND: [
        { OR: [{ source: "GIT" }, { source: "COMPOSE", gitUrl: { not: null } }] },
        { OR: [{ buildServerId: host }, { buildServerId: null, serverId: host }] },
      ],
    },
  };
}

/** Read a stored wait reason back (a JSON column): null when it is not one. */
export function asBuildWait(v: unknown): BuildWait | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.code !== "ram" && o.code !== "cap" && o.code !== "unknown" && o.code !== "cleanup") return null;
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  return { code: o.code, needBytes: num(o.needBytes) ?? 0, freeBytes: num(o.freeBytes), running: num(o.running) ?? 0, limit: num(o.limit) };
}
