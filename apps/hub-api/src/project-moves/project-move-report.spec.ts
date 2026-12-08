import { buildReport, reportOk, type ReportDb, type ReportFacts } from "./project-move-report";

const db = (over: Partial<ReportDb> = {}): ReportDb => ({
  sourceId: "d1", name: "main", configOnly: false, target: { status: "RUNNING", serverId: "s2" }, restoreOk: true, relinked: true, source: { status: "STOPPED" }, setAside: true, ...over,
});
const facts = (over: Partial<ReportFacts> = {}): ReportFacts => ({
  targetServerId: "s2",
  targetIp: "5.6.7.8",
  apps: [{ id: "a1", name: "web", serverId: "s2", status: "RUNNING", wasRunning: true, hostnames: ["Web.Example.com"] }],
  dbs: [db()],
  repointDns: false,
  retainDays: 7,
  warnings: [],
  ...over,
});
const failing = (f: ReportFacts) => buildReport(f).checks.filter((c) => !c.ok).map((c) => `${c.code}:${c.name}`);

describe("buildReport", () => {
  it("a good move has every check green and the DNS step listed", () => {
    const r = buildReport(facts());
    expect(reportOk(r)).toBe(true);
    expect(r.checks.map((c) => c.code)).toEqual(["app_running", "db_running", "db_restored", "db_relinked", "source_stopped", "safety_copy_kept"]);
    expect(r.dns).toEqual([{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: false }]);
  });

  it("an app that is not on the target, or was running and is not, fails", () => {
    expect(failing(facts({ apps: [{ id: "a1", name: "web", serverId: "s1", status: "RUNNING", wasRunning: true, hostnames: [] }] }))).toEqual(["app_running:web"]);
    expect(failing(facts({ apps: [{ id: "a1", name: "web", serverId: "s2", status: "STOPPED", wasRunning: true, hostnames: [] }] }))).toEqual(["app_running:web"]);
    expect(failing(facts({ apps: [{ id: "a1", name: "web", serverId: "s2", status: "STOPPED", wasRunning: false, hostnames: [] }] }))).toEqual([]);
  });

  it("a database copy that is not running, not restored, not relinked or whose source is still running fails each on its own line", () => {
    expect(failing(facts({ dbs: [db({ target: { status: "FAILED", serverId: "s2" } })] }))).toEqual(["db_running:main"]);
    expect(failing(facts({ dbs: [db({ restoreOk: false })] }))).toEqual(["db_restored:main"]);
    expect(failing(facts({ dbs: [db({ relinked: false })] }))).toEqual(["db_relinked:main"]);
    expect(failing(facts({ dbs: [db({ source: { status: "RUNNING" } })] }))).toEqual(["source_stopped:main"]);
    expect(failing(facts({ dbs: [db({ target: { status: "RUNNING", serverId: "s1" } })] }))).toEqual(["db_running:main"]);
  });

  it("a safety copy that is gone fails while retention is on; with retention 0 it is not expected", () => {
    expect(failing(facts({ dbs: [db({ setAside: false })] }))).toEqual(["safety_copy_kept:main"]);
    expect(buildReport(facts({ dbs: [db({ setAside: false })], retainDays: 0 })).checks.some((c) => c.code === "safety_copy_kept")).toBe(false);
  });

  it("a config-only database is checked for running on the target and nothing else", () => {
    const r = buildReport(facts({ dbs: [db({ configOnly: true, source: null, setAside: false, restoreOk: true })] }));
    expect(r.checks.filter((c) => c.itemRef === "d1").map((c) => c.code)).toEqual(["db_running"]);
  });

  it("a config-only database may still be NEW on the target, but not on the source server", () => {
    const base = { configOnly: true, source: null, setAside: false };
    expect(failing(facts({ dbs: [db({ ...base, target: { status: "NEW", serverId: "s2" } })] }))).toEqual([]);
    expect(failing(facts({ dbs: [db({ ...base, target: { status: "NEW", serverId: "s1" } })] }))).toEqual(["db_running:main"]);
    expect(failing(facts({ dbs: [db({ ...base, target: { status: "FAILED", serverId: "s2" } })] }))).toEqual(["db_running:main"]);
  });

  it("lists each hostname once, lower-cased, and marks it repointed when the move repointed DNS", () => {
    const r = buildReport(facts({ repointDns: true, apps: [{ id: "a1", name: "web", serverId: "s2", status: "RUNNING", wasRunning: true, hostnames: ["A.example.com", "a.example.com", " "] }, { id: "a2", name: "api", serverId: "s2", status: "RUNNING", wasRunning: true, hostnames: ["a.example.com", "b.example.com"] }] }));
    expect(r.dns.map((d) => d.hostname)).toEqual(["a.example.com", "b.example.com"]);
    expect(r.dns.every((d) => d.repointed)).toBe(true);
  });

  describe("what the apps carry along (env integrity, log drains, monitors)", () => {
    const base = { id: "a1", name: "web", serverId: "s2", status: "RUNNING", wasRunning: true, hostnames: [] as string[] };
    const fp = (count: number, hash = "h") => ({ count, hash });
    const one = (extra: Record<string, unknown>) => buildReport(facts({ dbs: [], apps: [{ ...base, ...extra }] }));
    const codes = (r: ReturnType<typeof buildReport>) => r.checks.map((c) => c.code);

    it("an app with the same variables before and after has a green env_integrity line that says the counts", () => {
      const r = one({ envBefore: fp(12), envAfter: fp(12) });
      expect(r.checks.find((c) => c.code === "env_integrity")).toEqual({ code: "env_integrity", itemRef: "a1", name: "web", ok: true, detail: { before: 12, after: 12 } });
      expect(reportOk(r)).toBe(true);
    });

    it("a lost variable (fewer keys) or a different set of names fails the move's report", () => {
      const lost = one({ envBefore: fp(12), envAfter: fp(11) });
      expect(lost.checks.find((c) => c.code === "env_integrity")).toMatchObject({ ok: false, detail: { before: 12, after: 11 } });
      expect(reportOk(lost)).toBe(false);
      const renamed = one({ envBefore: fp(12, "a"), envAfter: fp(12, "b") });
      expect(failing(facts({ dbs: [], apps: [{ ...base, envBefore: fp(12, "a"), envAfter: fp(12, "b") }] }))).toEqual(["env_integrity:web"]);
      expect(reportOk(renamed)).toBe(false);
    });

    it("no line when either side could not be read (never a guess), and no values are ever in the check", () => {
      expect(codes(one({ envBefore: fp(3), envAfter: null }))).not.toContain("env_integrity");
      expect(codes(one({}))).not.toContain("env_integrity");
      expect(JSON.stringify(one({ envBefore: fp(3), envAfter: fp(3) }))).not.toMatch(/value|secret/i);
    });

    it("log drains: every drain of the app now answers from the target; one left behind is said, but does not fail the move", () => {
      const ok = one({ drainsTotal: 2, drainsOnTarget: 2 });
      expect(ok.checks.find((c) => c.code === "log_drains_moved")).toMatchObject({ ok: true, detail: { before: 2, after: 2 } });
      const bad = one({ drainsTotal: 2, drainsOnTarget: 1 });
      expect(bad.checks.find((c) => c.code === "log_drains_moved")).toMatchObject({ ok: false, blocking: false });
      expect(reportOk(bad)).toBe(true);
      expect(codes(one({ drainsTotal: 0, drainsOnTarget: 0 }))).not.toContain("log_drains_moved");
    });

    it("monitors: the app's uptime monitor names the app's current address; a stale one is said, but does not fail the move", () => {
      expect(one({ monitorPointsAtApp: true }).checks.find((c) => c.code === "monitor_target")).toMatchObject({ ok: true });
      const bad = one({ monitorPointsAtApp: false });
      expect(bad.checks.find((c) => c.code === "monitor_target")).toMatchObject({ ok: false, blocking: false });
      expect(reportOk(bad)).toBe(true);
      expect(codes(one({ monitorPointsAtApp: null }))).not.toContain("monitor_target");
      expect(codes(one({}))).not.toContain("monitor_target");
    });
  });
});
