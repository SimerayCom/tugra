import { BACKUP, PUSH_MONITORS } from "./kuma-fixture";
import { parseKumaBackup } from "./kuma-model";
import { buildPlan, redactTarget } from "./kuma-plan";

const dump = () => parseKumaBackup(JSON.stringify(BACKUP));

describe("buildPlan", () => {
  it("separates importable, unsupported and group monitors and totals them", () => {
    const { view } = buildPlan(dump(), [], []);
    const by = (id: string) => view.monitors.find((m) => m.ref === id)!;
    expect(by("10")).toMatchObject({ action: "create", type: "HTTP", target: "https://example.com" });
    expect(by("16")).toMatchObject({ action: "unsupported", reason: "type", kumaType: "docker" });
    expect(by("17")).toMatchObject({ action: "group" });
    expect(by("19")).toMatchObject({ action: "unsupported", reason: "target" });
    expect(view.totals).toEqual({ monitors: 13, create: 8, exists: 0, unsupported: 5, channelsToCreate: 3 });
  });

  it("marks a monitor that already exists in the team, and one repeated inside the backup", () => {
    const twice = dump();
    twice.monitors.push({ ...twice.monitors[0], id: "99" });
    const { view } = buildPlan(twice, [{ name: "Postgres", type: "TCP", target: "DB.example.com:5432" }], []);
    expect(view.monitors.find((m) => m.ref === "13")!.action).toBe("exists");
    expect(view.monitors.find((m) => m.ref === "99")!.action).toBe("exists");
    expect(view.monitors.find((m) => m.ref === "10")!.action).toBe("create");
  });

  it("K05: a second row with the same Kuma id (other name and address) is never imported in the first one's place", () => {
    const d = dump();
    const first = d.monitors.find((m) => m.id === "10")!;
    d.monitors.push({ ...first, id: "10", name: "Other site", url: "https://other.example.org" });
    const { view, drafts } = buildPlan(d, [], []);
    const rows = view.monitors.filter((m) => m.ref === "10");
    expect(rows.map((r) => r.action)).toEqual(["create", "unsupported"]);
    expect(rows[1].reason).toBe("duplicate_id");
    expect(drafts.get("10")!.draft.name).toBe(first.name); // the slot keeps the FIRST row's draft
  });

  it("reuses a channel of the same type and name, creates the rest, and counts usage by importable monitors only", () => {
    const { view, channels } = buildPlan(dump(), [], [{ id: "c1", name: "ops chat", type: "telegram" }]);
    const ch = (ref: string) => view.channels.find((c) => c.ref === ref)!;
    expect(ch("1")).toMatchObject({ action: "reuse", existingId: "c1", usedBy: 2 });
    expect(ch("2")).toMatchObject({ action: "create", type: "webhook", usedBy: 1 });
    expect(ch("3")).toMatchObject({ action: "unsupported", reason: "type" });
    expect(ch("5")).toMatchObject({ action: "unsupported", reason: "incomplete" });
    expect([...channels.keys()].sort()).toEqual(["2", "4"]); // only the ones apply would create
  });

  it("shows push monitors as jobs, with what changes, before anything is made; the same one again already exists", () => {
    const d = parseKumaBackup(JSON.stringify({ ...BACKUP, monitorList: PUSH_MONITORS }));
    const { view } = buildPlan(d, [], []);
    expect(view.monitors.map((m) => [m.name, m.type, m.target, m.action, m.reason])).toEqual([
      ["Nightly backup", "HEARTBEAT", null, "create", undefined],
      ["Queue worker", "HEARTBEAT", null, "create", undefined],
      ["Must stay silent", null, null, "unsupported", "push_inverted"],
    ]);
    expect(view.monitors[0].warnings.map((w) => w.code)).toContain("push_address");
    expect(view.channels.find((c) => c.ref === "1")!.usedBy).toBe(1);
    expect(JSON.stringify(view)).not.toContain("kumaPush");
    // as the database holds them: a job is a metric row of its own metric; a real metric monitor of that name is something else
    const again = buildPlan(d, [{ name: "nightly backup", type: "METRIC", metric: "HEARTBEAT", target: "" }, { name: "Queue worker", type: "METRIC", metric: "DISK", target: "" }], []).view;
    expect(again.monitors.map((m) => m.action)).toEqual(["exists", "create", "unsupported"]);
  });

  it("two push monitors of one name become two jobs, and a second import finds both", () => {
    const d = parseKumaBackup(JSON.stringify({ ...BACKUP, monitorList: [30, 31, 32].map((id) => ({ ...PUSH_MONITORS[0], id, name: id === 31 ? "backup " : "Backup" })) }));
    const { view } = buildPlan(d, [], []);
    expect(view.monitors.map((m) => [m.name.trim(), m.action])).toEqual([["Backup", "create"], ["backup  (31)", "create"], ["Backup (32)", "create"]]);
    const again = buildPlan(d, view.monitors.map((m) => ({ name: m.name, type: "METRIC", metric: "HEARTBEAT", target: "" })), []).view;
    expect(again.monitors.map((m) => m.action)).toEqual(["exists", "exists", "exists"]);
  });

  it("a name made for a second push monitor is never one that another already has", () => {
    const named = (names: string[]) => parseKumaBackup(JSON.stringify({ ...BACKUP, monitorList: names.map((name, i) => ({ ...PUSH_MONITORS[0], id: 30 + i, name })) }));
    for (const [names, want] of [
      [["Backup (32)", "Backup", "Backup"], ["Backup (32)", "Backup", "Backup (32-2)"]],
      [["Backup", "Backup", "Backup (31)"], ["Backup", "Backup (31)", "Backup (31) (32)"]],
    ]) {
      const { view } = buildPlan(named(names!), [], []);
      expect(view.monitors.map((m) => [m.name, m.action])).toEqual(want!.map((n) => [n, "create"]));
    }
    const long = "b".repeat(200);
    const names = buildPlan(named([long, long, long]), [], []).view.monitors.map((m) => m.name);
    expect(new Set(names).size).toBe(3);
    expect(Math.max(...names.map((n) => n.length))).toBeLessThanOrEqual(200);
  });

  it("never puts a secret in the preview", () => {
    const text = JSON.stringify(buildPlan(dump(), [], []).view);
    for (const secret of ["s3cr3t", "123:abc", "hooks.example.com", "svc", "pw", "smtp.example.com", "Bearer"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("shows targets without embedded credentials", () => {
    expect(redactTarget("https://user:pass@example.com/path")).toBe("https://example.com/path");
    expect(redactTarget("https://example.com")).toBe("https://example.com");
    expect(redactTarget("db.example.com:5432")).toBe("db.example.com:5432");
  });
});
