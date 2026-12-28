import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { setProfile } from "../config";
import { register } from "./fleet";

const servers = [
  { id: "a", name: "web", status: "ONLINE", teamId: "t1", canOps: true, agentVersion: "1.0.0", patchCheck: { checkedAt: "2026-01-01", count: 3, security: 1, reboot: true, error: null } },
  { id: "b", name: "db", status: "OFFLINE", teamId: "t1", canOps: true, agentVersion: "0.9.0", patchCheck: null },
];
const apps = [
  { id: "1", name: "shop", status: "RUNNING", teamId: "t1", serverId: "a", tags: ["prod"], domain: "shop.example.org", envVars: "not shown" },
  { id: "2", name: "blog", status: "STOPPED", teamId: "t1", serverId: "a", tags: [] },
];
const agents = { current: "1.0.0", total: 2, outdated: 1, outdatedServerIds: ["b"], autoUpdate: false, held: [], hubBehind: false };
const done = (kind: string, serverId = "a", result: unknown = {}) => ({ id: `j-${serverId}`, kind, createdAt: "2026-01-01", finishedAt: "2026-01-01", total: 1, done: 1, failed: 0, skipped: [], items: [{ serverId, state: "done", result }] });
const preview = { totalBytes: 2e9, cacheKeepGb: 10, journalKeepMb: 500, items: [{ kind: "images", count: 4, bytes: 2e9 }] };
const plan = { waveSizes: [1], blocked: 0, targets: [{ appId: "1", name: "shop", serverId: "a", wave: 0, blocked: null, warnings: [] }] };
const rollout = { id: "o1", name: null, status: "COMPLETED", haltReason: null, currentWave: 0, waveCount: 1, waveSizes: [1], bakeUntil: null, createdAt: "", finishedAt: "", summary: { total: 1, pending: 0, deploying: 0, succeeded: 1, failed: 0, skipped: 0, cancelled: 0 }, targets: [] };
type Answer = unknown | { status: number; body: unknown };

describe("tugra fleet", () => {
  let dir: string;
  let out: string;
  let err: string;
  const origFetch = globalThis.fetch;
  const tty = process.stdin.isTTY;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tugra-cli-"));
    process.env.XDG_CONFIG_HOME = dir;
    process.stdin.isTTY = false;
    setProfile("default", { hub: "https://h", token: "tugra_pat_x" });
    out = err = "";
    jest.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
    jest.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.XDG_CONFIG_HOME;
    process.stdin.isTTY = tty;
    globalThis.fetch = origFetch;
    process.exitCode = undefined;
    jest.restoreAllMocks();
  });

  /** A hub that answers these routes; what was asked that is not a plain read is returned. */
  function hub(routes: Record<string, Answer> = {}) {
    const acts: string[] = [];
    const all: Record<string, Answer> = { "GET /servers": servers, "GET /apps": apps, "GET /clusters": [], "GET /fleet/agent-update/status": agents, "GET /fleet/jobs": [], "GET /rollouts": [], ...routes };
    globalThis.fetch = (async (url: string, init: { method: string; body?: string }) => {
      const key = `${init.method} ${url.replace("https://h/api/v1", "")}`;
      if (init.method !== "GET") acts.push(init.body ? `${key} ${init.body}` : key);
      const a = all[key] as { status?: unknown; body?: unknown } | undefined;
      if (a === undefined) return new Response(JSON.stringify({ message: `no route ${key}` }), { status: 404 });
      const own = typeof a.status === "number";
      return new Response(JSON.stringify(own ? a.body : a), { status: own ? (a.status as number) : 200 });
    }) as unknown as typeof fetch;
    return acts;
  }
  const run = (...args: string[]) => {
    const p = new Command();
    register(p);
    return p.parseAsync(["node", "tugra", "fleet", ...args]);
  };

  it("status sums up what there is, and says what it could not read", async () => {
    hub({ "GET /rollouts": { status: 403, body: { message: "no" } }, "GET /fleet/jobs": [{ id: "j", kind: "server-scan", createdAt: "", total: 2, done: 1, failed: 0 }] });
    await run("status");
    expect(out.split("\n")).toEqual([
      "servers: 2 (1 online, 1 OFFLINE)",
      "apps: 2 (1 running, 1 stopped)",
      "agents: 1 older than the hub (1.0.0)",
      "OS updates: 1 servers have some, 1 of them for security, 1 need a reboot, 1 not known",
      "running: scan j, 1 of 2",
      "not readable: rollouts (no)",
      "",
    ]);
    out = "";
    await run("status", "--json");
    expect(JSON.parse(out)).toMatchObject({ servers: { total: 2, offline: 1 }, rollouts: null, unavailable: [{ part: "rollouts", error: "no" }] });
  });
  it("status fails when neither servers nor apps can be read", async () => {
    const no = { status: 401, body: { message: "invalid or expired api token" } };
    hub({ "GET /servers": no, "GET /apps": no });
    await expect(run("status")).rejects.toThrow("invalid or expired api token");
  });

  it("apps: filters, and prints a fixed set of fields", async () => {
    hub();
    await run("apps", "--tag", "prod", "--json");
    expect(JSON.parse(out)).toEqual([{ id: "1", name: "shop", status: "RUNNING", serverId: "a", server: "web", clusterId: null, domain: "shop.example.org", tags: ["prod"], imageUpdate: false }]);
  });
  it("apps: a token for one project lists them without the servers' names", async () => {
    hub({ "GET /servers": { status: 403, body: { message: "x", code: "project_token_not_allowed" } } });
    await run("apps", "--server", "a", "--json");
    expect(JSON.parse(out)).toHaveLength(2);
    expect(JSON.parse(out)[0].server).toBe("a");
  });
  it("versions: a server that was never checked is not shown as up to date", async () => {
    hub();
    await run("versions");
    expect(out).toMatch(/web .*1\.0\.0 .* 3 +1 +yes/);
    expect(out).toMatch(/db .*0\.9\.0 +outdated .*not checked/);
  });

  it("an agent the hub did not compare is not shown as up to date", async () => {
    hub({ "GET /fleet/agent-update/status": { ...agents, total: 0, outdated: 0, outdatedServerIds: [] } });
    await run("versions", "--outdated", "--json");
    expect(JSON.parse(out).servers.map((s: { name: string; agentState: string }) => [s.name, s.agentState])).toEqual([["web", ""], ["db", "another version"]]);
    out = "";
    await run("status");
    expect(out).toContain("agents: none known to be older than the hub, 1 not known (1.0.0)");
  });
  it("an empty filter (a variable that was never set) is refused and never means everything", async () => {
    const acts = hub({ "POST /apps/1/restart": {}, "POST /rollouts/plan": plan });
    for (const f of ["--server", "--cluster", "--status", "--tag", "--team", "--search"]) {
      await expect(run("restart", f, "", "--yes")).rejects.toThrow(`${f} is empty`);
      await expect(run("rollout", "start", f, " ", "--yes")).rejects.toThrow(`${f} is empty`);
    }
    for (const c of ["scan", "check", "cleanup", "patch", "reboot"]) await expect(run(c, "--all", "--team", "", "--yes")).rejects.toThrow("--team is empty");
    expect(acts).toEqual([]);
  });

  it("scan starts at once, because it changes nothing, and names what it left out", async () => {
    const acts = hub({ "POST /fleet/scan/start": done("server-scan", "a", { containers: 5 }) });
    await run("scan", "--all", "--wait");
    expect(acts).toEqual(['POST /fleet/scan/start {"serverIds":["a"]}']);
    expect(out).toContain("left out: db (offline)\nweb: done, 5 containers\n");
    expect(process.exitCode).toBe(0);
  });

  it("cleanup shows what goes, and without a yes nothing is removed", async () => {
    const acts = hub({ "POST /servers/a/cleanup/preview": preview, "POST /fleet/cleanup/start": done("cleanup", "a", { reclaimed: "2GB" }) });
    await expect(run("cleanup", "web")).rejects.toThrow("--yes");
    expect(out).toContain("cannot be brought back");
    expect(out).toContain("  unused image layers: 4, 2.0 GB");
    await run("cleanup", "web", "--dry-run", "--yes");
    expect(acts).toEqual(["POST /servers/a/cleanup/preview", "POST /servers/a/cleanup/preview"]);
    err = "";
    await run("cleanup", "--all", "--dry-run", "--json");
    expect(err).toBe("left out: db (offline)\n");
    acts.pop();
    await run("cleanup", "web", "--yes", "--wait", "--json");
    expect(acts.slice(3)).toEqual(['POST /fleet/cleanup/start {"serverId":"a"}']);
    expect(process.exitCode).toBe(0);
  });
  it("cleanup names the volumes that go and starts only that preview", async () => {
    const at = "2026-12-28T10:00:00.000Z";
    const name = "a".repeat(64);
    const acts = hub({ "POST /servers/a/cleanup/preview": { ...preview, preparedAt: at, volumes: { state: "listed", total: 1, candidates: [{ name, createdAt: "2026-12-20T10:00:00Z" }] } }, "POST /fleet/cleanup/start": done("cleanup", "a", { reclaimed: "0B", volumes: { removed: 1, left: 0 } }) });
    await run("cleanup", "web", "--yes", "--wait");
    expect(out).toContain(name);
    expect(acts).toContain(`POST /fleet/cleanup/start {"serverId":"a","preparedAt":"${at}"}`);
  });

  it("cleanup: a server that could not be looked at is not cleaned up, and the end is not a success", async () => {
    const acts = hub({ "POST /servers/a/cleanup/preview": preview, "POST /servers/b/cleanup/preview": { status: 503, body: { message: "agent offline" } }, "POST /fleet/cleanup/start": done("cleanup") });
    await run("cleanup", "web", "db", "--yes", "--wait");
    expect(acts.filter((a) => a.includes("/start"))).toEqual(['POST /fleet/cleanup/start {"serverId":"a"}']);
    expect(out).toContain("db: left out, it could not be looked at: agent offline");
    expect(process.exitCode).toBe(1);
  });

  it("patch leaves Docker alone unless told otherwise, and says what --engine does first", async () => {
    const acts = hub({ "POST /fleet/updates/apply/start": done("patch-apply", "a", { online: true, exitCode: 0 }) });
    await expect(run("patch", "web", "--engine")).rejects.toThrow("--yes");
    expect(out).toContain("  web: 3 updates (1 security), 1 running apps");
    expect(out).toContain("Docker restarts");
    expect(acts).toEqual([]);
    await run("patch", "web", "--yes");
    await run("patch", "web", "--yes", "--engine");
    expect(acts).toEqual(['POST /fleet/updates/apply/start {"serverIds":["a"],"scope":"except-engine"}', 'POST /fleet/updates/apply/start {"serverIds":["a"],"scope":"all"}']);
  });
  it("a token without the scope is told which one it needs", async () => {
    hub({ "POST /fleet/updates/apply/start": { status: 403, body: { message: "insufficient token scope", requiredScopes: ["deploy"], missingScopes: ["deploy"] } } });
    await expect(run("patch", "web", "--yes")).rejects.toThrow(/insufficient token scope: this needs deploy, which your token does not have.*API tokens/);
  });

  it("reboot shows what goes down and reboots nothing without a yes", async () => {
    const acts = hub({ "GET /servers/a/reboot/preview": { containers: 7, domains: 2, hostsHub: false, agentOnline: true } });
    await expect(run("reboot", "--needed")).rejects.toThrow("--yes");
    expect(out).toContain("  web: 7 containers, 2 domains");
    expect(acts).toEqual([]);
  });
  it("reboot --needed does not take down again what was rebooted since the check", async () => {
    const acts = hub({ "GET /servers": [{ ...servers[0], uptimeSeconds: 60 }] });
    await run("reboot", "--needed", "--yes");
    expect(out).toBe("left out: web (rebooted since the last check)\nno server is known to need a reboot\n");
    expect(acts).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });
  it("reboot follows the server to its check", async () => {
    const view = { id: "r1", mode: "now", state: "DONE", result: "ok" };
    const acts = hub({ "GET /servers/a/reboot/preview": { containers: 7, domains: 2, hostsHub: false, agentOnline: true }, "POST /servers/a/reboot": { ...view, state: "STARTING", result: null }, "GET /servers/a/reboot": { active: null, last: view } });
    jest.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void) => (setImmediate(f), 0)) as never);
    await run("reboot", "web", "--yes", "--json");
    expect(acts).toEqual(['POST /servers/a/reboot {"mode":"now","confirmName":"web"}']);
    expect(JSON.parse(out)).toEqual([{ id: "a", name: "web", state: "done", detail: "" }]);
    expect(process.exitCode).toBe(0);
  });
  it("restart takes the running apps a filter finds", async () => {
    const acts = hub({ "POST /apps/1/restart": {} });
    await run("restart", "--server", "web", "--yes");
    expect(acts).toEqual(["POST /apps/1/restart"]);
    expect(out).toContain("left out, not running: blog");
    expect(process.exitCode).toBe(0);
  });

  it("a rollout shows its waves, and starts only with a yes", async () => {
    const acts = hub({ "POST /rollouts/plan": plan, "POST /rollouts": rollout });
    await expect(run("rollout", "start", "shop")).rejects.toThrow("--yes");
    expect(out).toContain("  wave 1: shop");
    await run("rollout", "start", "shop", "--canary", "0", "--yes", "--wait");
    expect(acts.slice(1)).toEqual(['POST /rollouts/plan {"appIds":["1"],"config":{"canary":0}}', 'POST /rollouts {"appIds":["1"],"config":{"canary":0}}']);
    expect(process.exitCode).toBe(0);
  });
  it("a rollout with an app that cannot join starts nothing; --skip-blocked plans again without it", async () => {
    const blocked = { ...plan, blocked: 1, targets: [...plan.targets, { appId: "2", name: "blog", serverId: "a", wave: null, blocked: "ungated", warnings: [] }] };
    let acts = hub({ "POST /rollouts/plan": blocked });
    await expect(run("rollout", "start", "shop", "blog", "--yes")).rejects.toThrow("1 of 2 apps cannot join, so nothing was started (--skip-blocked");
    expect(acts).toHaveLength(1);
    acts = hub({ "POST /rollouts/plan": blocked });
    await run("rollout", "plan", "shop", "blog", "--skip-blocked", "--json");
    expect(acts.map((a) => JSON.parse(a.slice(a.indexOf("{"))).appIds)).toEqual([["1", "2"], ["1"]]);
  });
  it("halt acts at once; ending or going back asks first", async () => {
    const acts = hub({ "GET /rollouts/o1": { ...rollout, status: "RUNNING" }, "POST /rollouts/o1/halt": { ...rollout, status: "HALTED", haltReason: "manual" }, "POST /rollouts/o1/cancel": { ...rollout, status: "CANCELLED" } });
    await run("rollout", "halt", "o1");
    expect(out).toContain("halted: a person halted it");
    for (const a of ["cancel", "rollback", "resume"]) await expect(run("rollout", a, "o1")).rejects.toThrow("--yes");
    expect(acts).toEqual(["POST /rollouts/o1/halt"]);
    await run("rollout", "cancel", "o1", "--yes");
    expect(acts).toHaveLength(2);
  });
});
