import { BadRequestException, ForbiddenException, Injectable, Logger } from "@nestjs/common";
import type { Monitor } from "@prisma/client";
import { AgentOfflineException, AgentDisconnectedException, AgentUpdateRequiredException } from "../../agent-gateway/agent-offline.exception";
import { AgentWsServer } from "../../agent-gateway/agent-ws.server";
import { PrismaService } from "../../prisma/prisma.service";
import type { CheckResult } from "../checkers";
import { PROBE_CAPABILITY, PROBE_OP, PROBLEM_TEXT, pointsProblem, probeArgs, readAnswer, unknown, type PointResult, type ProbeSubject, type UnknownReason } from "./target";

/** How much longer than the probe itself its answer may take. */
const ANSWER_SLACK_MS = 5_000;
const MAX_KEPT = 5_000;

export interface PointView {
  serverId: string;
  name: string;
  state: "up" | "down" | "unknown";
  reason: UnknownReason | null;
  ms: number;
  msg: string | null;
  checkedAt: Date | null;
}

interface Latest {
  basis: string;
  at: number;
  result: PointResult;
}

type PointServer = { id: string; publicIp: string | null; publicIpv6: string | null };

/** What an answer depends on: one for another address or rule says nothing about the monitor as it is now. */
const basisOf = (m: ProbeSubject): string => JSON.stringify([m.type, m.target, m.method, m.timeoutMs, m.maxRedirects, m.ignoreTls, m.acceptedStatus]);

/** Checks a monitor from the servers chosen for it, next to the hub's own check. */
@Injectable()
export class MonitorPointsService {
  private readonly logger = new Logger(MonitorPointsService.name);
  /** The last answer of each server, by monitor and server. */
  private readonly latest = new Map<string, Latest>();
  private readonly running = new Map<string, { basis: string; done: Promise<void> }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
  ) {}

  /** Chosen servers have to be the team's own, and the monitor one that servers can look at. */
  async assertPossible(teamId: string, m: Parameters<typeof pointsProblem>[0], serverIds: readonly string[]): Promise<void> {
    if (!serverIds.length) return;
    const problem = pointsProblem(m);
    if (problem) throw new BadRequestException({ statusCode: 400, code: `points_${problem}`, message: PROBLEM_TEXT[problem] });
    const ids = [...new Set(serverIds)];
    if ((await this.prisma.server.count({ where: { id: { in: ids }, teamId } })) !== ids.length) throw new ForbiddenException("server does not belong to this team");
  }

  async chosen(monitorId: string): Promise<string[]> {
    return (await this.prisma.monitorPoint.findMany({ where: { monitorId }, select: { serverId: true } })).map((p) => p.serverId);
  }

  /** The servers a monitor is checked from; one that stays keeps what it last saw. */
  async set(monitorId: string, serverIds: readonly string[]): Promise<void> {
    const ids = [...new Set(serverIds)];
    await this.prisma.$transaction([
      this.prisma.monitorPoint.deleteMany({ where: { monitorId, serverId: { notIn: ids } } }),
      this.prisma.monitorPoint.createMany({ data: ids.map((serverId) => ({ monitorId, serverId })), skipDuplicates: true }),
    ]);
    for (const k of this.latest.keys()) if (k.startsWith(`${monitorId}:`) && !ids.includes(k.slice(monitorId.length + 1))) this.latest.delete(k);
  }

  async views(monitorIds: string[]): Promise<Map<string, PointView[]>> {
    const out = new Map<string, PointView[]>();
    if (!monitorIds.length) return out;
    const rows = await this.prisma.monitorPoint.findMany({ where: { monitorId: { in: monitorIds } }, include: { server: { select: { name: true, teamId: true } }, monitor: { select: { teamId: true } } }, orderBy: [{ server: { name: "asc" } }, { serverId: "asc" }] });
    for (const r of rows) {
      if (r.server.teamId !== r.monitor.teamId) continue; // moved to another team this moment
      const view: PointView = { serverId: r.serverId, name: r.server.name, state: r.state as PointView["state"], reason: r.reason as UnknownReason | null, ms: r.ms, msg: r.msg, checkedAt: r.checkedAt };
      out.set(r.monitorId, [...(out.get(r.monitorId) ?? []), view]);
    }
    return out;
  }

  /**
   * The hub's own check and what the servers see at the same time. When the hub sees a problem it waits for all of them, so that one place
   * alone does not make an outage. Otherwise it waits for none, because checks run one after another: what they see counts at the next check.
   */
  async look(m: Monitor, own: Promise<CheckResult>): Promise<{ own: CheckResult; points: PointResult[] }> {
    // of the monitor's own team only: a server that has moved to another one since is not asked any more
    own.catch(() => undefined); // it may fail while the servers are looked up; whoever waits for it below is told
    const rows = await this.prisma.monitorPoint
      .findMany({ where: { monitorId: m.id, server: { teamId: m.teamId } }, select: { server: { select: { id: true, publicIp: true, publicIpv6: true } } } })
      .catch(() => []);
    if (!rows.length) return { own: await own, points: [] };
    if (pointsProblem(m)) {
      // the address has changed since, that of an app for one: what the servers saw was another one
      await this.prisma.monitorPoint.updateMany({ where: { monitorId: m.id }, data: { state: "unknown", reason: "blocked", ms: 0, msg: null, checkedAt: new Date() } }).catch(() => undefined);
      return { own: await own, points: rows.map((r) => unknown(r.server.id, "blocked")) };
    }
    const rounds = Promise.all(rows.map((r) => this.start(m, r.server)));
    const result = await own;
    if (result.up === m.upsideDown) await rounds;
    const oldest = Date.now() - 2 * m.intervalSec * 1000 - m.timeoutMs - ANSWER_SLACK_MS;
    const basis = basisOf(m);
    return {
      own: result,
      points: rows.map((r) => {
        const last = this.latest.get(key(m.id, r.server.id));
        return last && last.basis === basis && last.at >= oldest ? last.result : unknown(r.server.id, "waiting");
      }),
    };
  }

  /** One probe per monitor and server at a time. It never fails: what goes wrong is an answer too. */
  private start(m: Monitor, server: PointServer): Promise<void> {
    const k = key(m.id, server.id);
    const basis = basisOf(m);
    const going = this.running.get(k);
    if (going?.basis === basis) return going.done;
    const run = { basis, done: Promise.resolve() };
    this.running.set(k, run);
    run.done = this.probe(m, server)
      .then(async (result) => {
        if (this.running.get(k) !== run) return; // the monitor was changed meanwhile, and the server is looking at the new address
        const at = Date.now();
        this.latest.set(k, { basis, at, result });
        if (this.latest.size > MAX_KEPT) for (const [other, l] of this.latest) if (l.at < at - 3_600_000) this.latest.delete(other); // of monitors that are gone
        // no row any more: the server was taken off the monitor meanwhile, and nothing is remembered of it
        const { count } = await this.prisma.monitorPoint.updateMany({
          where: { monitorId: m.id, serverId: server.id },
          data: { state: result.state, reason: result.reason, ms: result.ms, msg: result.msg || null, checkedAt: new Date(at) },
        });
        if (!count) this.latest.delete(k);
      })
      .catch((e: unknown) => this.logger.warn(`the result of a check from a server was not stored: ${e instanceof Error ? e.name : "error"}`))
      .finally(() => {
        if (this.running.get(k) === run) this.running.delete(k);
      });
    return run.done;
  }

  private async probe(m: Monitor, server: PointServer): Promise<PointResult> {
    if (!this.agentWs.isOnline(server.id)) return unknown(server.id, "offline");
    if (!this.agentWs.supportsOp(server.id, PROBE_OP)) return unknown(server.id, "outdated");
    const args = probeArgs(m, [server.publicIp, server.publicIpv6]);
    try {
      const r = await this.agentWs.sendOp(server.id, PROBE_OP, args, PROBE_CAPABILITY, Number(args.timeoutMs) + ANSWER_SLACK_MS);
      return readAnswer(server.id, m, r.exitCode, r.output);
    } catch (e) {
      return unknown(server.id, reasonOf(e));
    }
  }
}

const key = (monitorId: string, serverId: string): string => `${monitorId}:${serverId}`;

function reasonOf(e: unknown): UnknownReason {
  if (e instanceof AgentOfflineException || e instanceof AgentDisconnectedException) return "offline";
  if (e instanceof AgentUpdateRequiredException) return "outdated";
  if (e instanceof ForbiddenException) return "not_granted";
  return "no_answer";
}
