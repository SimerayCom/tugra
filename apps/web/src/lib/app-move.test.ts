import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import apps from "../i18n/locales/en/apps.json";
import { textAt } from "../i18n/text-at";
import { appMoveProgress, ackLabelKey, ackPayload, bannerWorthy, canContinue, codeText, detailVars, fmtSeconds, isTerminalPhase, moveSteps, pollInterval, splitBlockers, targetChoices, volumeProgress, warningText } from "./app-move";
import type { AppMove, MoveAckKey, MovePreflightResult } from "./types";

const pf = (over: Partial<MovePreflightResult> = {}): MovePreflightResult => ({
  ok: true, blockers: [], warnings: [], requiredAcks: [],
  plan: { cheap: false, volumes: [], totalBytes: 0, partBytes: 1, estimatedParts: 0, sourceStagingFreeBytes: null, targetFreeBytes: null, estimatedDowntimeSec: { low: 1, high: 2 }, domain: { kind: "none", from: null, to: null }, hostPort: { from: null, to: null }, targetIp: null, link: null },
  ...over,
});

describe("moveSteps", () => {
  it("a running move marks the current step active and earlier ones done", () => {
    expect(moveSteps("TRANSFERRING", null).map((s) => s.state)).toEqual(["done", "done", "active", "pending", "pending"]);
    expect(moveSteps("QUEUED", null).map((s) => s.state)).toEqual(["pending", "pending", "pending", "pending", "pending"].map((_, i) => (i === 0 ? "pending" : "pending")));
  });
  it("COMPLETED is all done; a rolled-back / failed move marks the step it failed in", () => {
    expect(moveSteps("COMPLETED", null).every((s) => s.state === "done")).toBe(true);
    expect(moveSteps("ROLLED_BACK", "TRANSFERRING").map((s) => s.state)).toEqual(["done", "done", "failed", "pending", "pending"]);
    expect(moveSteps("FAILED", "DEPLOYING").map((s) => s.state)).toEqual(["done", "done", "done", "failed", "pending"]);
    expect(moveSteps("ROLLING_BACK", "PRECHECK").map((s) => s.state)[0]).toBe("failed");
  });
});

describe("gating", () => {
  it("Continue needs no hard blocker AND every required ack ticked", () => {
    const r = pf({ ok: false, blockers: [{ code: "host_mounts", message: "", ack: true }], requiredAcks: ["hostMounts", "domainChanges"] });
    expect(canContinue(r, {})).toBe(false);
    expect(canContinue(r, { hostMounts: true })).toBe(false);
    expect(canContinue(r, { hostMounts: true, domainChanges: true })).toBe(true);
    const hard = pf({ ok: false, blockers: [{ code: "agent_offline_target", message: "" }] });
    expect(canContinue(hard, {})).toBe(false);
    expect(canContinue(pf({ blockers: [{ code: "x", message: "" }, { code: "host_mounts", message: "", ack: true }], requiredAcks: ["hostMounts"] }), { hostMounts: true })).toBe(false); // a hard one remains
    expect(canContinue(undefined, {})).toBe(false);
    expect(canContinue(pf(), {})).toBe(true);
  });
  it("splitBlockers separates hard from acknowledgeable; ackPayload sends only ticked required acks", () => {
    const r = pf({ blockers: [{ code: "a", message: "" }, { code: "host_mounts", message: "", ack: true }], requiredAcks: ["hostMounts", "dropGpus"] });
    expect(splitBlockers(r)).toMatchObject({ hard: [{ code: "a" }], needsAck: [{ code: "host_mounts" }] });
    expect(ackPayload(r, { hostMounts: true, dropGpus: false, domainChanges: true })).toEqual({ hostMounts: true });
  });
});

describe("targetChoices", () => {
  const servers = [
    { id: "s1", name: "alpha", status: "ONLINE", teamId: "t1" },
    { id: "s2", name: "beta", status: "ONLINE", teamId: "t1" },
    { id: "s3", name: "gamma", status: "OFFLINE", teamId: "t1" },
    { id: "s4", name: "other-team", status: "ONLINE", teamId: "t2" },
    { id: "s5", name: "fresh", status: "PENDING", teamId: "t1" },
  ] as never;
  it("same team only, the current server excluded, offline/pending ones disabled with the reason", () => {
    const c = targetChoices(servers, "s1", "t1", { offline: "offline" });
    expect(c.map((x) => [x.value, x.disabled, x.label])).toEqual([["s2", false, "beta"], ["s3", true, "gamma (offline)"], ["s5", true, "fresh (offline)"]]);
  });
});

describe("targetChoices readiness", () => {
  const labels = { offline: "offline", readOnly: "read-only", capability: "capability off" };
  const ok = { status: "ONLINE", teamId: "t1", canWrite: true, capabilities: ["deploy", "backup"] } as const;
  const servers = [
    { id: "cur", name: "current", ...ok },
    { id: "a", name: "alpha", ...ok },
    { id: "b", name: "beta", ...ok, canWrite: false },
    { id: "c", name: "gamma", ...ok, capabilities: ["deploy"] },
    { id: "d", name: "delta", ...ok, capabilities: [] },
  ] as never;
  it("disables targets that cannot receive, with the reason in the label", () => {
    const c = targetChoices(servers, "cur", "t1", labels);
    expect(c.map((x) => [x.value, x.disabled, x.label])).toEqual([
      ["a", false, "alpha"],
      ["b", true, "beta (read-only)"],
      ["c", true, "gamma (capability off)"],
      ["d", true, "delta (capability off)"],
    ]);
  });
  it("skips the checks it has no labels for", () => {
    expect(targetChoices(servers, "cur", "t1", { offline: "offline" }).every((x) => !x.disabled)).toBe(true);
  });
});

describe("preflight finding texts", () => {
  const t = (k: string, v?: Record<string, string | number>) => String(textAt(apps, k.replace("apps.", "")) ?? k).replace(/\{(\w+)\}/g, (_m, n: string) => String(v?.[n] ?? `{${n}}`));
  const text = (kind: "Blocker" | "Warn", code: string, details: Record<string, unknown>) => codeText(t, kind, code, "", detailVars(details));

  it("a number named fooBytes also reads as foo, in text (disk, image and version findings show real sizes)", () => {
    expect(detailVars({ needBytes: 12 * 1024 ** 3, freeBytes: 512 * 1024 ** 2, server: "alpha" })).toEqual({ needBytes: 12 * 1024 ** 3, need: "12 GiB", freeBytes: 512 * 1024 ** 2, free: "512 MiB", server: "alpha" });
    expect(text("Blocker", "disk_insufficient", { server: "alpha", area: "docker", needBytes: 12 * 1024 ** 3, freeBytes: 512 * 1024 ** 2 })).toBe("alpha does not have enough free disk space for the move: it needs 12 GiB there and 512 MiB is free.");
    expect(text("Blocker", "image_too_large", { sizeBytes: 41 * 1024 ** 3, maxBytes: 40 * 1024 ** 3 })).toContain("41 GiB");
  });

  it("a reason picks its own wording when there is one, else the plain text", () => {
    expect(text("Blocker", "target_unreachable", { server: "s2", target: "hub", curlExit: 28, reason: "timeout" })).toContain("stateless firewall");
    expect(text("Blocker", "target_unreachable", { server: "s2", target: "hub", curlExit: 99, reason: "other" })).toBe("s2 could not reach hub (curl exit 99).");
    expect(text("Blocker", "image_not_pullable", { image: "minio/minio:x", reason: "auth", sourceHasCopy: "true" })).toContain("free MinIO images");
    expect(text("Warn", "image_will_be_built", { reason: "not_running", commit: "abc" })).toContain("No container of the app is running");
    expect(text("Blocker", "agent_version_too_old", { server: "s1", version: "0.1.0-beta.70", minVersion: "0.1.0-beta.78" })).toBe("The agent on s1 is 0.1.0-beta.70; a move needs 0.1.0-beta.78 or newer. Update it (Servers, Update agent).");
    expect(text("Blocker", "no_tool", { server: "s2", tools: ["gunzip", "awk"] })).toBe("s2 is missing tools the move needs: gunzip, awk. Install them on that server.");
  });

  it("a registry curl cannot reach is a warning that says Docker may still pull; a single manifest says its platform is unconfirmed; a cross-CPU rebuild says where it is built", () => {
    expect(text("Warn", "registry_unreachable", { server: "s2", target: "registry.example.com:5000", curlExit: 35 })).toBe("s2 could not reach registry.example.com:5000 directly (curl exit 35). Docker there may still pull from it through its own settings, so the move is not stopped.");
    expect(text("Warn", "image_platform_unknown", { image: "x/y:1" })).toContain("does not say which CPU it is for");
    expect(text("Warn", "image_will_be_built", { reason: "arch", commit: "abc1234", buildHost: "target" })).toContain("never built on the old server");
  });
});

describe("misc helpers", () => {
  it("fmtSeconds / pollInterval / volumeProgress", () => {
    expect(fmtSeconds(45)).toBe("45s");
    expect(fmtSeconds(200)).toBe("3m 20s");
    expect(fmtSeconds(180)).toBe("3m");
    expect(fmtSeconds(7500)).toBe("2h 5m");
    expect([0, 1, 2, 3, 10].map(pollInterval)).toEqual([2000, 4000, 8000, 16000, 30000]);
    expect(volumeProgress({ parts: 4, partsDone: 1, sizeBytes: 10, bytesDone: 0 })).toBe(0.25);
    expect(volumeProgress({ parts: 0, partsDone: 0, sizeBytes: 10, bytesDone: 5 })).toBe(0.5);
    expect(volumeProgress({ parts: 0, partsDone: 0, sizeBytes: null, bytesDone: 0 })).toBe(0);
    expect(isTerminalPhase("COMPLETED") && isTerminalPhase("ROLLED_BACK") && isTerminalPhase("FAILED")).toBe(true);
    expect(isTerminalPhase("DEPLOYING")).toBe(false);
  });

  it("bannerWorthy: live moves, an unresolved FAILED, an unpurged archive, a recent terminal move", () => {
    const mv = (o: Partial<AppMove>): AppMove => ({ phase: "COMPLETED", finishedAt: new Date().toISOString(), archiveUntil: null, sourcePurgedAt: null, needsAttention: false, ...o }) as AppMove;
    expect(bannerWorthy(undefined)).toBe(false);
    expect(bannerWorthy(mv({ phase: "TRANSFERRING" }))).toBe(true);
    expect(bannerWorthy(mv({ phase: "FAILED", needsAttention: true, finishedAt: "2020-01-01T00:00:00Z" }))).toBe(true);
    expect(bannerWorthy(mv({ phase: "FAILED", needsAttention: false }))).toBe(false);
    expect(bannerWorthy(mv({ archiveUntil: new Date(Date.now() + 86400000).toISOString(), finishedAt: "2020-01-01T00:00:00Z" }))).toBe(true);
    expect(bannerWorthy(mv({ phase: "ROLLED_BACK", finishedAt: "2020-01-01T00:00:00Z" }))).toBe(false);
    expect(bannerWorthy(mv({ phase: "ROLLED_BACK" }))).toBe(true);
    expect(bannerWorthy(mv({ phase: "ROLLED_BACK", finishedAt: "2020-01-01T00:00:00Z", snapshotKept: true }))).toBe(true); // a kept recovery copy waits for the operator
    const left = { cause: null, remaining: [], steps: [{ code: "volume", server: "s", name: "v", command: "" }] };
    expect(bannerWorthy(mv({ phase: "ROLLED_BACK", finishedAt: "2020-01-01T00:00:00Z", rollback: left }))).toBe(true); // leftovers on the new server wait for the operator
  });

  it("warningText drops the key list for the env warning when the hub withheld it", () => {
    const t = (k: string, v?: Record<string, string | number>) => (k === "apps.moveWarn_env_may_reference_old_host" ? `with ${v?.keys}` : k === "apps.moveWarn_env_may_reference_old_host_nokeys" ? "no keys" : k);
    expect(warningText(t, { code: "env_may_reference_old_host", details: { keys: ["A", "B"] } })).toBe("with A, B");
    expect(warningText(t, { code: "env_may_reference_old_host" })).toBe("no keys");
  });

  it("codeText falls back to the hub's own message (then the raw code) for an unknown code; detailVars flattens arrays", () => {
    const t = (k: string) => k; // a translator that has no key
    expect(codeText(t, "Blocker", "brand_new", "Hub says so")).toBe("Hub says so");
    expect(codeText(t, "Blocker", "brand_new")).toBe("brand_new");
    const known = (k: string, v?: Record<string, string | number>) => (k === "apps.moveWarn_x" ? `hi ${v?.n}` : k);
    expect(codeText(known, "Warn", "x", "", { n: 3 })).toBe("hi 3");
    expect(detailVars({ keys: ["A", "B"], count: 2, nested: { a: 1 }, ip: "1.2.3.4" })).toEqual({ keys: "A, B", count: 2, ip: "1.2.3.4" });
  });
});

// ── i18n coverage: the shared code lists are the single source of truth; the web has no link to @tugra/shared, so (like
// the file-manager test) read the closed lists straight from its source. ──
describe("every shared move code has an i18n key", () => {
  const shared = readFileSync(path.resolve(__dirname, "../../../../packages/shared/src/app-move.ts"), "utf8");
  const list = (name: string): string[] => {
    const body = new RegExp(`${name} = \\[([\\s\\S]*?)\\] as const`).exec(shared)![1];
    return [...body.matchAll(/"([A-Za-z0-9_]+)"/g)].map((m) => m[1]);
  };
  const ackBlockers = [...new RegExp("APP_MOVE_ACK_BLOCKERS = \\{([\\s\\S]*?)\\}").exec(shared)![1].matchAll(/([a-z_]+):/g)].map((m) => m[1]);

  it("blockers (including the acknowledgement ones)", () => {
    const codes = [...list("APP_MOVE_BLOCKER_CODES"), ...ackBlockers];
    expect(codes.length).toBeGreaterThan(30);
    expect(ackBlockers).toHaveLength(7);
    for (const c of new Set(codes)) expect(typeof textAt(apps, `moveBlocker_${c}`), `moveBlocker_${c}`).toBe("string");
  });
  it("warnings", () => {
    const codes = list("APP_MOVE_WARNING_CODES");
    expect(codes.length).toBeGreaterThan(20);
    for (const c of codes) expect(typeof textAt(apps, `moveWarn_${c}`), `moveWarn_${c}`).toBe("string");
  });
  it("failure reasons", () => {
    const codes = list("APP_MOVE_FAILURE_REASONS");
    expect(codes.length).toBe(27);
    for (const c of codes) expect(typeof textAt(apps, `moveErr_${c}`), `moveErr_${c}`).toBe("string");
  });
  it("phases, acknowledgements and the deployment-trigger / rollback labels", () => {
    for (const p of list("APP_MOVE_PHASES")) expect(typeof textAt(apps, `movePhase_${p}`), `movePhase_${p}`).toBe("string");
    const acks = list("APP_MOVE_ACKS");
    expect(acks).toHaveLength(7);
    for (const a of acks) expect(typeof textAt(apps, ackLabelKey(a as MoveAckKey).replace("apps.", "")), ackLabelKey(a as MoveAckKey)).toBe("string");
    for (const k of ["trigger_move", "rollbackPredatesMove", "moveLockedTooltip", "moveStep_target", "moveStep_review", "moveStep_confirm", "moveStep_progress"]) expect(typeof textAt(apps, k), k).toBe("string");
  });
});

describe("appMoveProgress", () => {
  const at = { createdAt: "2026-12-26T10:00:00Z", finishedAt: null };
  it("reads the five steps in order", () => {
    const p = appMoveProgress({ phase: "TRANSFERRING", failurePhase: null, ...at });
    expect(p.items.map((i) => i.state)).toEqual(["done", "done", "running", "pending", "pending"]);
    expect(p).toMatchObject({ total: 5, done: 2, failed: 0, over: false });
  });
  it("a failed move is over and stops at the step it failed in", () => {
    const p = appMoveProgress({ phase: "FAILED", failurePhase: "DEPLOYING", ...at });
    expect(p).toMatchObject({ done: 3, failed: 1, over: true });
  });
});
