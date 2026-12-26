import { Injectable, Logger } from "@nestjs/common";
import type { ContainerState } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { mapLimit } from "../importer/sources/map-limit";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { NotificationsService } from "../notifications/notifications.service";
import { composeAppsByProject, resolveContainerLabel, type ComposeAppRow } from "../metrics/container-metrics.service";
import {
  CONTAINER_HEALTH_SCRIPT,
  parseHealthOutput,
  diffContainerStates,
  isSettling,
  memUnderPressure,
  COOLDOWN_MS,
  type ContainerSnap,
  type PrevState,
  type NextState,
} from "./container-health";
import { sendTemplated } from "./template-ops";

const POLL_TIMEOUT_MS = 15_000;
const SEED_WINDOW_SEC = 120; // first tick: look back this far for the events cursor
// Servers polled at once. Each poll mostly waits on the agent, but every one also uses the (small) DB pool, so
// the bound is low: a 50-server tick finishes in a few round-trips instead of 50 in a row.
const CHECK_CONCURRENCY = 4;
// An UNCHANGED container row is not rewritten each tick; its `updatedAt` (which `reduceHealth` reads as "observed
// recently", trusted for CONTAINER_STATE_MAX_AGE_MS = 180 s) is refreshed at most this often, in ONE statement
// per server. Worst-case age a reader sees = this + one poll interval (60 s) = 150 s < 180 s.
const STATE_REFRESH_MS = 90_000;
const MEM_WINDOW_MS = 5 * 60 * 1000; // look back this far for container-metric samples when judging mem pressure
const MEM_SAMPLE_MAX_AGE_MS = 60 * 1000; // newest sample must be at most this old (agent samples ~15s) — else stale
const MAX_LOG_FETCH_PER_TICK = 8; // cap the extra `docker logs` pulls per server per tick (a mass-crash storm)
const LOG_TAIL_LINES = 80;
const LOG_TAIL_MAX_BYTES = 8192; // frozen pre-crash log snapshot kept on the ContainerEvent row
// A plain docker container name — defence in depth before a name reaches the logs command (names come from
// `docker inspect` output, so this only ever rejects something already impossible).
const CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

/**
 * One container-health tick: for every ONLINE server with a reachable agent, run the read-only inspect+events
 * script over the "bulk" capability, diff against ContainerState, and fire crash/OOM on a TRANSITION only.
 * Each server is isolated (a failure warns + skips, never a false alert). Never throws.
 */
export interface TickResult {
  settling: boolean;
  settlingKeys: string[];
}

@Injectable()
export class ContainerHealthRunnerService {
  private readonly logger = new Logger(ContainerHealthRunnerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly notifications: NotificationsService,
  ) {}

  private inFlight: Promise<TickResult> | null = null;

  /** One poll over every online server. Resolves `settling: true` when any container is mid-transition (see
   *  `isSettling`), so the scheduler can re-check soon; `settlingKeys` names them (`serverId/containerName`) so
   *  the scheduler can budget quick re-checks per container. Overlapping calls (the interval job and a fast
   *  follow-up) share one run instead of racing the same ContainerState rows. */
  runTick(): Promise<TickResult> {
    if (!this.inFlight) {
      this.inFlight = this.tick().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async tick(): Promise<TickResult> {
    const all = await this.prisma.server.findMany({ where: { status: "ONLINE" }, select: { id: true, name: true, teamId: true, hostname: true } });
    const servers = all.filter((s) => this.agentWs.isOnline(s.id));
    const settlingKeys: string[] = [];
    if (servers.length === 0) return { settling: false, settlingKeys };
    // Three statements for the whole fleet (previous states, apps, databases), grouped per server here, instead
    // of three per server per tick.
    const ids = servers.map((s) => s.id);
    const [stateRows, appRows, dbRows] = await Promise.all([
      this.prisma.containerState.findMany({ where: { serverId: { in: ids } } }),
      this.prisma.application.findMany({ where: { serverId: { in: ids } }, select: { id: true, serverId: true, name: true, status: true, memoryMb: true, source: true, composeAdopt: true } }),
      this.prisma.database.findMany({ where: { serverId: { in: ids } }, select: { id: true, serverId: true, name: true, memoryMb: true } }),
    ]);
    const group = <T extends { serverId: string }>(rows: T[]): Map<string, T[]> => {
      const m = new Map<string, T[]>();
      for (const r of rows) {
        const arr = m.get(r.serverId);
        if (arr) arr.push(r);
        else m.set(r.serverId, [r]);
      }
      return m;
    };
    const statesBy = group(stateRows);
    const appsBy = group(appRows);
    const dbsBy = group(dbRows);
    await mapLimit(servers, CHECK_CONCURRENCY, async (server) => {
      try {
        const names = await this.checkServer(server, { prevRows: statesBy.get(server.id) ?? [], apps: appsBy.get(server.id) ?? [], dbs: dbsBy.get(server.id) ?? [] });
        for (const name of names) settlingKeys.push(`${server.id}/${name}`);
      } catch (e) {
        this.logger.warn(`container-health check failed for server ${server.id}: ${String(e)}`);
      }
    });
    return { settling: settlingKeys.length > 0, settlingKeys };
  }

  /** Persists the server's container states; returns the names of the containers that are still settling. */
  private async checkServer(
    server: { id: string; name: string; teamId: string; hostname: string | null },
    ctx: {
      prevRows: ContainerState[];
      apps: ({ id: string; name: string; status: string; memoryMb: number | null } & ComposeAppRow)[];
      dbs: { id: string; name: string; memoryMb: number | null }[];
    },
  ): Promise<string[]> {
    const { prevRows, apps, dbs } = ctx;
    const seed = prevRows.length === 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const cursor = seed ? nowSec - SEED_WINDOW_SEC : Math.max(nowSec - SEED_WINDOW_SEC, ...prevRows.map((r) => Number(r.lastEventTs)));

    const r = await sendTemplated(this.agentWs, server.id, "container.health", { since: String(Math.max(0, Math.floor(cursor))) }, CONTAINER_HEALTH_SCRIPT(cursor), POLL_TIMEOUT_MS);
    if (r.exitCode !== 0) {
      this.logger.warn(`container-health list failed on server ${server.id} (exit ${r.exitCode})`);
      return []; // state untouched → no false transitions
    }
    const parsed = parseHealthOutput(r.output);
    if (parsed.truncated) this.logger.warn(`container-health output truncated on server ${server.id} (too many containers)`);

    const appsById = new Map(apps.map((a) => [a.id, a.name]));
    const dbsById = new Map(dbs.map((d) => [d.id, d.name]));
    // A compose container without a `tugra_` name (a `container_name:`, an adopted stack) is this server's app by its project label.
    const projects = composeAppsByProject(apps);
    const labelOf = (c: ContainerSnap) => resolveContainerLabel(c.name, appsById, dbsById, undefined, projects.get(c.composeProject ?? ""));
    const stoppedAppIds = new Set(apps.filter((a) => a.status === "STOPPED").map((a) => a.id));
    // resourceId → declared memory limit (MB). Only a resource with a memoryMb limit is a candidate; the
    // sample's own memTotal is then checked against it (below) so a COMPOSE/stale limit that isn't actually
    // applied to the container can't produce a bogus "N% of the limit" alert.
    const memLimitByResource = new Map<string, number>();
    for (const a of apps) if (a.memoryMb && a.memoryMb > 0) memLimitByResource.set(a.id, a.memoryMb);
    for (const d of dbs) if (d.memoryMb && d.memoryMb > 0) memLimitByResource.set(d.id, d.memoryMb);
    // Recent per-container memory samples (agent-pushed docker stats) for the pre-OOM pressure check. Only the
    // RUNNING managed apps/dbs that declare a memory limit can ever alert, so only those containers are read
    // (usually none: no query at all) instead of five minutes of every container on the server.
    // memTotal is docker stats' LIMIT column (== cgroup limit when one is set, else host RAM); containerId
    // + ts let us scope to the current incarnation and reject stale data.
    const memCandidates: string[] = [];
    if (memLimitByResource.size > 0) {
      for (const snap of parsed.containers) {
        if (snap.status !== "running") continue;
        const l = labelOf(snap);
        if ((l.kind === "app" || l.kind === "db") && l.resourceId && memLimitByResource.has(l.resourceId)) memCandidates.push(snap.name);
      }
    }
    const metricRows = memCandidates.length
      ? await this.prisma.containerMetric.findMany({
          where: { serverId: server.id, containerName: { in: memCandidates }, ts: { gte: new Date(Date.now() - MEM_WINDOW_MS) } },
          select: { containerName: true, containerId: true, memPct: true, memTotal: true, ts: true },
          orderBy: { ts: "asc" },
        })
      : [];
    type MemSample = { containerId: string; memPct: number; memTotal: bigint; ts: Date };
    const memSamplesByName = new Map<string, MemSample[]>();
    for (const m of metricRows) {
      const sample: MemSample = { containerId: m.containerId, memPct: m.memPct, memTotal: m.memTotal, ts: m.ts };
      const arr = memSamplesByName.get(m.containerName);
      if (arr) arr.push(sample);
      else memSamplesByName.set(m.containerName, [sample]);
    }
    const prevByName = new Map(prevRows.map((row) => [row.containerName, row]));
    const now = Date.now();
    let logFetches = 0;
    const refreshNames: string[] = [];

    for (const snap of parsed.containers) {
      const prevRow = prevByName.get(snap.name);
      if (seed) {
        await this.persist(server.id, snap, this.seedState(snap, parsed.events, now), prevRow);
        continue;
      }
      const prev: PrevState | undefined = prevRow
        ? {
            containerId: prevRow.containerId,
            restartCount: prevRow.restartCount,
            finishedAt: prevRow.finishedAt ? prevRow.finishedAt.toISOString() : null,
            lastEventTs: Number(prevRow.lastEventTs),
            lastNotifiedKey: prevRow.lastNotifiedKey,
            lastNotifiedAt: prevRow.lastNotifiedAt ? prevRow.lastNotifiedAt.getTime() : null,
            restartCountAtNotify: prevRow.restartCountAtNotify,
            health: prevRow.health,
            unhealthySince: prevRow.unhealthySince ? prevRow.unhealthySince.getTime() : null,
            healthNotifiedAt: prevRow.healthNotifiedAt ? prevRow.healthNotifiedAt.getTime() : null,
          }
        : undefined;
      const { fire, healthFire, event, next } = diffContainerStates(prev, snap, parsed.events, { now });

      // Freeze the pre-crash log tail at the moment of a detected death — `docker logs` would otherwise lose
      // it on the next recreate. Bounded per tick so a mass crash can't turn one poll into a log storm.
      let logTail: string | null = null;
      if (event && logFetches < MAX_LOG_FETCH_PER_TICK) {
        logFetches++;
        logTail = await this.fetchLogTail(server.id, snap.name);
      }

      // Don't alert on Tugra's own control-plane stack (noisy during self-update) or on an app the operator
      // deliberately stopped. A fired-but-suppressed death still persists `next` (so it isn't re-fired later).
      const label = labelOf(snap);
      const suppressed = label.kind === "system" || (label.kind === "app" && !!label.resourceId && stoppedAppIds.has(label.resourceId));
      if (fire && !suppressed) {
        await this.notifications
          .fireForEvent(server.teamId, fire.type, {
            serverId: server.id,
            serverName: server.name,
            hostname: server.hostname ?? "",
            containerName: snap.name,
            label: label.label,
            kind: label.kind,
            resourceId: label.resourceId ?? "",
            exitCode: fire.exitCode,
            restartDelta: fire.restartDelta,
            oomKilled: fire.oomKilled,
            // `reason` (exit-code meaning) is safe to send to external channels; the raw pre-crash log tail
            // is NOT — it can carry secrets — so it stays on the ContainerEvent row (in-app, access-controlled).
            reason: event ? event.reason : "",
          })
          .catch(() => undefined);
      }
      // Unhealthy-healthcheck alert (same suppression). Carries no logs/secrets — just the health state.
      if (healthFire && !suppressed) {
        await this.notifications
          .fireForEvent(server.teamId, healthFire.type, {
            serverId: server.id,
            serverName: server.name,
            hostname: server.hostname ?? "",
            containerName: snap.name,
            label: label.label,
            kind: label.kind,
            resourceId: label.resourceId ?? "",
            health: snap.health ?? "",
            unhealthySince: healthFire.unhealthySince ? new Date(healthFire.unhealthySince).toISOString() : "",
          })
          .catch(() => undefined);
      }
      // Write only a row that CHANGED; an unchanged one is only freshness-refreshed (batched, after the loop).
      if (prevRow && sameState(prevRow, stateData(next)) && (prevRow.composeProject ?? null) === (snap.composeProject ?? null)) {
        if (now - prevRow.updatedAt.getTime() >= STATE_REFRESH_MS) refreshNames.push(snap.name);
      } else {
        await this.persist(server.id, snap, next, prevRow);
      }

      // Pre-OOM memory-pressure alert — only for a RUNNING managed app/db that genuinely runs under a memory
      // limit (else memPct is share-of-host, meaningless). Guards: scope samples to THIS incarnation, require
      // the sample's own memTotal to match the declared limit (rejects a COMPOSE/stale/unredeployed limit),
      // require the newest sample to be fresh (rejects a dead container / stopped agent), own cooldown + same
      // suppression, and a sustained-high series.
      const memLimitMb = (label.kind === "app" || label.kind === "db") && label.resourceId ? memLimitByResource.get(label.resourceId) : undefined;
      if (memLimitMb && !suppressed && snap.status === "running") {
        const samples = (memSamplesByName.get(snap.name) ?? []).filter((m) => m.containerId === snap.id);
        const latest = samples[samples.length - 1];
        const limitBytes = memLimitMb * 1024 * 1024;
        const runsUnderLimit = latest != null && Math.abs(Number(latest.memTotal) - limitBytes) <= limitBytes * 0.05;
        const fresh = latest != null && now - latest.ts.getTime() < MEM_SAMPLE_MAX_AGE_MS;
        const memCooldown = prevRow?.memNotifiedAt != null && now - prevRow.memNotifiedAt.getTime() < COOLDOWN_MS;
        if (runsUnderLimit && fresh && !memCooldown && memUnderPressure(samples.map((m) => m.memPct))) {
          await this.notifications
            .fireForEvent(server.teamId, "container_mem_pressure", {
              serverId: server.id,
              serverName: server.name,
              hostname: server.hostname ?? "",
              containerName: snap.name,
              label: label.label,
              kind: label.kind,
              resourceId: label.resourceId ?? "",
              memPct: Math.round(latest.memPct),
              limitMb: memLimitMb,
            })
            .catch(() => undefined);
          // Record the cooldown on the (just-upserted) row. memNotifiedAt isn't in persist()'s data, so the
          // health upsert never clobbers it; best-effort (the row can't be gone — we just wrote it).
          await this.prisma.containerState
            .update({ where: { serverId_containerName: { serverId: server.id, containerName: snap.name } }, data: { memNotifiedAt: new Date(now) } })
            .catch(() => undefined);
        }
      }

      // Append the timeline row AFTER state is persisted, isolated per container: a bad row (or a byte Postgres
      // rejects) must never drop another container's episode or abort the tick.
      if (event) {
        try {
          await this.prisma.containerEvent.create({
            data: {
              serverId: server.id,
              containerName: snap.name,
              containerId: snap.id,
              ts: event.ts > 0 ? new Date(event.ts * 1000) : new Date(now),
              kind: event.kind,
              exitCode: event.exitCode,
              oomKilled: event.oomKilled,
              restartCount: event.restartCount,
              restartDelta: event.restartDelta,
              reason: event.reason,
              logTail,
              composeProject: snap.composeProject ?? null,
            },
          });
        } catch (e) {
          this.logger.warn(`container-event write failed for ${snap.name} on server ${server.id}: ${String(e)}`);
        }
      }
    }

    // Drop rows for containers that no longer exist (removed/renamed) so the table stays bounded.
    const liveNames = parsed.containers.map((c) => c.name);
    // No live container: drop every row of the server (a NUL placeholder in notIn is rejected by PostgreSQL as invalid UTF-8).
    // Skipped when every stored row is still live (the steady state): nothing to delete, so no statement.
    const live = new Set(liveNames);
    if (prevRows.some((r) => !live.has(r.containerName))) {
      await this.prisma.containerState.deleteMany({ where: liveNames.length ? { serverId: server.id, containerName: { notIn: liveNames } } : { serverId: server.id } });
    }
    if (refreshNames.length) {
      // One statement keeps every unchanged row's `updatedAt` inside the freshness window readers require.
      await this.prisma.containerState
        .updateMany({ where: { serverId: server.id, containerName: { in: refreshNames } }, data: { updatedAt: new Date(now) } })
        .catch(() => undefined);
    }
    // A container of a deliberately stopped app is expected to sit exited; only a live transition is "settling".
    return parsed.containers
      .filter((c) => {
        if (!isSettling(c, now)) return false;
        const label = labelOf(c);
        return !(label.kind === "app" && !!label.resourceId && stoppedAppIds.has(label.resourceId));
      })
      .map((c) => c.name);
  }

  /** Grab the last log lines of a just-crashed container over the "logs" capability (same gate as the
   *  interactive log reader — an operator who revoked "logs" gets no captured tail). Best-effort: any failure
   *  (capability denied, container already gone, timeout) returns null so the tick never breaks. `pipefail`
   *  propagates a `docker logs` failure past the `tail` pipe; NULs are stripped (Postgres TEXT rejects 0x00). */
  private async fetchLogTail(serverId: string, container: string): Promise<string | null> {
    if (!CONTAINER_RE.test(container)) return null;
    try {
      const cmd = `set -o pipefail; docker logs --tail ${LOG_TAIL_LINES} --timestamps ${container} 2>&1 | tail -c ${LOG_TAIL_MAX_BYTES}`;
      const r = await this.agentWs.sendCommand(serverId, cmd, "logs", POLL_TIMEOUT_MS);
      if (r.exitCode !== 0) return null;
      const out = (r.output ?? "").replace(/\u0000/g, "").trim();
      return out ? out.slice(0, LOG_TAIL_MAX_BYTES) : null;
    } catch {
      return null;
    }
  }

  /** Baseline row for a container seen for the first time (seed tick) — records state, never alerts. */
  private seedState(snap: ContainerSnap, events: { name: string; ts: number }[], now: number): NextState {
    const maxEventTs = events.filter((e) => e.name === snap.name).reduce((m, e) => Math.max(m, e.ts), 0);
    // A container already unhealthy at first contact is treated as "acknowledged by the seed" (unhealthySince
    // == healthNotifiedAt == now), so the diff sees this episode as already-alerted and stays silent on the
    // next tick — seed never alerts, matching the crash baseline. A later recover→re-fail is a new episode.
    const unhealthyAtSeed = snap.health === "unhealthy" ? now : null;
    return {
      containerId: snap.id,
      status: snap.status,
      exitCode: snap.exitCode,
      oomKilled: snap.oomKilled,
      restartCount: snap.restartCount,
      startedAt: snap.startedAt,
      finishedAt: snap.finishedAt,
      health: snap.health,
      lastEventTs: maxEventTs,
      lastNotifiedKey: null,
      lastNotifiedAt: null,
      restartCountAtNotify: snap.restartCount,
      unhealthySince: unhealthyAtSeed,
      healthNotifiedAt: unhealthyAtSeed,
    };
  }

  private async persist(serverId: string, snap: ContainerSnap, next: NextState, prev?: ContainerState): Promise<void> {
    const composeProject = snap.composeProject ?? null;
    const composeProjectSince = composeProject === null ? null : prev?.composeProject === composeProject ? (prev.composeProjectSince ?? new Date()) : new Date();
    const data = { ...stateData(next), composeProject, composeProjectSince };
    await this.prisma.containerState.upsert({
      where: { serverId_containerName: { serverId, containerName: snap.name } },
      create: { serverId, containerName: snap.name, ...data },
      update: data,
    });
  }
}

/** The persisted columns of a ContainerState row, from a diffed NextState. */
function stateData(next: NextState) {
  return {
    containerId: next.containerId,
    status: next.status,
    exitCode: next.exitCode,
    oomKilled: next.oomKilled,
    restartCount: next.restartCount,
    startedAt: next.startedAt ? new Date(next.startedAt) : null,
    finishedAt: next.finishedAt ? new Date(next.finishedAt) : null,
    health: next.health,
    lastEventTs: BigInt(Math.max(0, Math.floor(next.lastEventTs))),
    lastNotifiedKey: next.lastNotifiedKey,
    lastNotifiedAt: next.lastNotifiedAt ? new Date(next.lastNotifiedAt) : null,
    restartCountAtNotify: next.restartCountAtNotify,
    unhealthySince: next.unhealthySince ? new Date(next.unhealthySince) : null,
    healthNotifiedAt: next.healthNotifiedAt ? new Date(next.healthNotifiedAt) : null,
  };
}

const ms = (d: Date | null) => (d ? d.getTime() : null);

/** True when writing `data` would not change the stored row (every persisted column equal). */
export function sameState(row: ContainerState, data: ReturnType<typeof stateData>): boolean {
  return (
    row.containerId === data.containerId &&
    row.status === data.status &&
    row.exitCode === data.exitCode &&
    row.oomKilled === data.oomKilled &&
    row.restartCount === data.restartCount &&
    ms(row.startedAt) === ms(data.startedAt) &&
    ms(row.finishedAt) === ms(data.finishedAt) &&
    row.health === data.health &&
    row.lastEventTs === data.lastEventTs &&
    row.lastNotifiedKey === data.lastNotifiedKey &&
    ms(row.lastNotifiedAt) === ms(data.lastNotifiedAt) &&
    row.restartCountAtNotify === data.restartCountAtNotify &&
    ms(row.unhealthySince) === ms(data.unhealthySince) &&
    ms(row.healthNotifiedAt) === ms(data.healthNotifiedAt)
  );
}
