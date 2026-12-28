import { readFileSync } from "node:fs";
import path from "node:path";
import importMessages from "../i18n/locales/en/import.json";
import { describe, it, expect } from "vitest";
import { volumeTransfersProgress, hasBlocker, blockingRisks, planSummary, itemsByKind, canApply, riskTone, opProgress, coverageApps, coverageCounts, hasDeferredCoverage, reasonText, serviceVerdictOf, serviceChoicesPayload, needsExplicitTarget } from "./import";
import type { ImportPlan, ImportPlanItem, ImportOperation } from "./types";

const item = (over: Partial<ImportPlanItem>): ImportPlanItem => ({
  itemRef: "app:srv:a",
  kind: "app",
  name: "app",
  proposed: {},
  risks: [],
  dependsOn: [],
  ...over,
});

const plan: ImportPlan = {
  sourceKind: "coolify",
  mode: "copy",
  planHash: "a".repeat(32),
  warnings: ["1 service needs a read:sensitive token"],
  totals: { apps: 2, databases: 1, volumes: 0, blockers: 1 },
  items: [
    item({ itemRef: "app:srv:web", name: "web" }),
    item({ itemRef: "app:srv:api", name: "api", risks: [{ level: "blocker", code: "x", message: "no image and no git" }] }),
    item({ itemRef: "database:srv:db", kind: "database", name: "orders", risks: [{ level: "warn", code: "db.version", message: "pin the version" }] }),
  ],
};

describe("plan helpers", () => {
  it("hasBlocker / blockingRisks", () => {
    expect(hasBlocker(plan.items[0])).toBe(false);
    expect(hasBlocker(plan.items[1])).toBe(true);
    expect(blockingRisks(plan.items[1]).map((r) => r.code)).toEqual(["x"]);
  });

  it("planSummary counts runnable vs blocked", () => {
    expect(planSummary(plan)).toEqual({ apps: 2, databases: 1, volumes: 0, blockers: 1, warnings: 1, runnable: 2, blocked: 1 });
  });

  it("itemsByKind groups all three kinds (empty arrays kept)", () => {
    const g = itemsByKind(plan);
    expect(g.app.map((i) => i.name)).toEqual(["web", "api"]);
    expect(g.database.map((i) => i.name)).toEqual(["orders"]);
    expect(g.volume).toEqual([]);
  });

  it("canApply true when ≥1 non-blocked app, false otherwise", () => {
    expect(canApply(plan)).toBe(true);
    expect(canApply({ ...plan, items: [item({ risks: [{ level: "blocker", code: "x", message: "m" }] })] })).toBe(false);
    expect(canApply({ ...plan, items: [item({ kind: "database" })] })).toBe(false);
  });

  it("riskTone maps level → tone token", () => {
    expect(riskTone("blocker")).toBe("danger");
    expect(riskTone("warn")).toBe("warning");
    expect(riskTone("info")).toBe("info");
  });
});

const op = (over: Partial<ImportOperation["totals"]>, status: ImportOperation["status"] = "RUNNING"): ImportOperation => ({
  id: "op1",
  sourceKind: "coolify",
  serverId: "srv",
  planHash: null,
  status,
  cancelRequested: false,
  createdAt: "2026-10-18T00:00:00.000Z",
  totals: { total: 4, done: 0, failed: 0, skipped: 0, running: 0, pending: 0, cancelled: 0, rolledBack: 0, ...over },
  tasks: [],
});

describe("opProgress", () => {
  it("computes pct from terminal/total and active = pending+running", () => {
    expect(opProgress(op({ total: 4, done: 2, running: 1, pending: 1 }))).toMatchObject({ pct: 50, active: 2, settled: false });
  });
  it("is 100% + settled once the op stops", () => {
    expect(opProgress(op({ total: 3, done: 3 }, "SUCCEEDED"))).toMatchObject({ pct: 100, active: 0, settled: true });
  });
  it("empty op → 100% (nothing to do)", () => {
    expect(opProgress(op({ total: 0 }, "SUCCEEDED")).pct).toBe(100);
  });
});

describe("coverage helpers", () => {
  const withCoverage = (apps: NonNullable<ImportPlan["preflight"]>["coverage"]): ImportPlan => ({
    ...plan,
    preflight: { databases: [], services: [], appsWithVolumeData: 0, coverage: apps },
  });
  it("are empty / zero when the plan has no coverage report", () => {
    expect(coverageApps(plan)).toEqual([]);
    expect(coverageCounts(plan)).toEqual({ apps: 0, warn: 0, info: 0 });
    expect(coverageApps({ ...plan, preflight: { databases: [], services: [], appsWithVolumeData: 0 } })).toEqual([]);
  });
  it("count apps and warn vs info entries, skipping apps with no entries", () => {
    const p = withCoverage({
      apps: [
        { itemRef: "app:s:a", name: "a", notCarried: [{ field: "basicAuth", level: "warn", reason: "r" }, { field: "limits", level: "info", reason: "r" }] },
        { itemRef: "app:s:b", name: "b", notCarried: [{ field: "healthcheck", level: "info", reason: "r" }] },
        { itemRef: "app:s:c", name: "c", notCarried: [] },
      ],
    });
    expect(coverageApps(p).map((a) => a.name)).toEqual(["a", "b"]);
    expect(coverageCounts(p)).toEqual({ apps: 2, warn: 1, info: 2 });
  });
});

describe("reasonText", () => {
  const t = (k: string, v?: Record<string, string | number>) => (k === "import.reason_ports_limit" ? `at most ${v?.max}` : k);
  it("translates a known code with its params and falls back to the hub's English text otherwise", () => {
    expect(reasonText(t, { reason: "EN", reasonCode: "ports_limit", reasonParams: { max: 20 } })).toBe("at most 20");
    expect(reasonText(t, { reason: "EN", reasonCode: "brand_new_code" })).toBe("EN"); // the web does not know it yet
    expect(reasonText(t, { reason: "EN" })).toBe("EN"); // a row persisted before the codes existed
  });
  it("the deferred note is only for a plan that has a deferred-read row", () => {
    const row = (reasonCode?: string) => ({ ...plan, preflight: { databases: [], services: [], appsWithVolumeData: 0, coverage: { apps: [{ itemRef: "a", name: "a", notCarried: [{ field: "f", level: "info" as const, reason: "r", reasonCode }] }] } } });
    expect(hasDeferredCoverage(row("custom_labels_deferred"))).toBe(true);
    expect(hasDeferredCoverage(row("dockerfile_deferred"))).toBe(true);
    expect(hasDeferredCoverage(row("dokploy_swarm_labels"))).toBe(false);
    expect(hasDeferredCoverage(plan)).toBe(false);
  });
});

describe("every shared importer reason code has an i18n key", () => {
  it("import.reason_<code> exists for each code (the shared list is the single source of truth)", () => {
    const shared = readFileSync(path.resolve(__dirname, "../../../../packages/shared/src/import-reasons.ts"), "utf8");
    const codes = [.../IMPORT_REASON_CODES = \[([\s\S]*?)\] as const/.exec(shared)![1].matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
    expect(codes.length).toBeGreaterThan(60);
    const I = importMessages as unknown as Record<string, string>;
    for (const c of codes) expect(typeof I[`reason_${c}`], `reason_${c}`).toBe("string");
  });
});

describe("service import helpers", () => {
  const svcItem = (ref: string, verdict: unknown, risks: ImportPlanItem["risks"] = []): ImportPlanItem => ({ itemRef: ref, kind: "service", name: ref, proposed: { verdict }, risks, dependsOn: [] });
  const planOf = (items: ImportPlanItem[]): ImportPlan => ({ sourceKind: "coolify", mode: "copy", items, totals: { apps: 0, databases: 0, volumes: 0, blockers: 0 }, warnings: [], planHash: "a".repeat(32) });

  it("itemsByKind groups services (the old three-key map would have crashed on one)", () => {
    expect(itemsByKind(planOf([svcItem("service:a:1", "importable")])).service).toHaveLength(1);
  });

  it("serviceVerdictOf reads the hub's verdict; anything unknown is skipped", () => {
    expect(serviceVerdictOf(svcItem("s", "importable"))).toBe("importable");
    expect(serviceVerdictOf(svcItem("s", "partial"))).toBe("partial");
    expect(serviceVerdictOf(svcItem("s", "skipped"))).toBe("skipped");
    expect(serviceVerdictOf(svcItem("s", undefined))).toBe("skipped");
  });

  it("canApply: a plan with only importable services can apply; only skipped or blocked services cannot", () => {
    expect(canApply(planOf([svcItem("s", "importable")]))).toBe(true);
    expect(canApply(planOf([svcItem("s", "partial")]))).toBe(true);
    expect(canApply(planOf([svcItem("s", "skipped")]))).toBe(false);
    expect(canApply(planOf([svcItem("s", "importable", [{ level: "blocker", code: "x", message: "m" }])]))).toBe(false);
  });

  it("serviceChoicesPayload sends nothing for an untouched card and drops empty fields, other kinds and unknown refs", () => {
    const plan = planOf([svcItem("service:a:1", "importable"), { ...svcItem("app:a:2", "x"), kind: "app" }]);
    expect(serviceChoicesPayload(plan, {})).toBeUndefined();
    expect(serviceChoicesPayload(plan, { "service:a:1": { name: "  ", pins: {}, dropMembers: [], skip: false, pinImages: true } })).toBeUndefined();
    // an emptied domain list is meaningful (the operator removed every row): it is sent as an explicit empty replace
    expect(serviceChoicesPayload(plan, { "service:a:1": { serviceDomains: [{ service: "web", hostname: " ", port: 80 }] } })).toEqual({ "service:a:1": { serviceDomains: [] } });
    expect(serviceChoicesPayload(plan, { "app:a:2": { skip: true }, "service:zzz": { skip: true } })).toBeUndefined();
    expect(
      serviceChoicesPayload(plan, {
        "service:a:1": { skip: true, name: " My Svc ", targetServerId: "srv2", serviceDomains: [{ service: "web", hostname: " A.Example.Test ", port: 80 }, { service: "web", hostname: "", port: 81 }], volumes: { v: { policy: "skip" } }, dropMembers: ["agent"], pins: { web: "x/y:1" }, pinImages: false, privateNetwork: false, hold: false },
      }),
    ).toEqual({
      "service:a:1": { skip: true, name: "My Svc", targetServerId: "srv2", serviceDomains: [{ service: "web", hostname: "a.example.test", port: 80 }], volumes: { v: { policy: "skip" } }, dropMembers: ["agent"], pins: { web: "x/y:1" }, pinImages: false, privateNetwork: false, hold: false },
    });
  });

  it("serviceChoicesPayload carries the variables read from a secret store, not those of a stack left out", () => {
    const plan = planOf([svcItem("service:a:1", "importable")]);
    const secrets = { KEY: { providerId: "p1", remoteKey: "secret/a#KEY" } };
    expect(serviceChoicesPayload(plan, { "service:a:1": { secrets } })).toEqual({ "service:a:1": { secrets } });
    expect(serviceChoicesPayload(plan, { "service:a:1": { secrets: {} } })).toBeUndefined();
    expect(serviceChoicesPayload(plan, { "service:a:1": { skip: true, secrets } })).toEqual({ "service:a:1": { skip: true } });
  });

  it("needsExplicitTarget: only a service on the source's own host that will import and has no target yet", () => {
    expect(needsExplicitTarget({ sourceServer: "localhost", verdict: "partial" }, undefined)).toBe(true);
    expect(needsExplicitTarget({ sourceServer: "localhost", verdict: "partial" }, { targetServerId: "s" })).toBe(false);
    expect(needsExplicitTarget({ sourceServer: "localhost", verdict: "partial" }, { skip: true })).toBe(false);
    expect(needsExplicitTarget({ sourceServer: "localhost", verdict: "skipped" }, undefined)).toBe(false);
    expect(needsExplicitTarget({ sourceServer: "server-a", verdict: "importable" }, undefined)).toBe(false);
    expect(needsExplicitTarget({ verdict: "importable" }, undefined)).toBe(false);
  });
});

describe("volumeTransfersProgress", () => {
  const vol = (itemRef: string, state: "NONE" | "EXCLUDED" | "PENDING" | "COPYING" | "APPLYING" | "DONE" | "FAILED" | "ABORTED") => ({ itemRef, resourceName: null, state });
  it("says nothing before a copy was asked for, and leaves out what is not copied", () => {
    expect(volumeTransfersProgress([vol("a", "NONE"), vol("b", "EXCLUDED")])).toBeNull();
    expect(volumeTransfersProgress([vol("a", "COPYING"), vol("b", "EXCLUDED"), vol("c", "PENDING")])).toMatchObject({ total: 2, done: 0, over: false });
  });
  it("is over when nothing waits or moves; an aborted copy is neither done nor failed", () => {
    const p = volumeTransfersProgress([vol("a", "DONE"), vol("b", "FAILED"), vol("c", "ABORTED")]);
    expect(p).toMatchObject({ total: 3, done: 1, failed: 1, over: true });
    expect(p?.items[2].state).toBe("halted");
  });
});
