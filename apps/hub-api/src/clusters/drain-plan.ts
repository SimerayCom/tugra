import { createHash } from "node:crypto";
import { serviceName } from "../deploy/service-script";
import type { NodeService } from "../deploy/node-services-script";
import { SWARM_PROXY_NAME } from "../deploy/swarm-proxy-script";
import type { SwarmLiveNode } from "./swarm.service";

/**
 * What emptying a node does to one service on it:
 *  - `moves`: starts on another node, and keeps nothing on this one.
 *  - `waits`: its data is on this node and it is kept here, so it stops until the node is back. The data stays.
 *  - `starts_empty`: its data is on this node but nothing keeps it here, so it starts on another node without its data.
 *    A rule Tugra cannot judge counts as "may start there": it is not promised that the data stays in reach.
 *  - `stops`: no other node is known to fit its placement rules.
 *  - `global`: runs once on every node; the others go on.
 */
export type DrainEffect = "moves" | "waits" | "starts_empty" | "stops" | "global";

export interface DrainService {
  id: string;
  name: string;
  app: { id: string; name: string } | null;
  /** The cluster's own ingress (its ports 80 and 443). */
  ingress: boolean;
  tasks: number;
  effect: DrainEffect;
}

export interface DrainPreview {
  serverId: string;
  name: string;
  role: string;
  availability: string;
  services: DrainService[];
  /** Apps whose volumes are on this server, running or not. When the server leaves the cluster they cannot start in it. */
  dataApps: { id: string; name: string }[];
  /** An app of Tugra would start without its data. It is not possible to go on: a deploy of the app keeps it on its server. */
  blocked: boolean;
  /** Something stops or loses sight of its data: going on takes `acknowledgeImpact`. */
  needsAcknowledgement: { drain: boolean; remove: boolean };
  /** Send it back to go on. It changes with what is above, so nobody confirms a list that is no longer true. */
  confirm: string;
}

/** One Docker placement expression against a node; null when this node's value for it is not known. */
export function nodeFits(node: SwarmLiveNode, expr: string): boolean | null {
  const m = expr.match(/^\s*([^\s!=]+)\s*(==|!=)\s*(.*?)\s*$/);
  if (!m) return null;
  const key = m[1];
  const lower = key.toLowerCase();
  let value: string;
  if (lower === "node.id") value = node.id;
  else if (lower === "node.hostname") value = node.hostname;
  else if (lower === "node.role") value = node.role;
  else if (lower.startsWith("node.labels.")) value = node.labels[key.slice("node.labels.".length)] ?? "";
  else return null;
  return (value.toLowerCase() === m[3].toLowerCase()) === (m[2] === "==");
}

export interface DrainApp {
  id: string;
  name: string;
  volumes: unknown;
  constraintServerId: string | null;
}

export function planDrain(input: { serverId: string; name: string; node: SwarmLiveNode; live: SwarmLiveNode[]; services: NodeService[]; apps: DrainApp[] }): DrainPreview {
  const { serverId, node } = input;
  const peers = input.live.filter((n) => n.id !== node.id && n.availability.toLowerCase() === "active" && n.state.toLowerCase() === "ready");
  const byService = new Map(input.apps.map((a) => [serviceName(a), a]));
  const services = input.services
    .map((s): DrainService => {
      const app = byService.get(s.name) ?? null;
      const ingress = s.name === SWARM_PROXY_NAME;
      const elsewhere = peers.some((p) => s.constraints.every((c) => nodeFits(p, c) === true));
      const maybeElsewhere = peers.some((p) => s.constraints.every((c) => nodeFits(p, c) !== false));
      const keepsData = s.localData && !ingress; // the ingress keeps its certificates per node and gets them again
      const effect: DrainEffect = s.global ? "global" : keepsData ? (maybeElsewhere ? "starts_empty" : "waits") : elsewhere ? "moves" : "stops";
      return { id: s.id, name: s.name, app: app ? { id: app.id, name: app.name } : null, ingress, tasks: s.tasks, effect };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const dataApps = input.apps
    .filter((a) => a.constraintServerId === serverId && Array.isArray(a.volumes) && a.volumes.length > 0)
    .map((a) => ({ id: a.id, name: a.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const interrupts = services.some((s) => s.effect === "waits" || s.effect === "stops" || s.effect === "starts_empty");
  const body = JSON.stringify([serverId, node.id, node.availability, services.map((s) => [s.id, s.effect]), dataApps.map((a) => a.id).sort()]);
  return {
    serverId,
    name: input.name,
    role: node.role,
    availability: node.availability,
    services,
    dataApps,
    blocked: services.some((s) => s.app !== null && s.effect === "starts_empty"),
    needsAcknowledgement: { drain: interrupts, remove: interrupts || dataApps.length > 0 },
    confirm: createHash("sha256").update(body).digest("hex").slice(0, 16),
  };
}
