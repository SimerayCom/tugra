import { Command } from "commander";
import { formatExceptions, formatImpact, register } from "./policy";
import type { PolicyImpactShape } from "../client";

const report: PolicyImpactShape = {
  generatedAt: "2026-12-15T00:00:00.000Z",
  graceEndsAt: "2027-01-14T00:00:00.000Z",
  summary: { apps: 3, compliant: 1, needsChange: 1, critical: 1, unverifiable: 0, legacy: 3 },
  apps: [
    { appId: "a1", name: "blog", teamId: "t", serverId: "s", source: "COMPOSE", legacy: true, status: "compliant", violations: [], notes: [], exceptions: [] },
    { appId: "a2", name: "shop", teamId: "t", serverId: "s", source: "COMPOSE", legacy: true, status: "needs_change", violations: [{ rule: "unknown-key", severity: "warning", field: "services", message: "unknown service key", fix: "Remove the key" }], notes: [], exceptions: [] },
    { appId: "a3", name: "ops", teamId: "t", serverId: "s", source: "COMPOSE", legacy: true, status: "critical", violations: [{ rule: "docker-socket", severity: "critical", field: "volumes", message: "docker socket bind", fix: "Remove the bind" }], notes: ["note x"], exceptions: [{ id: "e1", rules: ["docker-socket"], expiresAt: "2027-01-01T00:00:00.000Z", reason: "vendor image" }] },
  ],
};

describe("policy impact output", () => {
  it("says it is read-only, shows the summary and the grace date, and lists only apps that need attention", () => {
    const text = formatImpact(report).join("\n");
    expect(text).toContain("read-only");
    expect(text).toContain("Nothing is changed by this report");
    expect(text).toContain("critical: 1");
    expect(text).toContain("grace window for existing apps ends: 2027-01-14");
    expect(text).toContain("CRITICAL  ops (a3)");
    expect(text).toContain("[critical] docker-socket (volumes): docker socket bind");
    expect(text).toContain("fix: Remove the bind");
    expect(text).toContain("exception e1: docker-socket until 2027-01-01");
    expect(text).not.toContain("blog (a1)");
    expect(formatImpact(report, { all: true }).join("\n")).toContain("blog (a1)");
  });
  it("lists exceptions with their visible expiry", () => {
    const t = formatExceptions([{ id: "e1", appId: "a3", appName: "ops", rules: ["docker-socket"], reason: "r", grantedBy: "u", grantedAt: "x", expiresAt: "2027-01-01T00:00:00.000Z", status: "active" }]);
    expect(t).toContain("EXPIRES");
    expect(t).toContain("2027-01-01T00:00:00.000Z");
    expect(t).toContain("active");
  });
  it("registers `policy impact|check|exceptions` and refuses an open-ended exception", async () => {
    const program = new Command();
    register(program);
    const policy = program.commands.find((c) => c.name() === "policy")!;
    expect(policy.commands.map((c) => c.name()).sort()).toEqual(["check", "exceptions", "impact"]);
    expect(policy.commands.find((c) => c.name() === "exceptions")!.commands.map((c) => c.name()).sort()).toEqual(["grant", "list", "revoke"]);
    program.exitOverride();
    await expect(program.parseAsync(["node", "tugra", "policy", "exceptions", "grant", "a1", "--rules", "docker-socket", "--reason", "a long enough reason", "--days", "90"])).rejects.toThrow(/from 1 to 30/);
  });
});
