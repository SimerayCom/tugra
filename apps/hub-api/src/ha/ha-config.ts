import { hostname } from "node:os";
import type { HubEndpoint } from "@tugra/shared";
import { normalizeEndpoints } from "../agent-gateway/hub-endpoints";
import { copyKey } from "./copy-tunnel";
import { leaseTiming, type LeaseTiming } from "./hub-lease";

export const HA_PORT_DEFAULT = 3009;
export const HA_LEASE_SEC_DEFAULT = 30;

export interface HaConfig {
  timing: LeaseTiming;
  /** The port on which the leader takes the connections that the other copies pass on. */
  port: number;
  /** host:port under which the other copies reach that port. */
  address: string;
  /** What the copies prove to each other that they belong to the same installation. */
  key: Buffer;
}

/** `host:port`, with an IPv6 address in brackets. Null when it is neither. */
export function parseHostPort(v: string): { host: string; port: number } | null {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9._-]+)):(\d{1,5})$/.exec(v.trim());
  if (!m) return null;
  const port = Number(m[3]);
  return port >= 1 && port <= 65_535 ? { host: (m[1] ?? m[2]) as string, port } : null;
}

/**
 * The public agent addresses of the copies (HUB_HA_AGENT_URLS, comma-separated wss://host/agent). Agents get them in the signed list behind
 * the panel's own address, so an agent whose usual copy is gone dials the next one by itself. Throws on anything an agent would refuse.
 */
export function parseAgentUrls(v: string | undefined): HubEndpoint[] {
  const urls = (v ?? "").split(",").map((u) => u.trim()).filter(Boolean);
  if (urls.length === 0) return [];
  for (const u of urls) if (new URL(u).pathname !== "/agent") throw new Error(`an agent address ends in /agent: ${u}`);
  return normalizeEndpoints(urls.map((url) => ({ url })));
}

/** The settings of several copies, or null: one hub that runs alone, which is the default. The values were validated at boot (config/env.ts). */
export function haConfig(env: NodeJS.ProcessEnv = process.env): HaConfig | null {
  if (env.HUB_HA !== "1") return null;
  const port = Number(env.HUB_HA_PORT || HA_PORT_DEFAULT);
  return {
    timing: leaseTiming(Number(env.HUB_HA_LEASE_SEC || HA_LEASE_SEC_DEFAULT) * 1_000),
    port,
    address: env.HUB_HA_ADDRESS?.trim() || `${hostname()}:${port}`,
    key: copyKey(env.SECRETS_ENCRYPTION_KEY ?? ""),
  };
}
