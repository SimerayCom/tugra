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

  it("a repoint the owner asked for that FAILED fails the report: the move is not completed quietly", () => {
    const r = withDomains([dom({ dns: { outcome: "failed", reason: "provider_error", records: [], proxied: null } })]);
    expect(reportOk(r)).toBe(false);
    expect(r.checks.filter((c) => !c.ok).map((c) => `${c.code}:${c.name}`)).toEqual(["dns_repointed:web.example.com"]);
    // a failure when the owner did not ask for DNS to follow is not this move's failure
    expect(reportOk(withDomains([dom({ dns: { outcome: "failed", reason: "provider_error", records: [], proxied: null } })], { repointDns: false }))).toBe(true);
    // a name left to the owner (manual) never fails the report
    expect(reportOk(withDomains([dom({ dns: { outcome: "manual", reason: "points_elsewhere", records: [], proxied: null } })]))).toBe(true);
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

  it("nothing to say, no report", () => {
    expect(overlayDomains(null, [null, { v: 1, updatedAt: T, domains: [] }], null)).toBeNull();
  });
});

describe("buildReport (end)", () => {
  it("is the same function", () => {
    expect(typeof buildReport).toBe("function");
  });
});
