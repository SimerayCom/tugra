import type { AgentCapability } from "@tugra/shared";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { buildGpuProbeScript } from "./gpu-probe-script";
import { buildRunningServicesScript } from "./patch-script";
import { buildBootIdScript, buildRebootPreflightCommand, buildRebootStartCommand, buildRebootStateScript } from "./reboot-script";
import { buildDockerScanScript, buildHostScanScript } from "./server-scan";
import { opVersionFeature, shortSha } from "./patch-apply-op";

/** Every container of the host with its state, stopped ones included. */
export function buildContainerListScript(): string {
  return "docker ps -a --format '{{.Names}}\\t{{.State}}'";
}

/**
 * Scripts that take no argument (all read-only but reboot.start, which arms the reboot after a fixed delay), carried by the agent's operation catalog (protocol v3) as the hub makes them: the agent embeds
 * them (agent/internal/opcatalog/scripts/fixed.json, generated from these builders) and advertises each one's version (`opv:<op>:<hash>`).
 * The hub asks for one by name only while the agent's copy is exactly what these builders make now; otherwise the signed script goes.
 */
export const FIXED_OPS = {
  "scan.docker": { capability: "bulk", build: buildDockerScanScript },
  "scan.host": { capability: "bulk", build: buildHostScanScript },
  "gpu.probe": { capability: "bulk", build: buildGpuProbeScript },
  "reboot.boot-id": { capability: "patch", build: buildBootIdScript },
  "reboot.state": { capability: "patch", build: buildRebootStateScript },
  "reboot.preflight": { capability: "patch", build: buildRebootPreflightCommand },
  "reboot.start": { capability: "patch", build: buildRebootStartCommand },
  "patch.running-services": { capability: "patch", build: buildRunningServicesScript },
  "container.list": { capability: "bulk", build: buildContainerListScript },
} as const satisfies Record<string, { capability: AgentCapability; build: () => string }>;
export type FixedOp = keyof typeof FIXED_OPS;

/** Every fixed script, by operation: what the agent embeds. */
export function fixedOpScripts(): Record<FixedOp, string> {
  return Object.fromEntries(Object.entries(FIXED_OPS).map(([op, d]) => [op, d.build()])) as Record<FixedOp, string>;
}

/** Run one fixed script on a server: by name when the agent carries this exact version, else as the signed script. */
export function sendFixed(agentWs: Pick<AgentWsServer, "supportsOp" | "agentSupports" | "sendOp" | "sendCommand">, serverId: string, op: FixedOp, timeoutMs: number): Promise<{ exitCode: number; output: string }> {
  const { capability, build } = FIXED_OPS[op];
  const script = build();
  return agentWs.supportsOp(serverId, op) && agentWs.agentSupports(serverId, opVersionFeature(op, shortSha(script)))
    ? agentWs.sendOp(serverId, op, {}, capability, timeoutMs)
    : agentWs.sendCommand(serverId, script, capability, timeoutMs);
}
