import type { ProviderFirewall, ProviderFirewallRule } from "./providers/cloud-provider.interface";

/** What assigning a firewall could cut: the operator's SSH, or the answers to what the server itself connects to. */
export const FIREWALL_RISKS = ["ssh", "replies"] as const;
export type FirewallRisk = (typeof FIREWALL_RISKS)[number];

const SSH_PORT = 22;
/** Linux's default source ports. Contabo does not document whether its firewall is stateful; if it is not, the hub's answers to the agent must be let in here. */
const REPLY_PORTS: [number, number] = [32768, 60999];

/**
 * Judged on the inbound rules alone, and strictly: only an active accept rule open to every IPv4 address counts (the hub's
 * address and the operator's are not known here), and a port list that says nothing opens nothing unless the rule is for
 * any traffic. Whether the firewall is active now does not matter: it can be switched on later without asking the hub.
 */
export function firewallRisks(firewall: Pick<ProviderFirewall, "rules">): FirewallRisk[] {
  const risks: FirewallRisk[] = [];
  if (!opens(firewall.rules, "tcp", SSH_PORT, SSH_PORT)) risks.push("ssh");
  if (!opens(firewall.rules, "tcp", ...REPLY_PORTS) || !opens(firewall.rules, "udp", ...REPLY_PORTS)) risks.push("replies");
  return risks;
}

/** True when the rules together accept every port from `from` to `to`. */
function opens(rules: ProviderFirewallRule[], protocol: "tcp" | "udp", from: number, to: number): boolean {
  const ranges: [number, number][] = [];
  for (const r of rules) {
    if (!r.active || r.action !== "accept" || !r.sources.some((s) => s.toLowerCase() === "anyipv4" || s === "0.0.0.0/0")) continue;
    if (r.protocol !== "" && r.protocol !== protocol) continue;
    if (r.protocol === "" && !r.ports.length) return true;
    for (const p of r.ports) {
      const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(p.trim());
      if (m) ranges.push([Number(m[1]), Number(m[2] ?? m[1])]);
    }
  }
  let next = from;
  for (const [a, b] of ranges.sort((x, y) => x[0] - y[0])) {
    if (a > next) break;
    next = Math.max(next, b + 1);
  }
  return next > to;
}
