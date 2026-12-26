import { describe, expect, it } from "vitest";
import { outcomeOf, stackBlockers, stackChoices, stackRows, type StackPick } from "./stack-import";
import type { ImportPlan, ImportServicePreview } from "./types";

const plan = {
  sourceKind: "portainer",
  planHash: "a".repeat(32),
  warnings: [],
  totals: { apps: 0, databases: 0, volumes: 0, blockers: 0 },
  items: [
    { itemRef: "service:env-1:stack-2", kind: "service", name: "shop", proposed: {}, risks: [], dependsOn: [] },
    { itemRef: "service:env-1:stack-1", kind: "service", name: "blog", proposed: {}, risks: [], dependsOn: [] },
  ],
  preflight: {
    databases: [],
    appsWithVolumeData: 0,
    hosts: [{ ref: "env-1", name: "main" }],
    services: [
      { name: "shop", itemRef: "service:env-1:stack-2", members: 2, note: "", volumes: [{ key: "db", dataPlane: "stream", bytes: 100 }, { key: "x", dataPlane: "stream" }] },
      { name: "blog", itemRef: "service:env-1:stack-1", members: 1, note: "", volumes: [{ key: "d", dataPlane: "stream", bytes: 50 }] },
    ],
  },
} as unknown as ImportPlan;

const card = (over: Partial<ImportServicePreview> = {}): ImportServicePreview =>
  ({ itemRef: "service:env-1:stack-1", name: "blog", verdict: "ready", compat: "passthrough", members: [{ name: "web", status: "kept" }], env: { resolved: [], missing: [], secretsAvailable: true }, domains: [], domainHints: [], volumes: [], ports: [], files: { needed: [], available: [] }, notCarried: [], blockers: [], floating: [], pinned: [], hold: false, ...over }) as ImportServicePreview;

const pick = (over: Partial<StackPick> = {}): StackPick => ({ selected: new Set(["service:env-1:stack-1"]), target: "srv1", targets: {}, ...over });
const servers = [{ id: "srv1", name: "fra-1", status: "ONLINE" }, { id: "srv2", name: "fra-2", status: "OFFLINE" }];

describe("stackRows", () => {
  it("lists stacks by environment and name; one volume without a size makes the total unknown", () => {
    expect(stackRows(plan).map((r) => [r.name, r.envName, r.containers, r.volumes, r.bytes])).toEqual([["blog", "main", 1, 1, 50], ["shop", "main", 2, 2, null]]);
  });
});

describe("stackChoices", () => {
  it("sends every stack: a picked one with its server, the rest as skipped", () => {
    expect(stackChoices(stackRows(plan), pick({ targets: { "service:env-1:stack-1": "srv2" } }), { "service:env-1:stack-1": " blog-2 " })).toEqual({
      "service:env-1:stack-1": { targetServerId: "srv2", name: "blog-2" },
      "service:env-1:stack-2": { skip: true },
    });
  });
});

describe("outcomeOf", () => {
  it("separates moves, moves with a change and not moved", () => {
    expect(outcomeOf(card())).toBe("moves");
    expect(outcomeOf(card({ notCarried: [{ field: "a", reason: "r" }] as never }))).toBe("changed");
    expect(outcomeOf(card({ verdict: "skipped" as never }))).toBe("not-moved");
  });
});

describe("stackBlockers", () => {
  it("nothing blocks a clean stack on an online server", () => {
    expect(stackBlockers([card()], pick(), servers)).toEqual([]);
  });
  it("names the offline server once and the used port with what uses it", () => {
    const c = card({ ports: [{ service: "web", hostPort: 443, protocol: "tcp", inUse: true, usedBy: "proxy" }, { service: "web", hostPort: 80, protocol: "tcp" }] });
    expect(stackBlockers([c], pick({ target: "srv2" }), servers)).toEqual([
      { code: "offline", server: "fra-2" },
      { code: "port", itemRef: c.itemRef, name: "blog", server: "fra-2", port: "443", usedBy: "proxy" },
    ]);
  });
  it("a server whose state is not known counts as not ready", () => {
    expect(stackBlockers([card()], pick(), [{ id: "srv1", name: "fra-1" }]).map((b) => b.code)).toEqual(["offline"]);
  });
  it("reports a taken name, missing values and unread files, and ignores a stack that is left out", () => {
    const bad = card({ nameClash: "team", env: { resolved: [], missing: ["KEY"], secretsAvailable: true }, files: { needed: ["a.conf"], available: [] } });
    expect(stackBlockers([bad], pick(), servers).map((b) => b.code)).toEqual(["name", "variables", "files"]);
    expect(stackBlockers([bad], pick({ selected: new Set() }), servers)).toEqual([]);
  });
});
