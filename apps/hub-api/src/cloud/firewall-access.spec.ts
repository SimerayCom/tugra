import { firewallRisks } from "./firewall-access";
import type { ProviderFirewallRule } from "./providers/cloud-provider.interface";

const rule = (over: Partial<ProviderFirewallRule>): ProviderFirewallRule => ({ name: "", protocol: "tcp", ports: ["22"], sources: ["AnyIPv4"], action: "accept", active: true, ...over });
const risks = (...rules: ProviderFirewallRule[]) => firewallRisks({ rules });
const replies = [rule({ ports: ["32768-60999"] }), rule({ protocol: "udp", ports: ["32768-50000"] }), rule({ protocol: "udp", ports: ["50001-65535"] })];

describe("firewallRisks", () => {
  it("no rules cut both", () => expect(risks()).toEqual(["ssh", "replies"]));

  it("SSH and web alone still cut the answers to the agent (the firewall is stateless)", () => {
    expect(risks(rule({}), rule({ ports: ["80", "443"] }))).toEqual(["replies"]);
  });

  it("SSH plus the reply ports for TCP and UDP cuts nothing, as does accepting any traffic", () => {
    expect(risks(rule({}), ...replies)).toEqual([]);
    expect(risks(rule({ protocol: "", ports: [], sources: ["0.0.0.0/0"] }))).toEqual([]);
  });

  it.each([
    ["inactive", { active: false }],
    ["limited to one source", { sources: ["192.0.2.1/32"] }],
    ["IPv6 only", { sources: ["AnyIPv6"] }],
    ["not accepting", { action: "drop" }],
    ["without a port", { ports: [] }],
    ["for UDP", { protocol: "udp" }],
  ])("an SSH rule %s does not keep SSH open", (_n, over) => {
    expect(risks(rule(over), ...replies)).toContain("ssh");
  });

  it("a gap in the reply ports counts", () => {
    expect(risks(rule({}), rule({ ports: ["32768-40000", "40002-60999"] }), rule({ protocol: "udp", ports: ["1-65535"] }))).toEqual(["replies"]);
  });
});
