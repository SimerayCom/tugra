import { buildAttention, diskItems, monitorItems, pingItems } from "./attention";
import { AttentionSnoozeSchema, type AttentionItem, type AttentionKind } from "./dto";

const NOW = new Date("2026-12-26T12:00:00Z");
const item = (kind: AttentionKind, id: string, o: Partial<AttentionItem> = {}): AttentionItem => ({ key: `${kind}:${id}`, kind, id, name: id, since: null, canAct: true, ...o });
const none = new Map<string, Date>();

describe("buildAttention", () => {
  it("puts what is down first, then failed, at risk and heads up, in the order of the kinds", () => {
    const kinds: AttentionKind[] = ["app_stopping", "certificate_expiring", "hub_health", "exposed_service", "backup_overdue", "no_backup_schedule", "disk_filling", "certificate_error", "update_failed", "restore_test_failed", "deploy_failed", "ping_missed", "monitor_down", "server_offline"];
    const out = buildAttention(kinds.map((k) => item(k, "x")), none, NOW);
    expect(out.rows.map((r) => [r.severity, r.kind])).toEqual([
      ["down", "server_offline"], ["down", "monitor_down"], ["down", "ping_missed"],
      ["failed", "deploy_failed"], ["failed", "restore_test_failed"], ["failed", "update_failed"], ["failed", "certificate_error"],
      ["at_risk", "disk_filling"], ["at_risk", "no_backup_schedule"], ["at_risk", "backup_overdue"], ["at_risk", "exposed_service"], ["at_risk", "hub_health"],
      ["heads_up", "certificate_expiring"], ["heads_up", "app_stopping"],
    ]);
    expect(out.counts).toEqual({ down: 3, failed: 4, at_risk: 5, heads_up: 2 });
  });

  it("three or more of a kind share a row, two do not; the counts are problems, not rows", () => {
    const out = buildAttention([...["a", "b", "c", "d"].map((id) => item("no_backup_schedule", id)), item("deploy_failed", "x"), item("deploy_failed", "y")], none, NOW);
    expect(out.rows.map((r) => [r.kind, r.total, r.items.map((i) => i.id)])).toEqual([["deploy_failed", 1, ["x"]], ["deploy_failed", 1, ["y"]], ["no_backup_schedule", 4, ["a", "b", "c", "d"]]]);
    expect(out.counts).toMatchObject({ failed: 2, at_risk: 4 });
  });

  it("newest first within a kind", () => {
    const out = buildAttention([item("deploy_failed", "old", { since: "2026-12-01T00:00:00Z" }), item("deploy_failed", "new", { since: "2026-12-26T00:00:00Z" })], none, NOW);
    expect(out.rows.map((r) => r.items[0].id)).toEqual(["new", "old"]);
  });

  it("a snoozed problem is counted nowhere and named apart, and is back once its time is over", () => {
    const found = [item("server_offline", "a"), item("server_offline", "b")];
    const until = new Date(NOW.getTime() + 1000);
    const out = buildAttention(found, new Map([["server_offline:a", until]]), NOW);
    expect(out.rows.map((r) => r.items[0].id)).toEqual(["b"]);
    expect(out.counts.down).toBe(1);
    expect(out.snoozed).toEqual([{ ...found[0], until: until.toISOString() }]);
    const later = buildAttention(found, new Map([["server_offline:a", until]]), until);
    expect(later.snoozed).toEqual([]);
    expect(later.counts.down).toBe(2);
  });
});

const mon = (id: string, o: object = {}) => ({ id, name: id, type: "HTTP" as const, metric: null, status: "DOWN" as const, enabled: true, canWrite: true, serverId: null, thresholdPct: null, auto: false, ...o });

describe("monitors, pings and disks", () => {
  const disk = mon("disk", { type: "METRIC", metric: "DISK", serverId: "s1", thresholdPct: 90 });
  const ping = mon("nightly", { type: "METRIC", metric: "HEARTBEAT" });

  it("each has one line of its own, none for one that is paused or up", () => {
    const all = [mon("web"), mon("paused", { enabled: false }), mon("up", { status: "UP" }), disk, ping];
    const since = new Map([["web", "2026-12-26T11:00:00.000Z"], ["nightly", "2026-12-26T02:15:00.000Z"]]);
    expect(monitorItems(all, since)).toEqual([{ key: "monitor_down:web:2026-12-26T11:00:00.000Z", kind: "monitor_down", id: "web", name: "web", since: "2026-12-26T11:00:00.000Z", canAct: true }]);
    expect(pingItems(all, since)).toMatchObject([{ kind: "ping_missed", id: "nightly", since: "2026-12-26T02:15:00.000Z", outcome: "silent" }]);
  });

  it("a hub that knows the last ping says when it came, and tells a job that reported a failure from silence", () => {
    const listed = { ...ping, type: "HEARTBEAT" as never, job: { lastPingAt: "2026-12-26T02:10:00.000Z", failed: true } };
    expect(pingItems([listed], new Map())).toMatchObject([{ since: "2026-12-26T02:10:00.000Z", outcome: "failed" }]);
    expect(monitorItems([listed], new Map())).toEqual([]);
  });

  const server = (o: object = {}) => ({ id: "s1", name: "fra-1", status: "ONLINE", canOps: true, ...o });
  const row = (usedPct: number, daysToFull: number | null) => ({ serverId: "s1", serverName: "fra-1", usedPct, freeBytes: 1, growthBytesPerDay: 1, daysToFull });
  const quiet = { ...disk, status: "UP" as const };

  it("a disk is listed by its trend, by its own monitor's level, or at 90% without one", () => {
    const listed = (r: ReturnType<typeof row> | null, m: Parameters<typeof diskItems>[1] = [quiet]) => diskItems(r ? [r] : [], m, [server()]).map((i) => i.key);
    expect(listed(row(50, 14))).toEqual(["disk_filling:s1:filling"]);
    expect(listed(row(50, 14.1))).toEqual([]);
    expect(listed(row(89.9, null))).toEqual([]);
    expect(listed(row(90, null))).toEqual(["disk_filling:s1:filling"]);
    expect(listed(row(81, null), [{ ...quiet, warnPct: 80 }])).toEqual(["disk_filling:s1:filling"]);
    expect(listed(row(90, null), [])).toEqual(["disk_filling:s1:filling"]);
    expect(listed(null, [disk])).toEqual(["disk_filling:s1:filling"]); // its monitor is down
    expect(listed(row(100, 0))).toEqual(["disk_filling:s1:full"]); // put off while it was filling up: shown again
  });

  it("an offline server's last reading is not judged", () => {
    expect(diskItems([row(99, 0)], [disk], [server({ status: "OFFLINE" })])).toEqual([]);
  });
});

describe("AttentionSnoozeSchema", () => {
  it("takes 0, 1 or 7 days and keys of the list's own form", () => {
    expect(AttentionSnoozeSchema.safeParse({ keys: ["server_offline:s1:2026-12-26T11:00:00.000Z"], days: 7 }).success).toBe(true);
    for (const bad of [{ keys: [], days: 1 }, { keys: ["a:b"], days: 30 }, { keys: ["no key"], days: 1 }, { keys: ["a:" + "x".repeat(400)], days: 1 }, { keys: Array(501).fill("a:b"), days: 1 }]) expect(AttentionSnoozeSchema.safeParse(bad).success).toBe(false);
  });
});
