import { entityKey } from "./entity-key";
import { renderEvent, type NotificationEvent, type RenderEnv } from "./event";
import type { RenderedMessage } from "./rendered-message";
import { NotifI18nService } from "./notif-i18n.service";
import { EVENT_TYPES } from "@tugra/shared";

// A real en translator — the en.json values equal the old hardcoded strings, so every assertion below
// (e.g. "Deploy failed — blog") holds unchanged while the strings now flow through i18n.
const env: RenderEnv = { webBaseUrl: "https://web.test", t: new NotifI18nService().forLocale("en") };
const render = (type: string, ctx: Record<string, unknown> = {}): RenderedMessage =>
  renderEvent({ type, teamId: "t1", ctx }, env);
const fieldVal = (m: RenderedMessage, label: string): string | undefined =>
  m.fields.find((f) => f.label === label)?.value;
const linkUrl = (m: RenderedMessage, label: string): string | undefined =>
  m.links.find((l) => l.label === label)?.url;

describe("renderEvent — typed per-event templates", () => {
  it("deploy_success: success level, no error field, both links", () => {
    const m = render("deploy_success", {
      appId: "app1", appName: "blog", url: "https://blog.example", projectName: "web",
      environmentName: "prod", durationMs: 42_000,
    });
    expect(m.level).toBe("success");
    expect(m.title).toBe("Deploy succeeded — blog");
    expect(m.summary).toBe("blog deployed successfully.");
    expect(m.critical).toBe(false);
    expect(m.event).toBe("deploy_success");
    expect(fieldVal(m, "Project")).toBe("web");
    expect(fieldVal(m, "Environment")).toBe("prod");
    expect(fieldVal(m, "Duration")).toBe("42s");
    expect(fieldVal(m, "Error")).toBeUndefined();
    expect(fieldVal(m, "Log")).toBeUndefined(); // empty logTail dropped
    expect(linkUrl(m, "Open app")).toBe("https://blog.example");
    expect(linkUrl(m, "View in Tugra")).toBe("https://web.test/apps/app1");
  });

  it("deploy_rolled_back: warning + not critical", () => {
    const m = render("deploy_rolled_back", { appName: "blog", appId: "app1" });
    expect(m.level).toBe("warning");
    expect(m.title).toBe("Deploy rolled back — blog");
    expect(m.critical).toBe(false);
  });

  it("deploy_failed: failure + critical", () => {
    const m = render("deploy_failed", { appName: "blog", appId: "app1" });
    expect(m.level).toBe("failure");
    expect(m.title).toBe("Deploy failed — blog");
    expect(m.summary).toBe("Deploy of blog failed.");
    expect(m.critical).toBe(true);
  });

  it("deploy notifications NEVER leak the raw deploy log (secrets stay in-app)", () => {
    // Regression guard: even if a firing site passes a logTail, no template field carries it.
    const secret = "DATABASE_URL=postgres://u:S3cret@db/app";
    for (const type of ["deploy_failed", "deploy_rolled_back", "deploy_success"]) {
      const m = render(type, { appName: "blog", appId: "app1", logTail: secret });
      expect(JSON.stringify(m)).not.toContain("S3cret");
      expect(fieldVal(m, "Error")).toBeUndefined();
      expect(fieldVal(m, "Log")).toBeUndefined();
    }
  });

  it("deploy: the commit (short id and its first line) and the branch, when the deploy came from git", () => {
    const m = render("deploy_success", { appName: "blog", appId: "app1", commitSha: "0123456789abcdef0123456789abcdef01234567", commitMessage: "fix: the login form", branch: "main" });
    expect(fieldVal(m, "Commit")).toBe("0123456 fix: the login form");
    expect(fieldVal(m, "Branch")).toBe("main");
    // a deploy that is not from git has neither
    const img = render("deploy_success", { appName: "blog", appId: "app1" });
    expect(fieldVal(img, "Commit")).toBeUndefined();
    expect(fieldVal(img, "Branch")).toBeUndefined();
    // a sha alone, and a message that is long, multi-line or not a string, stay short and on one line
    expect(fieldVal(render("deploy_failed", { appName: "a", commitSha: "abcdef1234" }), "Commit")).toBe("abcdef1");
    const long = fieldVal(render("deploy_failed", { appName: "a", commitSha: "abcdef1234", commitMessage: `${"x".repeat(300)}\nsecond line` }), "Commit")!;
    expect(long.length).toBeLessThanOrEqual(8 + 120);
    expect(long).not.toContain("second line");
    expect(fieldVal(render("deploy_failed", { appName: "a", commitSha: "not a sha!" }), "Commit")).toBeUndefined();
  });

  it("deploy: 3m 20s duration formatting; Duration dropped when 0", () => {
    expect(fieldVal(render("deploy_success", { appName: "a", durationMs: 200_000 }), "Duration")).toBe("3m 20s");
    expect(fieldVal(render("deploy_success", { appName: "a" }), "Duration")).toBeUndefined();
  });

  it("backup_failed: failure + critical, engine+version, S3 bucket, db link", () => {
    const m = render("backup_failed", {
      dbId: "db1", dbName: "shop", engine: "postgres", version: "16", destType: "S3",
      bucket: "my-bucket", errorTail: "pg_dump: connection refused",
    });
    expect(m.level).toBe("failure");
    expect(m.title).toBe("Backup failed — shop");
    expect(m.critical).toBe(true);
    expect(fieldVal(m, "Engine")).toBe("postgres 16");
    expect(fieldVal(m, "Destination")).toBe("S3");
    expect(fieldVal(m, "Bucket")).toBe("my-bucket");
    expect(fieldVal(m, "Error")).toBe("pg_dump: connection refused");
    expect(linkUrl(m, "Open database")).toBe("https://web.test/databases/db1");
  });

  it("backup_failed: LOCAL destination drops the bucket field", () => {
    const m = render("backup_failed", { dbName: "shop", destType: "LOCAL", bucket: "" });
    expect(fieldVal(m, "Destination")).toBe("LOCAL");
    expect(fieldVal(m, "Bucket")).toBeUndefined();
  });

  it("backup_restore_failed: failure + critical, exit code shown incl. 0", () => {
    const m = render("backup_restore_failed", { dbId: "db1", dbName: "shop", engine: "mysql", exitCode: 2, errorTail: "boom" });
    expect(m.level).toBe("failure");
    expect(m.title).toBe("Restore failed — shop");
    expect(m.critical).toBe(true);
    expect(fieldVal(m, "Exit code")).toBe("2");
    expect(render("backup_restore_failed", { dbName: "x", exitCode: 0 }).fields.find((f) => f.label === "Exit code")?.value).toBe("0");
  });

  it("verify_missing: failure + critical, last-verified + window, db link", () => {
    const m = render("verify_missing", { kind: "verify", dbId: "db1", dbName: "shop", engine: "postgres", version: "16", lastVerifiedAt: "2026-08-01T10:30:00.000Z", windowHours: "48" });
    expect(m.level).toBe("failure");
    expect(m.title).toBe("Restore-verify stalled — shop");
    expect(m.critical).toBe(true);
    expect(fieldVal(m, "Last verified")).toBe("2026-08-01 10:30 UTC");
    expect(fieldVal(m, "Alert window")).toBe("48h");
    expect(linkUrl(m, "Open database")).toBe("https://web.test/databases/db1");
  });

  it("verify_recovered: success, not critical, after-missing vs after-failed summary", () => {
    const miss = render("verify_recovered", { kind: "verify", dbId: "db1", dbName: "shop", reason: "missing" });
    expect(miss.level).toBe("success");
    expect(miss.title).toBe("Restore-verify recovered — shop");
    expect(miss.critical).toBeFalsy();
    expect(miss.summary).toContain("ran again");
    expect(render("verify_recovered", { dbName: "shop", reason: "failed" }).summary).toContain("succeeded again after a failure");
  });

  it("ssl_expiring: warning, days + formatted expiry, app link", () => {
    const m = render("ssl_expiring", {
      appId: "app1", appName: "blog", domain: "blog.io", days: 7,
      validTo: "2026-08-01T10:30:00.000Z", issuer: "Let's Encrypt",
    });
    expect(m.level).toBe("warning");
    expect(m.title).toBe("SSL certificate expiring — blog.io");
    expect(m.summary).toBe("The TLS certificate for blog.io expires in 7 day(s).");
    expect(m.critical).toBeFalsy();
    expect(fieldVal(m, "Expires in")).toBe("7 day(s)");
    expect(fieldVal(m, "Expiry")).toBe("2026-08-01 10:30 UTC");
    expect(fieldVal(m, "Issuer")).toBe("Let's Encrypt");
    expect(linkUrl(m, "Open app")).toBe("https://web.test/apps/app1");
  });

  it("image_update_available: info, short digests, app link, not critical", () => {
    const m = render("image_update_available", {
      appId: "app1", appName: "blog", image: "ghcr.io/o/blog:latest", projectName: "web", environmentName: "prod",
      deployedDigest: "sha256:" + "a".repeat(64), upstreamDigest: "sha256:" + "b".repeat(64),
    });
    expect(m.event).toBe("image_update_available");
    expect(m.level).toBe("info");
    expect(m.critical).toBeFalsy();
    expect(m.title).toBe("Image update available for blog");
    expect(m.summary).toBe("A newer image for ghcr.io/o/blog:latest is available upstream than the one deployed.");
    expect(fieldVal(m, "Deployed")).toBe("a".repeat(12));
    expect(fieldVal(m, "Upstream")).toBe("b".repeat(12));
    expect(fieldVal(m, "Project")).toBe("web");
    expect(fieldVal(m, "Environment")).toBe("prod");
    expect(linkUrl(m, "Open app")).toBe("https://web.test/apps/app1");
    expect(EVENT_TYPES).toContain("image_update_available");
  });

  it("token_expiring: warning, token name, settings link", () => {
    const m = render("token_expiring", { tokenName: "ci", days: 3, expiresAt: "2026-07-18T00:00:00.000Z" });
    expect(m.level).toBe("warning");
    expect(m.title).toBe("API token expiring — ci");
    expect(m.summary).toBe('API token "ci" expires in 3 day(s).');
    expect(fieldVal(m, "Token")).toBe("ci");
    expect(linkUrl(m, "Manage tokens")).toBe("https://web.test/settings");
  });

  it("server_offline: failure + critical, server link", () => {
    const m = render("server_offline", {
      serverId: "srv1", serverName: "node-1", hostname: "10.0.0.5",
      lastSeenAt: "2026-07-15T08:00:00.000Z", publicIp: "1.2.3.4",
    });
    expect(m.level).toBe("failure");
    expect(m.title).toBe("Server offline — node-1");
    expect(m.critical).toBe(true);
    expect(fieldVal(m, "Hostname")).toBe("10.0.0.5");
    expect(fieldVal(m, "Last seen")).toBe("2026-07-15 08:00 UTC");
    expect(linkUrl(m, "Open server")).toBe("https://web.test/servers/srv1");
  });

  it("hub_outage: critical, names the silent minutes or the failing check-ins", () => {
    const gap = render("hub_outage", { kind: "gap", minutes: "42" });
    expect(gap.level).toBe("failure");
    expect(gap.critical).toBe(true);
    expect(gap.summary).toContain("42 minutes");
    expect(fieldVal(gap, "Silent for")).toBe("42 min");
    const failing = render("hub_outage", { kind: "failing", failures: "3" });
    expect(failing.summary).toContain("cannot reach");
    expect(fieldVal(failing, "Failed check-ins")).toBe("3");
    expect(JSON.stringify(render("hub_outage", {}))).not.toContain("undefined");
  });

  it("monitor_down: failure + critical, target/response, monitor link", () => {
    const m = render("monitor_down", {
      monitorId: "mon1", monitorName: "api", target: "https://api.io/health",
      monitorType: "HTTP", resultMsg: "503 Service Unavailable", responseMs: 1200,
    });
    expect(m.level).toBe("failure");
    expect(m.title).toBe("Monitor down — api");
    expect(m.summary).toBe("api (https://api.io/health) is DOWN.");
    expect(m.critical).toBe(true);
    expect(fieldVal(m, "Target")).toBe("https://api.io/health");
    expect(fieldVal(m, "Response")).toBe("1200 ms");
    expect(fieldVal(m, "Detail")).toBe("503 Service Unavailable");
    expect(linkUrl(m, "View monitor")).toBe("https://web.test/monitors/mon1");
  });

  it("monitor_down: a Cloudflare 522 cause adds the likely-reason field", () => {
    const m = render("monitor_down", {
      monitorId: "mon1", monitorName: "site", target: "https://example.com", monitorType: "HTTP",
      resultMsg: "HTTP 522 (Cloudflare <-> origin)", cause: "cf:522",
    });
    expect(fieldVal(m, "Cloudflare <-> origin")).toContain("firewall blocks Cloudflare");
  });

  it("monitor_down: no cloudflare field for an ordinary failure", () => {
    const m = render("monitor_down", { monitorName: "site", target: "https://example.com", monitorType: "HTTP", resultMsg: "HTTP 503" });
    expect(fieldVal(m, "Cloudflare <-> origin")).toBeUndefined();
  });

  it("monitor_up: success, not critical, back UP summary", () => {
    const m = render("monitor_up", { monitorName: "api", target: "https://api.io", monitorType: "HTTP" });
    expect(m.level).toBe("success");
    expect(m.title).toBe("Monitor recovered — api");
    expect(m.summary).toBe("api (https://api.io) is back UP.");
    expect(m.critical).toBe(false);
    expect(fieldVal(m, "Response")).toBeUndefined(); // no responseMs → dropped
  });

  it("backup_success: success, not critical, size formatted, no error field", () => {
    const m = render("backup_success", {
      dbId: "db1", dbName: "shop", engine: "postgres", version: "16",
      destType: "S3", bucket: "my-bucket", region: "eu", sizeBytes: "1610612736",
    });
    expect(m.level).toBe("success");
    expect(m.title).toBe("Backup succeeded — shop");
    expect(m.critical).toBe(false);
    expect(fieldVal(m, "Engine")).toBe("postgres 16");
    expect(fieldVal(m, "Size")).toBe("1.5 GB");
    expect(fieldVal(m, "Error")).toBeUndefined();
    expect(linkUrl(m, "Open database")).toBe("https://web.test/databases/db1");
  });

  it("server_online: success, not critical, server link", () => {
    const m = render("server_online", { serverId: "srv1", serverName: "node-1", hostname: "10.0.0.5", publicIp: "1.2.3.4" });
    expect(m.level).toBe("success");
    expect(m.title).toBe("Server online — node-1");
    expect(m.critical).toBe(false);
    expect(fieldVal(m, "Hostname")).toBe("10.0.0.5");
    expect(fieldVal(m, "IP")).toBe("1.2.3.4");
    expect(linkUrl(m, "Open server")).toBe("https://web.test/servers/srv1");
  });

  it("swarm_degraded: failure + critical, nodesReady field, cluster link", () => {
    const m = render("swarm_degraded", { clusterId: "c1", clusterName: "prod", readyCount: 2, joinedCount: 3 });
    expect(m.level).toBe("failure");
    expect(m.title).toBe("Swarm degraded — prod");
    expect(m.critical).toBe(true);
    expect(fieldVal(m, "Nodes ready")).toBe("2/3");
    expect(linkUrl(m, "Open cluster")).toBe("https://web.test/clusters/c1");
  });

  it("volume_backup_success: success, aggregate size, failed-volumes field dropped", () => {
    const m = render("volume_backup_success", {
      appId: "app1", appName: "blog", volumes: "2", destType: "S3", bucket: "b", sizeBytes: "1048576", failedVolumes: "",
    });
    expect(m.level).toBe("success");
    expect(m.title).toBe("Volume backup succeeded — blog");
    expect(m.critical).toBe(false);
    expect(fieldVal(m, "Volumes")).toBe("2");
    expect(fieldVal(m, "Size")).toBe("1 MB");
    expect(fieldVal(m, "Failed volumes")).toBeUndefined();
    expect(linkUrl(m, "Open app")).toBe("https://web.test/apps/app1");
  });

  it("volume_backup_failed: failure + critical, size dropped, failed-volumes listed", () => {
    const m = render("volume_backup_failed", {
      appId: "app1", appName: "blog", volumes: "2", destType: "LOCAL", bucket: "", sizeBytes: "", failedVolumes: "data",
    });
    expect(m.level).toBe("failure");
    expect(m.critical).toBe(true);
    expect(fieldVal(m, "Size")).toBeUndefined();
    expect(fieldVal(m, "Failed volumes")).toBe("data");
    expect(m.fields.some((f) => f.label.startsWith("App stopped for the copy"))).toBe(false);
    const down = render("volume_backup_failed", { appId: "app1", appName: "blog", volumes: "1", failedVolumes: "", notStarted: "data" });
    expect(down.fields.find((f) => f.label.startsWith("App stopped for the copy"))?.value).toBe("data");
  });

  it("scheduled_task_success: success, exit code 0, output dropped", () => {
    const m = render("scheduled_task_success", { taskName: "migrate", appId: "app1", appName: "blog", exitCode: 0, outputTail: "" });
    expect(m.level).toBe("success");
    expect(m.title).toBe("Scheduled task succeeded — migrate");
    expect(m.summary).toBe("Scheduled task migrate on blog completed.");
    expect(m.critical).toBe(false);
    expect(fieldVal(m, "App")).toBe("blog");
    expect(fieldVal(m, "Exit code")).toBe("0");
    expect(fieldVal(m, "Output")).toBeUndefined();
    expect(linkUrl(m, "Open app")).toBe("https://web.test/apps/app1");
  });

  it("scheduled_task_failed: failure + critical, exit code shown, raw output NEVER rendered", () => {
    const m = render("scheduled_task_failed", { taskName: "migrate", appId: "app1", appName: "blog", exitCode: 1, outputTail: "boom" });
    expect(m.level).toBe("failure");
    expect(m.critical).toBe(true);
    expect(fieldVal(m, "Exit code")).toBe("1");
    expect(fieldVal(m, "Output")).toBeUndefined(); // template drops output — arbitrary command may print secrets
  });

  it("scheduled_task NEVER leaks raw command output (secrets stay in-app; inspect via the deep-link)", () => {
    const secret = "DATABASE_URL=postgres://u:S3cret@db/app";
    for (const type of ["scheduled_task_success", "scheduled_task_failed"]) {
      const m = render(type, { taskName: "t", appId: "app1", appName: "blog", exitCode: 1, outputTail: secret });
      expect(JSON.stringify(m)).not.toContain("S3cret");
      expect(fieldVal(m, "Output")).toBeUndefined();
      expect(linkUrl(m, "Open app")).toBe("https://web.test/apps/app1");
    }
  });

  it("docker_cleanup_success: success, reclaimed shown, never critical", () => {
    const m = render("docker_cleanup_success", { serverId: "srv1", serverName: "node-1", reclaimed: "1.2GB", errorTail: "" });
    expect(m.level).toBe("success");
    expect(m.title).toBe("Cleanup succeeded — node-1");
    expect(m.critical).toBe(false);
    expect(fieldVal(m, "Reclaimed")).toBe("1.2GB");
    expect(fieldVal(m, "Error")).toBeUndefined();
    expect(linkUrl(m, "Open server")).toBe("https://web.test/servers/srv1");
  });

  it("docker_cleanup_failed: failure level but NOT critical (maintenance), error shown", () => {
    const m = render("docker_cleanup_failed", { serverId: "srv1", serverName: "node-1", reclaimed: "", errorTail: "disk error" });
    expect(m.level).toBe("failure");
    expect(m.critical).toBe(false);
    expect(fieldVal(m, "Reclaimed")).toBeUndefined();
    expect(fieldVal(m, "Error")).toBe("disk error");
  });

  it("unknown event id → generic template (info fallback, title = event id)", () => {
    const m = render("totally_unknown", {});
    expect(m.event).toBe("totally_unknown");
    expect(m.level).toBe("info");
    expect(m.title).toBe("totally_unknown");
    expect(m.summary).toBe("totally_unknown");
    expect(m.fields).toEqual([]);
    expect(m.links).toEqual([]);
  });

  it("generic reads title/summary/level/fields/url from ctx", () => {
    const m = render("custom_thing", {
      title: "Custom", summary: "Something happened", level: "warning", critical: true,
      fields: [{ label: "Kind", value: "widget", inline: true }, { label: "empty", value: "" }],
      url: "https://x.io",
    });
    expect(m.title).toBe("Custom");
    expect(m.level).toBe("warning");
    expect(m.critical).toBe(true);
    expect(m.fields).toEqual([{ label: "Kind", value: "widget", inline: true }]); // empty value dropped
    expect(linkUrl(m, "Open")).toBe("https://x.io");
  });

  it("a deploy at the gate: a warning that leads to the deployment, with the reason in words", () => {
    const waiting = render("deploy_waiting", { appName: "shop", appId: "a1", deploymentId: "d1", commitSha: "abcdef1234" });
    expect(waiting).toMatchObject({ level: "warning", critical: false, title: "Waiting for approval — shop" });
    expect(linkUrl(waiting, "View in Tugra")).toBe("https://web.test/apps/a1/deployments/d1");
    expect(fieldVal(waiting, "Reason")).toBeUndefined();
    const stopped = render("deploy_stopped", { appName: "shop", appId: "a1", deploymentId: "d1", reason: "tests_failed" });
    expect(fieldVal(stopped, "Reason")).toBe("the tests of this commit failed");
    expect(fieldVal(render("deploy_stopped", { reason: "something else" }), "Reason")).toBeUndefined();
  });

  it("empty ctx never yields the string 'undefined' and drops empty fields", () => {
    for (const type of [
      "deploy_success", "deploy_failed", "deploy_rolled_back", "backup_failed", "backup_success",
      "backup_missing", "backup_recovered", "verify_missing", "verify_recovered",
      "backup_restore_failed", "ssl_expiring", "token_expiring", "server_offline", "server_online", "swarm_degraded", "server_reboot_verified", "server_reboot_degraded", "server_reboot_failed",
      "volume_backup_success", "volume_backup_failed", "scheduled_task_success", "scheduled_task_failed",
      "docker_cleanup_success", "docker_cleanup_failed", "monitor_up", "monitor_down", "image_update_available",
      "error_new", "error_returned", "error_rising", "error_resolved",
    ]) {
      const m = render(type, {});
      const blob = JSON.stringify(m);
      expect(blob).not.toContain("undefined");
      for (const f of m.fields) expect(f.value).not.toBe("");
      expect(typeof m.timestamp).toBe("string");
      expect(m.event).toBe(type);
    }
  });

  describe("server reboot events", () => {
    const ctx = { serverId: "srv1", serverName: "prod-1", containersOk: 11, containersExpected: 12, domainsOk: 4, domainsExpected: 5, problems: "db, app.example.com", problemCount: 2 };

    it("server_reboot_verified: success, not critical, counts in the summary, server link", () => {
      const m = render("server_reboot_verified", { ...ctx, containersOk: 12, domainsOk: 5, problems: "", problemCount: 0 });
      expect(m.level).toBe("success");
      expect(m.critical).toBe(false);
      expect(m.title).toBe("Reboot verified — prod-1");
      expect(m.summary).toContain("12 of 12 containers running, 5 of 5 domains answering");
      expect(fieldVal(m, "Containers back")).toBe("12/12");
      expect(fieldVal(m, "Domains answering")).toBe("5/5");
      expect(m.fields.some((f) => f.label.startsWith("Not back"))).toBe(false);
      expect(linkUrl(m, "Open server")).toBe("https://web.test/servers/srv1");
    });

    it("server_reboot_degraded: warning, names what did not come back", () => {
      const m = render("server_reboot_degraded", { ...ctx, rebootRequired: "yes" });
      expect(m.level).toBe("warning");
      expect(m.critical).toBe(false);
      expect(m.title).toBe("Reboot finished with problems — prod-1");
      expect(m.summary).toContain("11 of 12 containers running, 4 of 5 domains answering");
      expect(fieldVal(m, "Not back (2)")).toBe("db, app.example.com");
      expect(fieldVal(m, "Reboot required")).toBe("the server still asks for a reboot");
    });

    it("server_reboot_failed: failure + critical, the reason in words, no counts that were never verified", () => {
      const m = render("server_reboot_failed", { serverId: "srv1", serverName: "prod-1", reason: "agent_never_returned" });
      expect(m.level).toBe("failure");
      expect(m.critical).toBe(true);
      expect(m.summary).toContain("the server's agent did not come back in time");
      expect(fieldVal(m, "Reason")).toBe("the server's agent did not come back in time");
      expect(fieldVal(m, "Containers back")).toBeUndefined();
      expect(JSON.stringify(m)).not.toContain("undefined");
    });
  });

  describe("errors of apps", () => {
    const ctx = { errorGroupId: "g1", errorTitle: "TypeError", culprit: "total (cart.js)", sourceName: "shop", errorKind: "error", release: "1.2" };

    it("a new one: where and since which release, a warning, and a crash is critical", () => {
      const m = render("error_new", ctx);
      expect(m).toMatchObject({ level: "warning", critical: false, title: "New error — shop", summary: "TypeError happened in shop for the first time.", group: "error:g1" });
      expect([fieldVal(m, "Kind"), fieldVal(m, "Where"), fieldVal(m, "Release")]).toEqual(["Error", "total (cart.js)", "1.2"]);
      expect(linkUrl(m, "Open the error")).toBe("https://web.test/errors/g1");
      expect(render("error_new", { ...ctx, errorKind: "crash" })).toMatchObject({ level: "failure", critical: true });
    });

    it("its end closes what each of the alerts opened", () => {
      const groups = ["error_new", "error_returned", "error_rising", "error_resolved"].map((t) => render(t, ctx).group);
      expect(new Set(groups)).toEqual(new Set(["error:g1"]));
      expect(render("error_resolved", ctx)).toMatchObject({ level: "success", critical: false, title: "Error resolved — shop" });
      expect(render("error_resolved", { ...ctx, how: "ignored" }).title).toBe("Error ignored — shop");
    });

    it("one that happens more often says how often, and one nobody took says for how long", () => {
      const m = render("error_rising", { ...ctx, inADay: 120, usual: 9.6, unacknowledgedMin: 30 });
      expect([fieldVal(m, "In one day"), fieldVal(m, "Usual in a day"), fieldVal(m, "Nobody has taken it for")]).toEqual(["120", "10", "30 min"]);
    });

    it("many at once are one message that leads to the list", () => {
      const m = render("error_new", { errorSourceId: "s1", many: 12, errorTitles: "TypeError\nRangeError", sourceName: "shop", errorKind: "error" });
      expect(m.title).toBe("12 new errors — shop");
      expect(fieldVal(m, "Among them")).toBe("TypeError\nRangeError");
      expect(linkUrl(m, "Open the errors")).toBe("https://web.test/errors?source=s1");
      // an incident tool closes it with this key; two such messages are about different errors, so none is a repeat of the other
      expect([m.group, render("error_resolved", { errorSourceId: "s1", many: 12, sourceName: "shop" }).group]).toEqual(["error:source:s1", "error:source:s1"]);
      expect(entityKey({ errorSourceId: "s1" })).toBe("");
    });

    it("calls nobody by what the name of an error holds, and has a word for one without a name", () => {
      expect(render("error_new", { ...ctx, errorTitle: "@everyone <!channel>" }).summary).not.toMatch(/@everyone|<!channel/);
      expect(render("error_new", { ...ctx, errorTitle: "@**all** @_**all** <https://example.com|here> [here](https://example.com)" }).summary).not.toMatch(/@_?\*\*|<https|\]\(/);
      expect(render("error_new", { ...ctx, errorTitle: "" }).summary).toBe("An error without a name happened in shop for the first time.");
    });
  });

  it("clamps an over-long value to ≤1000 chars ending in an ellipsis", () => {
    const m = render("backup_failed", { dbName: "shop", errorTail: "x".repeat(5000) });
    const err = fieldVal(m, "Error")!;
    expect(err.length).toBeLessThanOrEqual(1000);
    expect(err.endsWith("…")).toBe(true);
  });

  it("critical matrix: exactly the outage events are critical", () => {
    // docker_cleanup_failed is deliberately NOT critical (maintenance, self-heals next cycle); the two new
    // critical events are volume_backup_failed and scheduled_task_failed (real failed operations).
    const critical = new Set([
      "deploy_failed", "backup_failed", "backup_restore_failed", "server_offline", "monitor_down",
      "volume_backup_failed", "scheduled_task_failed", "swarm_degraded", "backup_missing", "verify_missing", "server_reboot_failed",
    ]);
    const all = [
      "deploy_success", "deploy_failed", "deploy_rolled_back", "backup_failed", "backup_success",
      "backup_missing", "backup_recovered", "verify_missing", "verify_recovered",
      "backup_restore_failed", "ssl_expiring", "token_expiring", "server_offline", "server_online", "swarm_degraded", "server_reboot_verified", "server_reboot_degraded", "server_reboot_failed",
      "volume_backup_success", "volume_backup_failed", "scheduled_task_success", "scheduled_task_failed",
      "docker_cleanup_success", "docker_cleanup_failed", "monitor_up", "monitor_down", "image_update_available",
      "error_new", "error_returned", "error_rising", "error_resolved",
    ];
    for (const type of all) {
      expect(!!render(type, {}).critical).toBe(critical.has(type));
    }
  });

  it("drops deep-links when the resource id is missing (no dangling /apps/)", () => {
    const m = render("deploy_success", { appName: "a" }); // no appId, no url
    expect(m.links).toEqual([]);
  });

  it("container_crashed: failure + critical, app deep-link, exit code + restarts", () => {
    const m = render("container_crashed", { label: "Shop", serverName: "box", kind: "app", resourceId: "app1", serverId: "s1", exitCode: 1, restartDelta: 3 });
    expect(m.event).toBe("container_crashed");
    expect(m.level).toBe("failure");
    expect(m.critical).toBe(true);
    expect(m.title).toBe("Container crashed — Shop");
    expect(fieldVal(m, "Exit code")).toBe("1");
    expect(fieldVal(m, "Restarts")).toBe("3");
    expect(linkUrl(m, "Open app")).toBe("https://web.test/apps/app1");
  });

  it("container_oom: OOM exit label + server deep-link fallback for a foreign container", () => {
    const m = render("container_oom", { label: "redis", serverName: "box", kind: "other", serverId: "s1", exitCode: 137, restartDelta: 1 });
    expect(m.title).toBe("Container out of memory — redis");
    expect(fieldVal(m, "Exit code")).toBe("OOM");
    expect(linkUrl(m, "Open server")).toBe("https://web.test/servers/s1");
  });

  it("container_unhealthy: warning (not critical), Status=Unhealthy, app deep-link", () => {
    const m = render("container_unhealthy", { label: "Shop", serverName: "box", kind: "app", resourceId: "app1", serverId: "s1", health: "unhealthy" });
    expect(m.event).toBe("container_unhealthy");
    expect(m.level).toBe("warning");
    expect(m.critical).toBe(false);
    expect(m.title).toBe("Container unhealthy — Shop");
    expect(fieldVal(m, "Status")).toBe("Unhealthy");
    expect(linkUrl(m, "Open app")).toBe("https://web.test/apps/app1");
  });

  it("container_mem_pressure: warning (not critical), Memory usage field, db deep-link", () => {
    const m = render("container_mem_pressure", { label: "shop · db", serverName: "box", kind: "db", resourceId: "db1", serverId: "s1", memPct: 96, limitMb: 512 });
    expect(m.event).toBe("container_mem_pressure");
    expect(m.level).toBe("warning");
    expect(m.critical).toBe(false);
    expect(m.title).toBe("Container nearing its memory limit — shop · db");
    expect(fieldVal(m, "Memory")).toBe("96% of 512 MB");
    expect(linkUrl(m, "Open database")).toBe("https://web.test/databases/db1");
  });
});

describe("renderEvent — backup health (backup_missing / backup_recovered)", () => {
  it("backup_missing (database): failure + critical, last-success + window, db link", () => {
    const m = render("backup_missing", {
      kind: "database", dbId: "db1", dbName: "shop", engine: "POSTGRES", version: "16",
      lastSuccessAt: "2026-11-04T10:00:00.000Z", windowHours: "48",
    });
    expect(m.level).toBe("failure");
    expect(m.critical).toBe(true);
    expect(m.title).toBe("No recent backup — shop");
    expect(m.summary).toContain("48 hours");
    expect(fieldVal(m, "Last successful backup")).toBe("2026-11-04 10:00 UTC");
    expect(fieldVal(m, "Alert window")).toBe("48h");
    expect(linkUrl(m, "Open database")).toBe("https://web.test/databases/db1");
  });

  it("backup_missing (volume): app wording + app link; never-succeeded shows 'Never'", () => {
    const m = render("backup_missing", { kind: "volume", appId: "app1", appName: "blog", lastSuccessAt: "", windowHours: "24" });
    expect(m.title).toBe("No recent volume backup — blog");
    expect(fieldVal(m, "Last successful backup")).toBe("Never");
    expect(linkUrl(m, "Open app")).toBe("https://web.test/apps/app1");
  });

  it("backup_missing (per-volume policy): names the volume; an app-wide alert has no Volume line", () => {
    const m = render("backup_missing", { kind: "volume", appId: "app1", appName: "blog", volumeName: "media", lastSuccessAt: "", windowHours: "6" });
    expect(fieldVal(m, "Volume")).toBe("media");
    const plain = render("backup_missing", { kind: "volume", appId: "app1", appName: "blog", lastSuccessAt: "", windowHours: "24" });
    expect(fieldVal(plain, "Volume")).toBeUndefined();
  });

  it("a failure that will be tried again says when; a recovery on a retry says it was retried", () => {
    const failed = render("backup_failed", { dbId: "db1", dbName: "shop", errorTail: "boom", retryInMin: 10 });
    expect(failed.fields).toContainEqual({ label: "Next try", value: "Automatically, in 10 min", inline: true });
    expect(render("backup_failed", { dbId: "db1", dbName: "shop", errorTail: "boom" }).fields.map((f) => f.label)).not.toContain("Next try");
    const back = render("backup_recovered", { kind: "database", dbId: "db1", dbName: "shop", reason: "failed", retried: 1 });
    expect(back.summary).toBe("A backup of shop failed, was tried again automatically and succeeded.");
  });

  it("backup_recovered: success + not critical; wording follows the reason", () => {
    const failed = render("backup_recovered", { kind: "database", dbId: "db1", dbName: "shop", reason: "failed" });
    expect(failed.level).toBe("success");
    expect(failed.critical).toBe(false);
    expect(failed.title).toBe("Backups recovered — shop");
    expect(failed.summary).toContain("after a failure");
    const missing = render("backup_recovered", { kind: "volume", appId: "app1", appName: "blog", reason: "missing" });
    expect(missing.title).toBe("Volume backups recovered — blog");
    expect(missing.summary).toContain("no successful backup");
    expect(linkUrl(missing, "Open app")).toBe("https://web.test/apps/app1");
  });

  it("both are subscribable event ids", () => {
    const { EVENT_TYPES } = jest.requireActual("@tugra/shared") as { EVENT_TYPES: readonly string[] };
    expect(EVENT_TYPES).toContain("backup_missing");
    expect(EVENT_TYPES).toContain("backup_recovered");
  });
});

describe("renderEvent — fleet rollout events", () => {
  const ctx = { rolloutId: "r1abcdef", name: "release 42", wave: 2, waves: 4, passed: 3, failed: 1, total: 12, reason: "wave_failed" };
  it("rollout_halted: warning, reason text + wave field + rollout link", () => {
    const m = render("rollout_halted", ctx);
    expect(m.level).toBe("warning");
    expect(m.critical).toBe(true); // a system halt needs a human…
    expect(render("rollout_halted", { ...ctx, reason: "manual" }).critical).toBe(false); // …an operator's own halt does not
    expect(m.title).toBe("Rollout halted — release 42");
    expect(m.summary).toBe("The fleet rollout release 42 halted in wave 2 of 4: a wave had more failures than allowed.");
    expect(fieldVal(m, "Wave")).toBe("2/4");
    expect(fieldVal(m, "Failed")).toBe("1");
    expect(linkUrl(m, "Open rollout")).toBe("https://web.test/rollouts/r1abcdef");
  });
  it("rollout_completed / rolled_back: success; rollback_failed: failure + critical; unnamed rollouts fall back to the id prefix", () => {
    expect(render("rollout_completed", { ...ctx, reason: "" }).summary).toBe("The fleet rollout release 42 reached all 4 waves; 3 of 12 apps are on the new version.");
    const rb = render("rollout_rolled_back", { ...ctx, reverted: 5, skipped: 2 });
    expect(rb.level).toBe("success");
    expect(rb.summary).toBe("The fleet rollback of release 42 reverted 5 app(s) to their previous version; 2 left untouched (never moved, or deployed again since).");
    expect(fieldVal(rb, "Reverted")).toBe("5");
    expect(fieldVal(rb, "Untouched")).toBe("2");
    const f = render("rollout_rollback_failed", { ...ctx, name: "" });
    expect(f.level).toBe("failure");
    expect(f.critical).toBe(true);
    expect(f.title).toBe("Rollout rollback FAILED — r1abcd");
  });
  it("all four are subscribable event ids", () => {
    const { EVENT_TYPES } = jest.requireActual("@tugra/shared") as { EVENT_TYPES: readonly string[] };
    for (const e of ["rollout_halted", "rollout_completed", "rollout_rolled_back", "rollout_rollback_failed"]) expect(EVENT_TYPES).toContain(e);
  });
});

describe("renderEvent — app move events", () => {
  const ctx = { appId: "capp1", appName: "blog", sourceName: "alpha", targetName: "beta", archiveUntil: "2026-11-22T10:00:00.000Z" };

  it("app_move_completed: success, names both servers, keeps the archive date, not critical, app link", () => {
    const m = render("app_move_completed", ctx);
    expect(m.event).toBe("app_move_completed");
    expect(m.level).toBe("success");
    expect(m.critical).toBeFalsy();
    expect(m.title).toBe("App moved — blog");
    expect(m.summary).toBe("blog now runs on beta. The stopped copy of its data on alpha is kept until 2026-11-22.");
    expect(fieldVal(m, "From")).toBe("alpha");
    expect(fieldVal(m, "To")).toBe("beta");
    expect(fieldVal(m, "Old copy kept until")).toBe("2026-11-22");
    expect(fieldVal(m, "Reason")).toBeUndefined();
    expect(linkUrl(m, "Open app")).toBe("https://web.test/apps/capp1");
  });

  it("app_move_completed with no archive (retain 0) says nothing about a kept copy", () => {
    const m = render("app_move_completed", { ...ctx, archiveUntil: "" });
    expect(m.summary).toBe("blog now runs on beta.");
    expect(fieldVal(m, "Old copy kept until")).toBeUndefined();
  });

  it("app_move_rolled_back: warning (not critical), translated reason, says the app runs on the old server again", () => {
    const m = render("app_move_rolled_back", { ...ctx, reason: "sha_mismatch" });
    expect(m.level).toBe("warning");
    expect(m.critical).toBeFalsy();
    expect(m.title).toBe("App move rolled back — blog");
    expect(m.summary).toBe("Moving blog to beta did not finish: a transferred part failed its checksum. blog is running on alpha again.");
    expect(fieldVal(m, "Reason")).toBe("a transferred part failed its checksum");
  });

  it("app_move_failed: failure + CRITICAL with the exact next step", () => {
    const m = render("app_move_failed", { ...ctx, reason: "source_restart_failed" });
    expect(m.level).toBe("failure");
    expect(m.critical).toBe(true);
    expect(m.title).toBe("App move FAILED — blog");
    expect(m.summary).toContain("could not be brought back up on alpha");
    expect(m.summary).toContain("Next step:");
    expect(fieldVal(m, "Reason")).toBe("the app could not be restarted on the old server");
  });

  it("every failure reason code has a translation (no raw key ever reaches a channel)", () => {
    const { APP_MOVE_FAILURE_REASONS } = jest.requireActual("@tugra/shared") as { APP_MOVE_FAILURE_REASONS: readonly string[] };
    for (const code of APP_MOVE_FAILURE_REASONS) {
      const text = render("app_move_rolled_back", { ...ctx, reason: code }).summary;
      expect(text).not.toContain("appMove.reason");
      expect(text.length).toBeGreaterThan(30);
    }
  });

  it("never carries relay paths, keys or script output; empty ctx never prints 'undefined'", () => {
    const m = render("app_move_failed", { ...ctx, reason: "transfer_failed", logTail: "curl https://hub/api/v1/agent-vx/t/AAAA?sig=SECRET", signedPath: "/api/v1/agent-vx/t/x" });
    expect(JSON.stringify(m)).not.toMatch(/agent-vx|SECRET|sig=/);
    for (const type of ["app_move_completed", "app_move_rolled_back", "app_move_failed"]) {
      const blob = JSON.stringify(render(type, {}));
      expect(blob).not.toContain("undefined");
    }
  });

  it("the three are subscribable event ids", () => {
    const { EVENT_TYPES } = jest.requireActual("@tugra/shared") as { EVENT_TYPES: readonly string[] };
    for (const e of ["app_move_completed", "app_move_rolled_back", "app_move_failed"]) expect(EVENT_TYPES).toContain(e);
  });
});

describe("move_archive_expiring — the safety copy of a move is removed soon", () => {
  const ctx = { kind: "app", appId: "app1", name: "blog", archiveUntil: "2026-12-20T10:00:00.000Z", hours: 20 };

  it("is a subscribable warning that names the move, the date, the time left and links to the app", () => {
    expect(EVENT_TYPES).toContain("move_archive_expiring");
    const m = render("move_archive_expiring", ctx);
    expect(m.event).toBe("move_archive_expiring");
    expect(m.level).toBe("warning");
    expect(m.critical).toBeFalsy();
    expect(m.title).toBe("Safety copy of blog expires soon");
    expect(m.summary).toContain("2026-12-20");
    expect(m.summary).toContain("Nothing is removed before that");
    expect(fieldVal(m, "Time left")).toBe("about 20 h");
    expect(linkUrl(m, "Open the app")).toBe("https://web.test/apps/app1");
  });

  it("a project move links to the project; an empty ctx never prints 'undefined' or a raw key", () => {
    const m = render("move_archive_expiring", { kind: "project", projectId: "p1", name: "shop", archiveUntil: "2026-12-20T10:00:00.000Z", hours: 40 });
    expect(fieldVal(m, "Kind")).toBe("Project move");
    expect(linkUrl(m, "Open the project")).toBe("https://web.test/projects/p1");
    const blob = JSON.stringify(render("move_archive_expiring", {}));
    expect(blob).not.toContain("undefined");
    expect(blob).not.toContain("moveArchive.");
  });
});

