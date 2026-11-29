import { shq } from "../../../deploy/deploy-script";
import type { StepContext } from "../../core/run-contract";
import { serverRefOfItem } from "../data/inventory/host-hosts";
import type { CutoverWorld, OpApp } from "./cutover-world.service";
import type { Entry } from "./run-cutover-logic";

/**
 * R39: a copy (two-box) flips DNS to the new server, but a resolver that ignores the lowered TTL, a zone whose TTL was never lowered
 * (manual DNS, a skipped TTL step) and a client with a pinned address keep reaching the OLD server, where the apps are stopped. So while
 * the move is watched (OBSERVE) the old server's Coolify proxy forwards every flipped host to the new server: one Traefik file in the
 * proxy's own dynamic directory, which Traefik picks up without a restart. Plain HTTP goes to the new server's :80, HTTPS keeps the old
 * server's certificate for the client and talks HTTPS to the new server under the host's own name (its certificate is checked).
 * FINALIZE removes the file, and so does a reverse of the window (the source serves its hosts again then).
 *
 * The file is written only where the hub can reach the old server (the Tugra agent on it, the agent runner) and its proxy is the
 * Traefik Coolify sets up (its file directory, entry points and certificate resolver are checked, never assumed). Anywhere else the
 * page says which hosts stay unserved until the old DNS answers expire. Nothing else on the old server changes.
 */

export const FORWARD_FILE = "tugra-forward.yaml";
const MARK = "TUGRA_FWD=";
const HOST_RE = /^(?=.{1,253}$)(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV6_RE = /^[0-9A-Fa-f:]{2,39}$/;

export type ForwardOutcome = "installed" | "removed" | "no-proxy" | "proxy-stopped" | "not-traefik" | "unsupported" | "write-failed" | "unreachable";

/** The file the old server's Traefik loads: two routers per host (http, https) to the new server. */
export function forwardFileYaml(hosts: readonly string[], targetIp: string): string {
  if (!IPV4_RE.test(targetIp) && !(targetIp.includes(":") && IPV6_RE.test(targetIp))) throw new Error("forward: invalid target address");
  const addr = targetIp.includes(":") ? `[${targetIp}]` : targetIp;
  const routers: string[] = [];
  const services: string[] = [];
  const transports: string[] = [];
  [...new Set(hosts)].sort().forEach((h, i) => {
    if (!HOST_RE.test(h)) throw new Error("forward: invalid hostname");
    const n = `tugra-fwd-${i}`;
    routers.push(
      `    ${n}-http:`,
      `      rule: "Host(\`${h}\`)"`,
      `      entryPoints: ["http"]`,
      `      priority: 100000`,
      `      service: ${n}-http`,
      `    ${n}-https:`,
      `      rule: "Host(\`${h}\`)"`,
      `      entryPoints: ["https"]`,
      `      priority: 100000`,
      `      service: ${n}-https`,
      `      tls:`,
      `        certResolver: letsencrypt`,
    );
    services.push(
      `    ${n}-http:`,
      `      loadBalancer:`,
      `        passHostHeader: true`,
      `        servers:`,
      `          - url: "http://${addr}"`,
      `    ${n}-https:`,
      `      loadBalancer:`,
      `        passHostHeader: true`,
      `        serversTransport: ${n}`,
      `        servers:`,
      `          - url: "https://${addr}"`,
    );
    transports.push(`    ${n}:`, `      serverName: "${h}"`);
  });
  if (routers.length === 0) throw new Error("forward: no hosts");
  return [
    "# Written by Tugra while a move is watched: the hosts below moved to another server, and clients that still resolve this",
    "# server are forwarded there. Tugra removes this file when the move is finalized.",
    "http:",
    "  routers:",
    ...routers,
    "  services:",
    ...services,
    "  serversTransports:",
    ...transports,
    "",
  ].join("\n");
}

/** The proxy's checks, shared by install and remove: the Coolify proxy, its host directory (the `/traefik` mount). */
const PROXY_LINES = [
  "set -u",
  "P=coolify-proxy",
  `src=$(docker container inspect -f '{{range .Mounts}}{{if eq .Destination "/traefik"}}{{.Source}}{{end}}{{end}}' "$P" 2>/dev/null || true)`,
  'case "$src" in /*) ;; *) src="";; esac',
  'case "$src" in *[!A-Za-z0-9._/-]*|*..*) src="";; esac',
];

/** (old server, host namespaces) Write the forward file into the running Coolify Traefik's dynamic directory. */
export function buildForwardInstallScript(hosts: readonly string[], targetIp: string): string {
  const b64 = Buffer.from(forwardFileYaml(hosts, targetIp), "utf8").toString("base64");
  return [
    ...PROXY_LINES,
    `img=$(docker container inspect -f '{{.Config.Image}}' "$P" 2>/dev/null) || { echo "${MARK}no-proxy"; exit 0; }`,
    `[ "$(docker container inspect -f '{{.State.Running}}' "$P" 2>/dev/null)" = true ] || { echo "${MARK}proxy-stopped"; exit 0; }`,
    `case "$img" in traefik|traefik:*|*/traefik|*/traefik:*) ;; *) echo "${MARK}not-traefik"; exit 0;; esac`,
    `args=$(docker container inspect -f '{{json .Config.Cmd}} {{json .Args}}' "$P" 2>/dev/null || true)`,
    `for need in --providers.file.directory=/traefik/dynamic --entrypoints.http.address=:80 --entrypoints.https.address=:443 --certificatesresolvers.letsencrypt.; do case "$args" in *"$need"*) ;; *) echo "${MARK}unsupported"; exit 0;; esac; done`,
    `[ -n "$src" ] && [ -d "$src/dynamic" ] || { echo "${MARK}unsupported"; exit 0; }`,
    `printf '%s' ${shq(b64)} | base64 -d > "$src/dynamic/.tugra-forward.part" && mv -f "$src/dynamic/.tugra-forward.part" "$src/dynamic/${FORWARD_FILE}" || { rm -f "$src/dynamic/.tugra-forward.part"; echo "${MARK}write-failed"; exit 1; }`,
    `echo "${MARK}installed"`,
    "",
  ].join("\n");
}

/** (old server, host namespaces) Remove the forward file, also when the proxy is stopped or gone (Coolify would load it at its next start). */
export function buildForwardRemoveScript(): string {
  return [
    ...PROXY_LINES,
    'for d in "$src" /data/coolify/proxy; do [ -n "$d" ] || continue; rm -f "$d/dynamic/.tugra-forward.part" "$d/dynamic/' + FORWARD_FILE + '" || { echo "' + MARK + 'write-failed"; exit 1; }; done',
    `echo "${MARK}removed"`,
    "",
  ].join("\n");
}

export function parseForwardOutput(exitCode: number, output: string): ForwardOutcome {
  const m = new RegExp(`${MARK}([a-z-]+)`).exec(output);
  const v = m?.[1] as ForwardOutcome | undefined;
  const known: ForwardOutcome[] = ["installed", "removed", "no-proxy", "proxy-stopped", "not-traefik", "unsupported", "write-failed"];
  if (!v || !known.includes(v)) return exitCode === 0 ? "unsupported" : "unreachable";
  return v;
}

/** The flipped hosts of a copy, grouped by the Tugra server that runs the old (source) host; hosts with no reachable old server apart. */
export function forwardPlan(entries: readonly Entry[], apps: readonly OpApp[], sourceHostServers: Record<string, string> | undefined): { byServer: Map<string, string[]>; unreachable: string[] } {
  const refOfApp = new Map(apps.map((a) => [a.appId, a.itemRef]));
  const byServer = new Map<string, string[]>();
  const unreachable: string[] = [];
  for (const e of entries) {
    if (e.state !== "VERIFIED" || !e.flippedAt) continue;
    const ref = refOfApp.get(e.applicationId);
    const host = ref ? serverRefOfItem(ref) : "_";
    const serverId = host !== "_" ? sourceHostServers?.[host] : undefined;
    if (!serverId || !HOST_RE.test(e.hostname)) unreachable.push(e.hostname);
    else byServer.set(serverId, [...(byServer.get(serverId) ?? []), e.hostname]);
  }
  return { byServer, unreachable };
}

/** What OBSERVE records of the forward (its compensation), so FINALIZE and a reverse remove exactly what was written. */
export interface ForwardRecord {
  servers: string[];
}

export const forwardRecordOf = (comp: unknown): ForwardRecord | null => {
  const f = (comp as { forward?: ForwardRecord } | null)?.forward;
  return f && Array.isArray(f.servers) ? f : null;
};

const SCRIPT_MS = 60_000;

/** Install the forward on every old server the hub reaches; says (events) which hosts stay unserved and why. Never throws. */
export async function installForward(ctx: StepContext, world: CutoverWorld, entries: readonly Entry[], apps: readonly OpApp[]): Promise<ForwardRecord> {
  const run = ctx.run;
  const installed: string[] = [];
  const { byServer, unreachable } = forwardPlan(entries, apps, run.options.sourceHostServers);
  const facts = await world.serverFacts(run.targetServerId);
  for (const [serverId, hosts] of byServer) {
    let outcome: ForwardOutcome = "unreachable";
    if (facts?.publicIp) {
      try {
        const r = await world.exec(serverId, buildForwardInstallScript(hosts, facts.publicIp), SCRIPT_MS, { hostNamespaces: true });
        outcome = parseForwardOutput(r.exitCode, r.output);
      } catch {
        outcome = "unreachable";
      }
    }
    if (outcome === "installed") installed.push(serverId);
    else await ctx.emit({ stepKey: "OBSERVE", level: "warn", code: notInstalledCode(outcome), params: { hosts: hosts.slice(0, 20), count: hosts.length } });
  }
  const forwarded = [...byServer.entries()].filter(([s]) => installed.includes(s)).reduce((n, [, h]) => n + h.length, 0);
  if (forwarded > 0) await ctx.emit({ stepKey: "OBSERVE", level: "info", code: "observe.forward-installed", params: { count: forwarded, servers: installed.length } });
  if (unreachable.length) await ctx.emit({ stepKey: "OBSERVE", level: "warn", code: "observe.forward-no-agent", params: { hosts: unreachable.slice(0, 20), count: unreachable.length } });
  return { servers: installed };
}

/** The page's sentence for a forward that was not written (the raw outcome never reaches the owner). */
export function notInstalledCode(o: ForwardOutcome): string {
  if (o === "no-proxy" || o === "proxy-stopped") return "observe.forward-no-proxy";
  if (o === "not-traefik" || o === "unsupported") return "observe.forward-other-proxy";
  return "observe.forward-failed";
}

/** Remove the forward from the servers it was written to. Returns the servers where the removal did not succeed. */
export async function removeForward(world: CutoverWorld, rec: ForwardRecord): Promise<string[]> {
  const failed: string[] = [];
  for (const serverId of rec.servers) {
    try {
      const r = await world.exec(serverId, buildForwardRemoveScript(), SCRIPT_MS, { hostNamespaces: true });
      if (parseForwardOutput(r.exitCode, r.output) !== "removed") failed.push(serverId);
    } catch {
      failed.push(serverId);
    }
  }
  return failed;
}
