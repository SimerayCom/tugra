import type { AgentCapability } from "@tugra/shared";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { onHostNamespaces } from "../common/host-exec";
import { buildClassicProxyRunningScript, buildSwarmProxyStatusScript } from "../deploy/swarm-proxy-script";
import { buildSwarmInfoScript } from "../deploy/swarm-script";
import { buildCleanupPreviewScript, buildJournalUsageScript } from "./cleanup-preview";
import { buildLogsUsageScript } from "./cleanup-script";
import { buildCleanupVolumesScript } from "./cleanup-volumes";
import { buildGpuProbeScript } from "./gpu-probe-script";
import { buildRunningServicesScript } from "./patch-script";
import { buildBootIdScript, buildRebootPreflightCommand, buildRebootStartCommand, buildRebootStateScript } from "./reboot-script";
import { buildDockerScanScript, buildHostScanScript } from "./server-scan";
import { buildSshKexKeepCommand, buildSshKexReadCommand, buildSshKexTrialCommand, buildSshKexUndoCommand } from "./ssh-kex-script";
import { opVersionFeature, shortSha } from "./patch-apply-op";
import { buildVolumeListScript, buildVolumeSizesScript } from "./volume-script";

/** Every container of the host with its state, stopped ones included. */
export function buildContainerListScript(): string {
  return "docker ps -a --format '{{.Names}}\\t{{.State}}'";
}

/**
 * Scripts that take no argument (all read-only but reboot.start, which arms the reboot after a fixed delay, and the ssh.kex-* that start, keep
 * or undo Tugra's own sshd drop-in), carried by the agent's operation catalog (protocol v3) as the hub makes them: the agent embeds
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
  "cleanup.preview": { capability: "cleanup", build: () => buildCleanupPreviewScript({ volumes: false }) },
  // no longer asked for (cleanup.volumes tells which volumes, not only how many); an agent keeps it for a hub that went back a version
  "cleanup.preview-volumes": { capability: "cleanup", build: () => buildCleanupPreviewScript({ volumes: true }) },
  "cleanup.journal-usage": { capability: "cleanup", build: () => onHostNamespaces(buildJournalUsageScript(), { deadlineSec: 55 }) },
  "cleanup.logs-usage": { capability: "cleanup", build: () => onHostNamespaces(buildLogsUsageScript(), { deadlineSec: 30 }) },
  "cleanup.volumes": { capability: "cleanup", build: buildCleanupVolumesScript },
  "volume.list": { capability: "bulk", build: buildVolumeListScript },
  "volume.sizes": { capability: "bulk", build: buildVolumeSizesScript },
  "swarm.info": { capability: "swarm", build: buildSwarmInfoScript },
  "swarm.proxy-status": { capability: "swarm", build: buildSwarmProxyStatusScript },
  "swarm.classic-proxy": { capability: "swarm", build: buildClassicProxyRunningScript },
  "ssh.kex-read": { capability: "patch", build: buildSshKexReadCommand },
  "ssh.kex-trial": { capability: "patch", build: buildSshKexTrialCommand },
  "ssh.kex-keep": { capability: "patch", build: buildSshKexKeepCommand },
  "ssh.kex-undo": { capability: "patch", build: buildSshKexUndoCommand },
} as const satisfies Record<string, { capability: AgentCapability; build: () => string }>;
export type FixedOp = keyof typeof FIXED_OPS;

/** Every fixed script, by operation: what the agent embeds. */
export function fixedOpScripts(): Record<FixedOp, string> {
  return Object.fromEntries(Object.entries(FIXED_OPS).map(([op, d]) => [op, d.build()])) as Record<FixedOp, string>;
}

/** What sending an operation needs of the agent gateway. */
export type OpGateway = Pick<AgentWsServer, "supportsOp" | "agentSupports" | "sendOp" | "sendCommand">;

/** Run one fixed script on a server: by name when the agent carries this exact version, else as the signed script. */
export function sendFixed(agentWs: OpGateway, serverId: string, op: FixedOp, timeoutMs: number): Promise<{ exitCode: number; output: string }> {
  const { capability, build } = FIXED_OPS[op];
  const script = build();
  return agentWs.supportsOp(serverId, op) && agentWs.agentSupports(serverId, opVersionFeature(op, shortSha(script)))
    ? agentWs.sendOp(serverId, op, {}, capability, timeoutMs)
    : agentWs.sendCommand(serverId, script, capability, timeoutMs);
}
