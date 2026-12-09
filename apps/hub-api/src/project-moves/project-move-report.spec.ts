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
const failingChecks = (r: ReturnType<typeof buildReport>) => r.checks.filter((c) => !c.ok).map((c) => `${c.code}:${c.name}`);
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

  it("lists what became of a database's point-in-time recovery, and a report without any carries no such section", () => {
    expect(buildReport(facts()).pitr).toBeUndefined();
    const r = buildReport(facts({ dbs: [db({ post: { pitr: { state: "not_enabled", reason: "capability_missing", detail: "backup", baseBackup: "skipped", baseSchedule: "not_set" } } }), db({ sourceId: "d2", name: "other", post: { pitr: { state: "active", baseBackup: "taken", baseSchedule: "carried" } } })] }));
    expect(r.pitr).toEqual([
      { itemRef: "d1", name: "main", state: "not_enabled", baseBackup: "skipped", baseSchedule: "not_set", reason: "capability_missing", detail: "backup" },
      { itemRef: "d2", name: "other", state: "active", baseBackup: "taken", baseSchedule: "carried" },
    ]);
    // recovery that is not on does not fail the move: the data is there
    expect(reportOk(r)).toBe(true);
  });

  it("a Postgres copy that was compared has a db_consistent check and its comparison in the report", () => {
    const ok = [{ database: "app", state: "ok" as const, tablesFull: 2, tablesSampled: 0, rows: 9, tables: [] }];
    const r = buildReport(facts({ dbs: [db({ post: { consistency: ok } })] }));
    expect(r.checks).toContainEqual({ code: "db_consistent", itemRef: "d1", name: "main", ok: true });
    expect(r.consistency).toEqual([{ itemRef: "d1", name: "main", databases: ok }]);
    // a database that was not compared (another engine) has neither
    expect(buildReport(facts()).checks.some((c) => c.code === "db_consistent")).toBe(false);
    expect(buildReport(facts()).consistency).toBeUndefined();
    // a database that does not match fails the report
    const bad = buildReport(facts({ dbs: [db({ post: { consistency: [{ ...ok[0], state: "data_differs" as const }] } })] }));
    expect(failingChecks(bad)).toEqual(["db_consistent:main"]);
  });

  it("lists the roles that were carried, and a report without any has no such section", () => {
    expect(buildReport(facts()).roles).toBeUndefined();
    const r = buildReport(facts({ dbs: [db({ post: { roles: { state: "partial", missing: ["app_user"], errors: 1 } } })] }));
    expect(r.roles).toEqual([{ itemRef: "d1", name: "main", state: "partial", missing: ["app_user"], errors: 1 }]);
    expect(reportOk(r)).toBe(true); // the data is there; the report says what is missing
  });

  describe("the comparison of the copy with the source (row 20)", () => {
    const summary = { objects: 4, exactObjects: 3, estimatedObjects: 1, rows: 900, schemaChecked: true, usersChecked: true, users: 2, definersRewritten: 1 };
    const same = { countsOk: true, schemaOk: true, usersOk: true, summary };

    it("adds the count, schema and account checks after the restore check, each carrying what was compared", () => {
      const r = buildReport(facts({ dbs: [db({ consistency: same })] }));
      expect(r.checks.map((c) => c.code)).toEqual(["app_running", "db_running", "db_restored", "db_counts_match", "db_schema_match", "db_users_match", "db_relinked", "source_stopped", "safety_copy_kept"]);
      expect(r.checks.filter((c) => c.consistency).map((c) => c.consistency)).toEqual([summary, summary, summary]);
      expect(reportOk(r)).toBe(true);
    });

    it("the schema and account checks appear only when they could be made (an engine without a schema, a server whose accounts were unreadable)", () => {
      const r = buildReport(facts({ dbs: [db({ consistency: { ...same, summary: { ...summary, schemaChecked: false, usersChecked: false } } })] }));
      expect(r.checks.map((c) => c.code)).toEqual(["app_running", "db_running", "db_restored", "db_counts_match", "db_relinked", "source_stopped", "safety_copy_kept"]);
    });

    it("any mismatch keeps the move from completing, and says which part", () => {
      expect(failing(facts({ dbs: [db({ consistency: { ...same, countsOk: false } })] }))).toEqual(["db_counts_match:main"]);
      expect(failing(facts({ dbs: [db({ consistency: { ...same, schemaOk: false } })] }))).toEqual(["db_schema_match:main"]);
      expect(failing(facts({ dbs: [db({ consistency: { ...same, usersOk: false } })] }))).toEqual(["db_users_match:main"]);
    });

    it("a database that was not compared (Postgres, config-only) adds nothing", () => {
      expect(buildReport(facts()).checks.some((c) => c.code === "db_counts_match")).toBe(false);
      expect(buildReport(facts({ dbs: [db({ configOnly: true, consistency: same })] })).checks.some((c) => c.code === "db_counts_match")).toBe(false);
    });
  });
});
