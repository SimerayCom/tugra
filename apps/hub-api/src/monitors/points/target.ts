import { isIP } from "node:net";
import type { Monitor } from "@prisma/client";
import { isPublicIp } from "../../common/public-ip";
import { appAnswered, parseStatusRanges, statusAccepted } from "../checkers";

/** The operation of the agent, and the capability it runs under (agent/internal/probe). */
export const PROBE_OP = "net.probe";
export const PROBE_CAPABILITY = "probe";
export const MAX_POINTS = 8;
/** The agent's own limit for one probe. */
const MAX_TIMEOUT_MS = 60_000;

export type ProbeSubject = Pick<Monitor, "type" | "target" | "method" | "httpOptionsEnc" | "timeoutMs" | "maxRedirects" | "ignoreTls" | "acceptedStatus" | "auto" | "appId">;

/** Why a monitor cannot be checked from servers. */
export type PointsProblem = "type" | "method" | "request_options" | "target";
export const PROBLEM_TEXT: Record<PointsProblem, string> = {
  type: "only HTTP and TCP monitors can be checked from servers",
  method: "a check from servers uses GET or HEAD",
  request_options: "a monitor with request headers, a login or a body is not checked from servers: they would have to be sent to each of them",
  target: "a check from servers needs a public address, without a login in it",
};

/** Names that never stand for a public address. The agent looks at what a name resolves to; the hub's own resolver may see another network. */
const INTERNAL_NAME = /(^|\.)(localhost|local|internal|lan|home|corp|intranet|home\.arpa)$/i;

function publicHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(bare)) return isPublicIp(bare);
  return bare.includes(".") && !INTERNAL_NAME.test(bare);
}

/** May servers be asked to look at this? The agent holds to its own rules as well, whatever it is asked. */
export function pointsProblem(m: Pick<ProbeSubject, "type" | "target" | "method" | "httpOptionsEnc">): PointsProblem | null {
  if (m.type === "TCP") {
    const [host, port, ...rest] = m.target.split(":");
    return !rest.length && /^\d{1,5}$/.test(port ?? "") && Number(port) >= 1 && Number(port) <= 65535 && publicHost(host!) ? null : "target";
  }
  if (m.type !== "HTTP") return "type";
  if (m.httpOptionsEnc) return "request_options";
  if (!["GET", "HEAD"].includes((m.method ?? "GET").toUpperCase())) return "method";
  let url: URL;
  try {
    url = new URL(m.target);
  } catch {
    return "target";
  }
  return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && publicHost(url.hostname) ? null : "target";
}

/** The arguments of the operation. `own` are the addresses the asked server is known by: from itself they lead past its firewall. */
export function probeArgs(m: ProbeSubject, own: readonly (string | null)[]): Record<string, string> {
  const http = m.type === "HTTP";
  return {
    kind: http ? "http" : "tcp",
    target: http ? new URL(m.target).href : m.target,
    method: http ? (m.method ?? "GET").toUpperCase() : "",
    timeoutMs: String(Math.min(Math.max(m.timeoutMs, 1000), MAX_TIMEOUT_MS)),
    redirects: String(Math.min(Math.max(m.maxRedirects ?? 10, 0), 20)),
    insecure: String(m.ignoreTls === true),
    own: own.filter((a): a is string => !!a && isIP(a) !== 0).join(","),
  };
}

/** Why a place could not say anything. It does not count then. */
export const UNKNOWN_REASONS = ["waiting", "offline", "outdated", "not_granted", "blocked", "own_address", "busy", "no_answer"] as const;
export type UnknownReason = (typeof UNKNOWN_REASONS)[number];

export interface PointResult {
  serverId: string;
  state: "up" | "down" | "unknown";
  reason: UnknownReason | null;
  ms: number;
  msg: string;
}
export const unknown = (serverId: string, reason: UnknownReason): PointResult => ({ serverId, state: "unknown", reason, ms: 0, msg: "" });

const FAILED: Record<string, string> = {
  timeout: "timeout",
  refused: "connection refused",
  dns: "the name was not found",
  tls: "the certificate was not accepted",
  redirects: "too many redirects",
  failed: "no connection",
};

/** What an agent's answer says about the target, by the rules the hub's own check has. */
export function readAnswer(serverId: string, m: ProbeSubject, exitCode: number, output: string): PointResult {
  if (exitCode !== 0) return unknown(serverId, "no_answer"); // its catalog refused the arguments
  let a: { code?: unknown; ms?: unknown; status?: unknown; noRoute?: unknown };
  try {
    a = JSON.parse(output) as typeof a;
  } catch {
    return unknown(serverId, "no_answer");
  }
  const ms = typeof a?.ms === "number" && Number.isFinite(a.ms) ? Math.min(Math.max(0, Math.round(a.ms)), 600_000) : 0;
  const said = (up: boolean, msg: string): PointResult => ({ serverId, state: up ? "up" : "down", reason: null, ms, msg });
  if (a?.code === "blocked" || a?.code === "own_address" || a?.code === "busy") return unknown(serverId, a.code);
  if (typeof a?.code === "string" && Object.hasOwn(FAILED, a.code)) return said(false, FAILED[a.code]!);
  if (a?.code !== "ok") return unknown(serverId, "no_answer");
  if (m.type === "TCP") return said(true, "connected");
  if (typeof a.status !== "number" || !Number.isInteger(a.status) || a.status < 100 || a.status > 599) return unknown(serverId, "no_answer");
  // the monitor of an app without a status rule asks whether the app answers, see httpCheck
  const answers = m.auto === true && !!m.appId && parseStatusRanges(m.acceptedStatus).length === 0;
  const ok = answers ? appAnswered(a.status, "") && a.noRoute !== true : statusAccepted(a.status, m.acceptedStatus);
  return said(ok, `HTTP ${a.status}`);
}
