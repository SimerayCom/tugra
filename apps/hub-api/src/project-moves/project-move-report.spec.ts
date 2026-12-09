import type { MoveDomainsReport } from "@tugra/shared";
import { buildReport, overlayDomains, reportOk, type ReportDb, type ReportFacts } from "./project-move-report";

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

  it("lists each hostname once, lower-cased; nothing is called repointed without proof", () => {
    const r = buildReport(facts({ repointDns: true, apps: [{ id: "a1", name: "web", serverId: "s2", status: "RUNNING", wasRunning: true, hostnames: ["A.example.com", "a.example.com", " "] }, { id: "a2", name: "api", serverId: "s2", status: "RUNNING", wasRunning: true, hostnames: ["a.example.com", "b.example.com"] }] }));
    expect(r.dns.map((d) => d.hostname)).toEqual(["a.example.com", "b.example.com"]);
    expect(r.dns.every((d) => !d.repointed)).toBe(true);
  });

  const T = "2026-12-12T10:00:00.000Z";
  const dom = (over: Record<string, unknown>) => ({ hostname: "web.example.com", ...over });
  const withDomains = (domains: MoveDomainsReport["domains"], over: Partial<ReportFacts> = {}) =>
    buildReport(facts({ repointDns: true, apps: [{ id: "a1", name: "web", serverId: "s2", status: "RUNNING", wasRunning: true, hostnames: ["web.example.com", "web.5-6-7-8.sslip.io"], magicHost: "web.5-6-7-8.sslip.io", domains: { v: 1, updatedAt: T, domains } }], ...over }));

  it("the report's DNS list carries, per name, what was proven: outcome, the records, the page by address and the certificate", () => {
    const rec = { type: "A" as const, name: "web.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: true, ttl: 1 };
    const temp = { address: "5.6.7.8", status: 200, baselineStatus: 200, verdict: "same" as const, code: "same-content", checkedAt: T };
    const cert = { state: "issued" as const, attempts: 1, attemptTimes: [T], nextAttemptAt: null, lastCheckedAt: T };
    const r = withDomains([dom({ dns: { outcome: "repointed", records: [rec], proxied: true }, temp, cert, early: true })]);
    expect(r.dns).toEqual([{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: true, outcome: "repointed", records: [rec], early: true, temp, cert }]);
    expect(r.dns.map((d) => d.hostname)).not.toContain("web.5-6-7-8.sslip.io"); // the generated name follows the server by itself
    expect(reportOk(r)).toBe(true);
  });

  it("a name already at the new server counts as done; a manual one is not done and keeps its records to type", () => {
    const rec = { type: "A" as const, name: "web.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: null, ttl: null };
    expect(withDomains([dom({ dns: { outcome: "already_target", records: [], proxied: null } })]).dns[0].repointed).toBe(true);
    const manual = withDomains([dom({ dns: { outcome: "manual", reason: "no_provider", records: [rec], proxied: null } })]).dns[0];
    expect(manual).toMatchObject({ repointed: false, outcome: "manual", reason: "no_provider", records: [rec] });
  });

  it("item 8: a repoint the owner asked for that FAILED is open work (action required, the DNS list stays visible); the move is not FAILED", () => {
    const r = withDomains([dom({ dns: { outcome: "failed", reason: "provider_error", records: [], proxied: null } })]);
    expect(reportOk(r)).toBe(true); // the workloads and the data are on the new server
    expect(r.actionRequired).toBe(true);
    expect(r.checks.filter((c) => !c.ok).map((c) => `${c.code}:${c.name}:${c.advisory}`)).toEqual(["dns_repointed:web.example.com:true"]);
    // a failure when the owner did not ask for DNS to follow is not this move's failure
    expect(withDomains([dom({ dns: { outcome: "failed", reason: "provider_error", records: [], proxied: null } })], { repointDns: false }).checks.some((c) => c.code === "dns_repointed")).toBe(false);
    // a name needing a person's review is open work too; the plain manual list is the normal finish
    expect(withDomains([dom({ dns: { outcome: "review", reason: "points_elsewhere", records: [], proxied: null } })]).actionRequired).toBe(true);
    expect(withDomains([dom({ dns: { outcome: "manual", reason: "no_provider", records: [{ type: "A", name: "web.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: null, ttl: null }], proxied: null } })]).actionRequired).toBeUndefined();
  });

  it("r2: a name with no recorded outcome at all (nothing proves what happened to it) is action required, not a quiet pass", () => {
    const r = withDomains([]);
    expect(r.dns[0]).toMatchObject({ hostname: "web.example.com", repointed: false });
    expect(r.dns[0].outcome).toBeUndefined();
    expect(r.actionRequired).toBe(true);
    expect(reportOk(r)).toBe(true);
    const some = withDomains([dom({ dns: { outcome: "repointed", records: [], proxied: null } })], { apps: [{ id: "a1", name: "web", serverId: "s2", status: "RUNNING", wasRunning: true, hostnames: ["web.example.com", "api.example.com"], domains: { v: 1, updatedAt: T, domains: [dom({ dns: { outcome: "repointed", records: [], proxied: null } })] } }] });
    expect(some.actionRequired).toBe(true); // api.example.com has no outcome
  });

  it("item 8: a move's own facts still fail the report (a stopped app is not hidden behind the advisory rule)", () => {
    expect(reportOk(withDomains([], { apps: [{ id: "a1", name: "web", serverId: "s1", status: "RUNNING", wasRunning: true, hostnames: [] }] }))).toBe(false);
  });

  it("item 8: the DNS list is built from the same inventory the app move uses: redirect aliases appear as review steps", () => {
    const r = withDomains([dom({ dns: { outcome: "manual", reason: "no_provider", records: [], proxied: null } }), { hostname: "bare.example.com", dns: { outcome: "review", reason: "alias", records: [], proxied: null } }], {
      apps: [{ id: "a1", name: "web", serverId: "s2", status: "RUNNING", wasRunning: true, hostnames: ["web.example.com", "bare.example.com"], domains: { v: 1, updatedAt: T, domains: [dom({ dns: { outcome: "manual", reason: "no_provider", records: [], proxied: null } }), { hostname: "bare.example.com", dns: { outcome: "review", reason: "alias", records: [], proxied: null } }] } }],
    });
    expect(r.dns.map((d) => `${d.hostname}:${d.outcome}`)).toEqual(["web.example.com:manual", "bare.example.com:review"]);
  });
});

describe("overlayDomains (the part that keeps changing, and a move that ended badly)", () => {
  const T = "2026-12-12T10:00:00.000Z";
  const issued = { state: "issued" as const, attempts: 2, attemptTimes: [T], nextAttemptAt: null, lastCheckedAt: T };
  const base = { checks: [], warnings: [], dns: [{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: true, cert: { ...issued, state: "pending" as const } }] };

  it("takes the certificate fresh from the app moves", () => {
    const r = overlayDomains(base, [{ v: 1, updatedAt: T, domains: [{ hostname: "web.example.com", cert: issued }] }], "5.6.7.8")!;
    expect(r.dns[0].cert).toEqual(issued);
  });

  it("a rolled-back move gets a report naming the names that still point at the new server, and the ones pointed back", () => {
    const rec = { type: "A" as const, name: "web.example.com", oldValue: "5.6.7.8", newValue: "1.2.3.4", proxied: false, ttl: 300 };
    const r = overlayDomains(null, [{ v: 1, updatedAt: T, domains: [{ hostname: "web.example.com", early: true, dns: { outcome: "points_at_target", records: [rec], proxied: null } }, { hostname: "api.example.com", dns: { outcome: "repointed_back", records: [rec], proxied: false } }, { hostname: "quiet.example.com", dns: { outcome: "manual", reason: "not_requested", records: [], proxied: null } }] }], "5.6.7.8")!;
    expect(r.dns.map((d) => `${d.hostname}:${d.outcome}`)).toEqual(["web.example.com:points_at_target", "api.example.com:repointed_back"]);
    expect(r.dns[0]).toMatchObject({ records: [rec], early: true, repointed: false });
  });

  it("item 8: after the owner's undo the instructions come from the REVERSE moves and say which way they point", () => {
    const fwd = { type: "A" as const, name: "web.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: null, ttl: null };
    const back = { type: "A" as const, name: "web.example.com", oldValue: "5.6.7.8", newValue: "1.2.3.4", proxied: null, ttl: null };
    const report = { checks: [{ code: "dns_repointed" as const, itemRef: "a1", name: "web.example.com", ok: false, advisory: true }], warnings: [], actionRequired: true, dns: [{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: false, outcome: "manual" as const, records: [fwd] }] };
    const forward: MoveDomainsReport = { v: 1, updatedAt: T, domains: [{ hostname: "web.example.com", dns: { outcome: "manual", records: [fwd], proxied: null } }] };
    const reverse: MoveDomainsReport = { v: 1, updatedAt: T, domains: [{ hostname: "web.example.com", dns: { outcome: "manual", reason: "no_provider", records: [back], proxied: null } }] };
    const r = overlayDomains(report, [forward], "5.6.7.8", [reverse], true)!;
    expect(r.dns).toHaveLength(1);
    expect(r.dns[0]).toMatchObject({ hostname: "web.example.com", direction: "reverse", records: [back], targetIp: "1.2.3.4", repointed: false });
    expect(r.checks.some((c) => c.code === "dns_repointed")).toBe(false); // the stale forward failure is gone
    expect(JSON.stringify(r.dns)).not.toContain("5.6.7.8\",\"newValue\":\"5.6.7.8"); // no forward copy instructions survive
    // a reverse move that repointed the name is proven done
    const done = overlayDomains(report, [forward], "5.6.7.8", [{ v: 1, updatedAt: T, domains: [{ hostname: "web.example.com", dns: { outcome: "repointed", records: [back], proxied: null } }] }], true)!;
    expect(done.dns[0]).toMatchObject({ direction: "reverse", repointed: true });
    expect(done.actionRequired).toBeUndefined();
  });

  it("r2: after an undo, a name with NO reverse result is not shown as done (nor as a forward instruction): it is open work in the reverse direction", () => {
    const fwdRec = { type: "A" as const, name: "web.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: null, ttl: null };
    const report = { checks: [], warnings: [], dns: [{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: true, outcome: "repointed" as const, records: [fwdRec] }, { hostname: "api.example.com", targetIp: "5.6.7.8", repointed: false, outcome: "manual" as const, records: [{ ...fwdRec, name: "api.example.com" }] }] };
    const noneYet = overlayDomains(report, [], "5.6.7.8", [], true)!;
    expect(noneYet.dns.map((d) => [d.hostname, d.outcome, d.direction, d.repointed, d.records])).toEqual([["web.example.com", "review", "reverse", false, []], ["api.example.com", "review", "reverse", false, []]]);
    expect(noneYet.actionRequired).toBe(true);
    // one reverse result for one name: the other is still open
    const some = overlayDomains(report, [], "5.6.7.8", [{ v: 1, updatedAt: T, domains: [{ hostname: "web.example.com", dns: { outcome: "repointed_back", records: [], proxied: null } }] }], true)!;
    expect(some.dns.find((d) => d.hostname === "api.example.com")).toMatchObject({ outcome: "review", direction: "reverse" });
    expect(some.dns.find((d) => d.hostname === "web.example.com")).toMatchObject({ outcome: "repointed_back", repointed: true });
  });

  it("nothing to say, no report", () => {
    expect(overlayDomains(null, [null, { v: 1, updatedAt: T, domains: [] }], null)).toBeNull();
  });
});

describe("buildReport (end)", () => {
  it("is the same function", () => {
    expect(typeof buildReport).toBe("function");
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

describe("the temporary-address check of an app (row 72)", () => {
  const T = "2026-12-15T10:00:00.000Z";
  const withProbe = (probe: { address: string; status: number | null; ok: boolean; checkedAt: string } | null): ReportFacts =>
    facts({ apps: [{ id: "a1", name: "web", serverId: "s2", status: "RUNNING", wasRunning: true, hostnames: ["web.example.com"], domains: { v: 1, updatedAt: T, domains: [{ hostname: "web.example.com", ...(probe ? { probe } : {}) }] } }] });

  it("an app that answered through the new address has a green line with the HTTP status", () => {
    const c = buildReport(withProbe({ address: "5.6.7.8", status: 200, ok: true, checkedAt: T })).checks.find((x) => x.code === "temp_address");
    expect(c).toEqual({ code: "temp_address", itemRef: "a1", name: "web", ok: true, blocking: false, status: 200 });
  });

  it("one that did not shows as failed with its status (or none), but never fails the move: the data and the app are already on the target", () => {
    const bad = buildReport(withProbe({ address: "5.6.7.8", status: 502, ok: false, checkedAt: T }));
    expect(bad.checks.find((x) => x.code === "temp_address")).toMatchObject({ ok: false, blocking: false, status: 502 });
    expect(reportOk(bad)).toBe(true);
    expect(buildReport(withProbe({ address: "5.6.7.8", status: null, ok: false, checkedAt: T })).checks.find((x) => x.code === "temp_address")).toMatchObject({ ok: false, status: null });
  });

  it("no line when the app was never probed (a worker, a stopped app, an older move)", () => {
    expect(buildReport(withProbe(null)).checks.map((c) => c.code)).not.toContain("temp_address");
    expect(buildReport(facts()).checks.map((c) => c.code)).not.toContain("temp_address");
  });
});

describe("overlayDomains keeps the measured downtime", () => {
  it("the part taken fresh from the app moves does not drop the outage the move measured", () => {
    const downtime = { apps: [{ itemRef: "a1", name: "web", stoppedAt: "2026-12-15T10:00:05.000Z", servedAt: "2026-12-15T10:00:47.000Z", seconds: 42 }], totalSeconds: 42 };
    const r = overlayDomains({ checks: [], warnings: [], dns: [{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: true }], downtime }, [], "5.6.7.8")!;
    expect(r.downtime).toEqual(downtime);
  });
});
