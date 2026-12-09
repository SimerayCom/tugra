import { describe, it, expect } from "vitest";
import { ApiError } from "./api";
import { ackBody, blockersOf, splitAckBlockers, moveCanCancel, moveErrorKey, moveHasSafetyCopy, moveIsActive, parseWarning, warningVars, soleServerName, targetServers } from "./project-server-move";

describe("phases", () => {
  it("a move is active until it ends; cancel only before an app is cut over", () => {
    for (const phase of ["QUEUED", "PRECHECK", "MOVING", "VERIFYING", "CUTOVER", "ROLLING_BACK"] as const) expect(moveIsActive({ phase })).toBe(true);
    for (const phase of ["COMPLETED", "ROLLED_BACK", "FAILED"] as const) expect(moveIsActive({ phase })).toBe(false);
    expect(moveIsActive(null)).toBe(false);
    expect(["QUEUED", "PRECHECK", "MOVING"].every((phase) => moveCanCancel({ phase: phase as "QUEUED" }))).toBe(true);
    expect(["VERIFYING", "CUTOVER", "COMPLETED", "FAILED"].some((phase) => moveCanCancel({ phase: phase as "FAILED" }))).toBe(false);
  });
  it("only a completed move with a retention date has a safety copy", () => {
    expect(moveHasSafetyCopy({ phase: "COMPLETED", archiveUntil: "2026-12-03T00:00:00Z" })).toBe(true);
    expect(moveHasSafetyCopy({ phase: "COMPLETED", archiveUntil: null })).toBe(false);
    expect(moveHasSafetyCopy({ phase: "MOVING", archiveUntil: "2026-12-03T00:00:00Z" })).toBe(false);
  });
});

describe("errors", () => {
  it("maps the hub's codes to lines", () => {
    expect(moveErrorKey(new ApiError(409, "x", "project_move_active"))).toBe("projectMove.error.project_move_active");
    expect(moveErrorKey(new ApiError(403, "owner"))).toBe("projectMove.error.forbidden");
    expect(moveErrorKey(new ApiError(500, "x"))).toBe("projectMove.error.generic");
  });
  it("reads the blockers of a refused start, and nothing from any other error", () => {
    const blockers = [{ code: "same_server" }];
    expect(blockersOf(new ApiError(409, "x", "preflight_failed", { blockers }))).toEqual(blockers);
    expect(blockersOf(new ApiError(409, "x", "other", { blockers }))).toBeNull();
    expect(blockersOf(new Error("x"))).toBeNull();
  });
});

describe("helpers", () => {
  it("parses a stored warning", () => {
    expect(parseWarning("pitr_not_carried:main")).toEqual({ code: "pitr_not_carried", ref: "main" });
    expect(parseWarning("items_left_behind")).toEqual({ code: "items_left_behind" });
  });
  it("targets are the team's online servers except the one the project is on", () => {
    const servers = [
      { id: "1", name: "a", teamId: "t", status: "ONLINE" },
      { id: "2", name: "b", teamId: "t", status: "ONLINE" },
      { id: "3", name: "c", teamId: "t", status: "OFFLINE" },
      { id: "4", name: "d", teamId: "other", status: "ONLINE" },
    ];
    expect(targetServers(servers, "t", ["a"]).map((s) => s.id)).toEqual(["2"]);
    expect(targetServers(servers, "t", []).map((s) => s.id)).toEqual(["1", "2"]);
  });
  it("names the one server a project sits on, or none when it is spread", () => {
    expect(soleServerName([{ serverName: "a" }, { serverName: "a" }, { serverName: null }])).toEqual(["a"]);
    expect(soleServerName([{ serverName: "a" }, { serverName: "b" }])).toEqual([]);
  });
});

describe("splitAckBlockers / ackBody", () => {
  const b = (ref: string, codes: string[]) => ({ code: "app_preflight_failed", ref, codes });

  it("moves every acknowledgeable app code out of the blockers, keyed by the acknowledgement the hub takes, with the apps it concerns", () => {
    const r = splitAckBlockers([b("web", ["domain_changes", "host_mounts"]), b("api", ["domain_changes", "external_volume", "privileged_options", "gpus_unavailable", "cpuset_exceeds", "host_port_changed"])]);
    expect(r.hard).toEqual([]);
    expect(Object.fromEntries(r.acks.map((a) => [a.ack, a.apps]))).toEqual({
      domainChanges: ["web", "api"],
      hostMounts: ["web"],
      externalVolumes: ["api"],
      dropPrivilegedOptions: ["api"],
      dropGpus: ["api"],
      resetCpuset: ["api"],
      hostPortChanged: ["api"],
    });
  });

  it("keeps what really blocks: other codes stay (without the acknowledgeable ones), other blockers pass through untouched", () => {
    const r = splitAckBlockers([b("web", ["host_mounts", "target_volume_exists"]), b("db", ["preflight_unavailable"]), { code: "db_not_ready", ref: "main-db" }, { code: "app_preflight_failed", ref: "x" }]);
    expect(r.hard).toEqual([b("web", ["target_volume_exists"]), b("db", ["preflight_unavailable"]), { code: "db_not_ready", ref: "main-db" }, { code: "app_preflight_failed", ref: "x" }]);
    expect(r.acks).toEqual([{ ack: "hostMounts", apps: ["web"] }]);
  });

  it("the findings travel with the codes that stay: an acknowledgeable one is dropped from both", () => {
    const items = [{ code: "host_mounts" }, { code: "no_tool", details: { tools: ["awk"] } }];
    const r = splitAckBlockers([{ code: "app_preflight_failed", ref: "web", codes: ["host_mounts", "no_tool"], items }]);
    expect(r.hard).toEqual([{ code: "app_preflight_failed", ref: "web", codes: ["no_tool"], items: [{ code: "no_tool", details: { tools: ["awk"] } }] }]);
  });

  it("a replica set the plan itself raised is an acknowledgement for the owner to tick, named by the database it concerns", () => {
    const r = splitAckBlockers([{ code: "db_replica_set", ref: "shop-mongo" }, { code: "db_replica_set", ref: "logs-mongo" }, { code: "db_version_downgrade", ref: "shop-mongo" }, b("web", ["host_mounts"])]);
    expect(r.hard).toEqual([{ code: "db_version_downgrade", ref: "shop-mongo" }]); // a downgrade is no one's to accept
    expect(Object.fromEntries(r.acks.map((a) => [a.ack, a.apps]))).toEqual({ mongoReplicaSet: ["shop-mongo", "logs-mongo"], hostMounts: ["web"] });
    expect(ackBody({ mongoReplicaSet: true })).toEqual({ mongoReplicaSet: true });
    const d = splitAckBlockers([{ code: "db_definer_missing", ref: "shop-db" }, { code: "db_accounts_unreadable", ref: "shop-db" }, { code: "db_cannot_fence", ref: "cache" }]);
    expect(d.acks).toEqual([{ ack: "mysqlOrphanDefiners", apps: ["shop-db"] }]); // the owner can accept who the orphan objects belong to
    expect(d.hard.map((b) => b.code)).toEqual(["db_accounts_unreadable", "db_cannot_fence"]); // an unreadable login and a server that cannot be fenced are no one's to accept
  });

  it("sends only what is ticked", () => {
    expect(ackBody({})).toEqual({});
    expect(ackBody({ domainChanges: true, hostMounts: false, dropGpus: true })).toEqual({ domainChanges: true, dropGpus: true });
  });
});

describe("warningVars", () => {
  it("fills a stored warning's text: the database, and for a published Redis port its port and open connections", () => {
    expect(warningVars("db_port_kept", "cache")).toEqual({ ref: "cache" });
    expect(warningVars("db_port_kept")).toEqual({ ref: "" });
    expect(warningVars("db_published_port_writers", "cache|6482|3")).toEqual({ ref: "cache", name: "cache", port: "6482", clients: "3" });
    expect(parseWarning("db_published_port_writers:cache|6482|?")).toEqual({ code: "db_published_port_writers", ref: "cache|6482|?" });
    expect(warningVars("db_published_port_writers", "cache|6482|?").clients).toBe("?");
  });
});
