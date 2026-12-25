import { Injectable } from "@nestjs/common";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { PrismaService } from "../prisma/prisma.service";
import type { EndReason, WaitReason } from "./dto";

/** One attempt of a run: the name of its container is made of these two, so an operation can only ever reach its own attempt. */
export interface AttemptRef {
  run: string;
  attempt: number;
}
export interface StartSpec extends AttemptRef {
  image: string;
  commit: string;
  command: string[];
  cpuMilli: number;
  memMb: number;
  scratchMb: number;
  pids: number;
  timeoutSec: number;
}
export type StartAnswer = { ok: true; revisionMatch: boolean | null } | { ok: false; reason: EndReason; detail: string };
export type StatusAnswer =
  | { state: "running"; cpuMs: number | null; memPeakBytes: number | null }
  | { state: "ended"; exitCode: number | null; oom: boolean; ranMs: number | null }
  | { state: "missing" };
/** What of the attempt is still on the worker. */
export interface Leftovers {
  containers: number;
  volumes: number;
  networks: number;
}

/**
 * Where a test runs. Every method throws when the worker did not give an answer that can be read; the engine then knows nothing, and
 * treats it as nothing: never as a pass, never as "it is gone".
 */
export interface TestExecutor {
  /** Why this worker cannot take a run that needs `memMb` now; null when it can. */
  unavailable(serverId: string, memMb: number): Promise<WaitReason | null>;
  start(serverId: string, spec: StartSpec): Promise<StartAnswer>;
  status(serverId: string, ref: AttemptRef): Promise<StatusAnswer>;
  logs(serverId: string, ref: AttemptRef): Promise<string>;
  cleanup(serverId: string, ref: AttemptRef): Promise<Leftovers>;
}
export const TEST_EXECUTOR = Symbol("TEST_EXECUTOR");

export const TEST_CAPABILITY = "tests" as const;
const OPS = ["test.start", "test.status", "test.logs", "test.cleanup"] as const;
const START_TIMEOUT_MS = 90_000;
const ASK_TIMEOUT_MS = 30_000;
const CLEANUP_TIMEOUT_MS = 90_000;
const LOG_LINES = 1000;
/** A sample older than this says nothing about the server now. */
const SAMPLE_MAX_AGE_MS = 3 * 60_000;
/** A server this full takes no test: its own apps come first. */
const DISK_FULL = 0.9;

/** The first `TUGRA_TEST key=value ...` line of an answer; null when there is none. */
export function parseMark(output: string): Record<string, string> | null {
  const line = output.split(/\r?\n/).find((l) => l.startsWith("TUGRA_TEST "));
  if (!line) return null;
  return Object.fromEntries(
    line
      .slice("TUGRA_TEST ".length)
      .trim()
      .split(" ")
      .map((w) => w.split("="))
      .filter((p) => p.length === 2) as [string, string][],
  );
}
const count = (v: string | undefined): number | null => (v !== undefined && /^\d{1,15}$/.test(v) ? Number(v) : null);

const REFUSED: Record<string, EndReason> = {
  "no-docker": "no_docker",
  "no-limits": "no_limits",
  "image-missing": "image_missing",
  "image-volumes": "image_volumes",
  "revision-mismatch": "revision_mismatch",
  "start-failed": "start_failed",
};

/** Runs tests through the server's agent, with the closed `test.*` operations only (agent/internal/opcatalog/testrun.go). */
@Injectable()
export class AgentTestExecutor implements TestExecutor {
  constructor(
    private readonly agentWs: AgentWsServer,
    private readonly prisma: PrismaService,
  ) {}

  async unavailable(serverId: string, memMb: number): Promise<WaitReason | null> {
    if (!this.agentWs.isOnline(serverId)) return "offline";
    if (!OPS.every((op) => this.agentWs.supportsOp(serverId, op))) return "agent_outdated";
    if (!(await this.agentWs.isCapabilityGranted(serverId, TEST_CAPABILITY))) return "not_granted";
    const m = await this.prisma.metric.findFirst({
      where: { serverId, ts: { gt: new Date(Date.now() - SAMPLE_MAX_AGE_MS) } },
      orderBy: { ts: "desc" },
      select: { memUsed: true, memTotal: true, diskUsed: true, diskTotal: true },
    });
    if (!m) return "server_busy"; // nothing known about its load: not a server to put more on
    if (Number(m.memTotal - m.memUsed) < memMb * 1_048_576) return "server_busy";
    if (m.diskTotal > 0n && Number(m.diskUsed) / Number(m.diskTotal) >= DISK_FULL) return "server_busy";
    return null;
  }

  async start(serverId: string, s: StartSpec): Promise<StartAnswer> {
    const args = {
      run: s.run, attempt: String(s.attempt), image: s.image, commit: s.commit, command: JSON.stringify(s.command),
      cpuMilli: String(s.cpuMilli), memMb: String(s.memMb), scratchMb: String(s.scratchMb), pids: String(s.pids), timeoutSec: String(s.timeoutSec),
    };
    const r = await this.agentWs.sendOp(serverId, "test.start", args, TEST_CAPABILITY, START_TIMEOUT_MS);
    const mark = parseMark(r.output);
    if (r.exitCode === 0 && mark?.started) return { ok: true, revisionMatch: mark.revision === "match" ? true : null };
    // the agent's catalog refused the arguments: nothing ran, and asking again would end the same way
    if (r.exitCode === 126) return { ok: false, reason: "start_failed", detail: r.output };
    const reason = mark?.refused ? REFUSED[mark.refused] : undefined;
    if (!reason) throw new Error(`the worker's answer to test.start could not be read (exit ${r.exitCode})`);
    return { ok: false, reason, detail: r.output.split(/\r?\n/).slice(1).join("\n") };
  }

  async status(serverId: string, ref: AttemptRef): Promise<StatusAnswer> {
    const m = await this.ask(serverId, "test.status", ref, ASK_TIMEOUT_MS);
    switch (m.state) {
      case "missing":
        return { state: "missing" };
      case "created":
      case "running":
      case "paused":
      case "restarting": {
        const cpu = count(m.cpuUsec);
        return { state: "running", cpuMs: cpu === null ? null : Math.round(cpu / 1000), memPeakBytes: count(m.memPeak) };
      }
      case "exited":
      case "dead": {
        const ran = Date.parse(m.finished ?? "") - Date.parse(m.started ?? "");
        return { state: "ended", exitCode: count(m.exit), oom: m.oom === "true", ranMs: Number.isFinite(ran) && ran >= 0 ? ran : null };
      }
      default:
        throw new Error(`unknown container state ${JSON.stringify(m.state)}`);
    }
  }

  async logs(serverId: string, ref: AttemptRef): Promise<string> {
    return (await this.agentWs.sendOp(serverId, "test.logs", { ...this.ref(ref), tail: String(LOG_LINES) }, TEST_CAPABILITY, ASK_TIMEOUT_MS)).output;
  }

  async cleanup(serverId: string, ref: AttemptRef): Promise<Leftovers> {
    const m = await this.ask(serverId, "test.cleanup", ref, CLEANUP_TIMEOUT_MS);
    const [containers, volumes, networks] = [count(m.containers), count(m.volumes), count(m.networks)];
    if (containers === null || volumes === null || networks === null) throw new Error("the worker did not say what is left");
    return { containers, volumes, networks };
  }

  private ref(r: AttemptRef): Record<string, string> {
    return { run: r.run, attempt: String(r.attempt) };
  }

  private async ask(serverId: string, op: (typeof OPS)[number], ref: AttemptRef, timeoutMs: number): Promise<Record<string, string>> {
    const r = await this.agentWs.sendOp(serverId, op, this.ref(ref), TEST_CAPABILITY, timeoutMs);
    const mark = parseMark(r.output);
    if (r.exitCode !== 0 || !mark) throw new Error(`the worker could not answer ${op} (exit ${r.exitCode}${mark?.refused ? `, ${mark.refused}` : ""})`);
    return mark;
  }
}
