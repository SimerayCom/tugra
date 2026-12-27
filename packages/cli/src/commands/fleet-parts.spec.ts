import { ApiError, type FleetAppRow, type FleetJobShape, type FleetServerRow, type RebootStatusShape, type RebootViewShape, type RolloutShape } from "../client";
import { confirmed, type Asker } from "./confirm";
import type { Clock } from "./deploy-wait";
import { bytes, formatPreview, jobExit, jobPrinter, reportJobs, resultText, unseen } from "./fleet-jobs";
import { plain } from "../output";
import { formatRollout, formatRolloutPlan, parseSteps, rolloutExit } from "./fleet-rollout";
import { planReboots, planRestarts, rebootOne, restartOne, roundExit, runRound, type Outcome } from "./fleet-round";
import { filterApps, pickApps, pickDue, pickServers, rebootDue } from "./fleet-select";

const server = (id: string, over: Partial<FleetServerRow> = {}): FleetServerRow => ({ id, name: `srv-${id}`, status: "ONLINE", teamId: "t1", canOps: true, ...over });
const app = (id: string, over: Partial<FleetAppRow> = {}): FleetAppRow => ({ id, name: `app-${id}`, status: "RUNNING", teamId: "t1", serverId: "a", tags: [], ...over });
/** A clock that moves five seconds per sleep. */
const clock = (): Clock => {
  let t = 0;
  return { now: () => t, sleep: async () => void (t += 5_000) };
};
const quiet = () => {
  const out = { text: "", err: "" };
  jest.spyOn(process.stdout, "write").mockImplementation((s) => ((out.text += String(s)), true));
  jest.spyOn(process.stderr, "write").mockImplementation((s) => ((out.err += String(s)), true));
  return out;
};
afterEach(() => jest.restoreAllMocks());

describe("choosing servers", () => {
  const rows = [server("a"), server("b", { status: "OFFLINE" }), server("c", { bulkProtected: true }), server("d", { canOps: false }), server("e", { teamId: "t2" })];

  it("never takes every server unless asked to", () => {
    expect(() => pickServers(rows, [], {})).toThrow("--all");
    expect(() => pickServers(rows, ["a"], { all: true })).toThrow("not both");
  });
  it("--all leaves out what it cannot work on and says why", () => {
    const { picked, left } = pickServers(rows, [], { all: true, touches: "unless-alone" });
    expect(picked.map((s) => s.id)).toEqual(["a", "e"]);
    expect(left).toEqual([{ name: "srv-b", why: "offline" }, { name: "srv-c", why: "protected from fleet-wide operations" }, { name: "srv-d", why: "you may not operate it" }]);
    expect(pickServers(rows, [], { all: true }).picked.map((s) => s.id)).toEqual(["a", "c", "e"]); // a look changes nothing
    expect(pickServers(rows, [], { all: true, team: "t2" }).picked.map((s) => s.id)).toEqual(["e"]);
  });
  it("a protected server is only worked on when it is the only one named", () => {
    expect(pickServers(rows, ["c"], { touches: "unless-alone" }).picked.map((s) => s.id)).toEqual(["c"]);
    expect(pickServers(rows, ["a", "c"], { touches: "unless-alone" })).toMatchObject({ picked: [{ id: "a" }], left: [{ name: "srv-c" }] });
    expect(() => pickServers(rows, ["c"], { touches: "never-protected" })).toThrow("srv-c (protected from fleet-wide operations)"); // the hub would skip it
  });
  it("takes an id or a name, once, and refuses a name that two servers have", () => {
    expect(pickServers(rows, ["a", "srv-a"], {}).picked).toHaveLength(1);
    expect(() => pickServers(rows, ["nope"], {})).toThrow('no server with the id or name "nope"');
    expect(() => pickServers([...rows, server("f", { name: "srv-a" })], ["srv-a"], {})).toThrow("use an id: a, f");
  });
  it("refuses an empty choice and one that is too large", () => {
    expect(() => pickServers([rows[1]], [], { all: true })).toThrow("srv-b (offline)");
    expect(() => pickServers(Array.from({ length: 101 }, (_, i) => server(`x${i}`)), [], { all: true })).toThrow("101 servers are too many");
  });
});

describe("who needs a reboot", () => {
  const now = Date.parse("2026-01-02T00:00:00Z");
  const checked = (over: object = {}) => ({ checkedAt: "2026-01-01T12:00:00Z", count: 0, security: 0, reboot: true, error: null, ...over });
  const rows = [
    server("a", { patchCheck: checked(), uptimeSeconds: 90 * 86400 }),
    server("b", { patchCheck: checked(), uptimeSeconds: 600 }), // the round before this one rebooted it
    server("c", { patchCheck: checked({ error: "check_failed" }) }),
    server("d", { patchCheck: checked({ reboot: false }) }),
    server("e", { patchCheck: null }),
    server("f", { patchCheck: checked(), teamId: "t2" }),
  ];
  it("is not one that was rebooted since the check, and not one whose later check failed", () => {
    expect(rows.map((s) => rebootDue(s, now))).toEqual(["due", "rebooted since", "not known", "no", "not known", "due"]);
    const { due, left } = pickDue(rows, "t1", now);
    expect(due.map((s) => s.id)).toEqual(["a"]);
    expect(left).toEqual([{ name: "srv-b", why: "rebooted since the last check" }, { name: "srv-c", why: "its last update check failed" }]);
  });
});

describe("choosing apps", () => {
  const servers = [server("a"), server("b")];
  const apps = [app("1", { tags: ["prod"], domain: "shop.example.org" }), app("2", { serverId: "b", status: "STOPPED" }), app("3", { clusterId: "k", teamId: "t2" })];
  const ids = (f: Parameters<typeof filterApps>[2]) => filterApps(apps, servers, f).map((a) => a.id);

  it("each filter narrows, and together they narrow further", () => {
    expect(ids({})).toEqual(["1", "2", "3"]);
    expect(ids({ server: "srv-b" })).toEqual(["2"]);
    expect(ids({ status: "stopped" })).toEqual(["2"]);
    expect(ids({ tag: "Prod" })).toEqual(["1"]);
    expect(ids({ cluster: "k" })).toEqual(["3"]);
    expect(ids({ team: "t1", server: "a" })).toEqual(["1"]);
    expect(ids({ search: "SHOP" })).toEqual(["1"]);
    expect(() => ids({ status: "up" })).toThrow("--status must be one of");
    expect(() => ids({ server: "nope" })).toThrow("no server");
  });
  it("a command that acts wants names, a filter or --all", () => {
    expect(() => pickApps(apps, servers, [], {})).toThrow("--all");
    expect(() => pickApps(apps, servers, ["1"], { tag: "prod" })).toThrow("not both");
    expect(() => pickApps(apps, servers, [], { tag: "none" })).toThrow("no app matches");
    expect(pickApps(apps, servers, ["3", "app-1"], {}).picked.map((a) => a.id)).toEqual(["3", "1"]); // the order of a rollout's waves
    expect(pickApps(apps, servers, [], { all: true }).picked).toHaveLength(3);
  });
  it("apps on a protected server are left out and named, unless the app or the server was named", () => {
    const shielded = [server("a"), server("b", { bulkProtected: true })];
    const pick = (refs: string[], f: Parameters<typeof pickApps>[3]) => pickApps(apps, shielded, refs, f);
    expect(pick([], { all: true })).toMatchObject({ picked: [{ id: "1" }, { id: "3" }], left: [{ name: "app-2" }] });
    expect(pick(["2"], {}).picked).toHaveLength(1);
    expect(pick([], { server: "srv-b" }).picked).toHaveLength(1);
    expect(() => pick([], { status: "stopped" })).toThrow("protected from fleet-wide operations; name the app or its server: app-2");
  });
  it("says that a token cannot see clusters instead of finding nothing", () => {
    expect(() => filterApps([app("1")], [], { cluster: "k" })).toThrow("--cluster cannot be used");
    expect(filterApps([app("1", { clusterId: null })], servers, { cluster: "k" })).toEqual([]);
  });
});

describe("asking first", () => {
  const tty = process.stdout.isTTY;
  beforeEach(() => void (process.stdout.isTTY = false));
  afterEach(() => void (process.stdout.isTTY = tty));
  const asker = (answer: string, interactive = true): Asker => ({ interactive, ask: async () => answer });

  it("goes on only with a yes, and says what will happen either way", async () => {
    const out = quiet();
    await confirmed(["the plan"], {}, asker("YES"));
    await confirmed(["the plan"], { yes: true }, asker("", false));
    await expect(confirmed(["the plan"], {}, asker("y"))).rejects.toThrow("nothing was started");
    await expect(confirmed(["the plan"], {}, asker(""))).rejects.toThrow("nothing was started");
    await expect(confirmed(["the plan"], {}, asker("yes", false))).rejects.toThrow("--yes");
    // two without a question (--yes, no terminal); three were asked while the output is not a terminal, so they see it beside the question
    expect(out).toEqual({ text: "the plan\n".repeat(2), err: "the plan\n".repeat(3) });
  });
  it("with --json the plan does not mix into the output", async () => {
    const out = quiet();
    await confirmed(["the plan"], { yes: true, json: true });
    expect(out).toEqual({ text: "", err: "the plan\n" });
  });
});

const job = (over: Partial<FleetJobShape> = {}): FleetJobShape => ({ id: "j1", kind: "cleanup", createdAt: "2026-01-01T00:00:00Z", total: 1, done: 0, failed: 0, skipped: [], items: [{ serverId: "a", state: "pending" }], ...over });
const nameOf = (id: string) => `srv-${id}`;

describe("following a job", () => {
  it("shows each line a server prints once, also when the hub sends only the end of a long log", () => {
    expect(unseen("one\ntwo\n", "one\ntwo\nthree\n")).toBe("three\n");
    expect(unseen("one\ntwo\n", "two\nthree\n")).toBe("three\n");
    expect(unseen("one\n", "seven\neight\n")).toBe("seven\neight\n");
    const said: string[] = [];
    const print = jobPrinter(nameOf, (l) => said.push(l));
    print(job());
    print(job({ items: [{ serverId: "a", state: "running", log: "Deleted: x\nDele" }] }));
    print(job({ items: [{ serverId: "a", state: "running", log: "Deleted: x\nDeleted: y\n" }] }));
    print(job({ items: [{ serverId: "a", state: "done", log: "Deleted: x\nDeleted: y\nTotal", result: { reclaimed: "1.2GB" } }] }));
    expect(said).toEqual(["srv-a: started", "  Deleted: x", "  Deleted: y", "  Total", "srv-a: done, freed 1.2GB"]);
  });
  it("a server cannot steer the terminal with what it prints", () => {
    expect(plain("\u001b[31mred\u001b[0m\u001b]0;title\u0007 ok\r\nnext\u0007\u009b2J")).toBe("red ok\nnext2J");
  });
  it("says each outcome in words", () => {
    const t = (kind: string, result: unknown, state: "done" | "failed" = "done") => resultText(kind, { serverId: "a", state, result });
    expect(t("server-scan", { containers: 4 })).toBe("4 containers");
    expect(t("cleanup", { reclaimed: "0B" })).toBe("nothing to free");
    expect(t("patch-check", { online: true, updates: { count: 5, securityCount: 2, rebootRequired: true } })).toBe("5 updates (2 security), needs a reboot");
    expect(t("patch-check", { online: true, updates: { count: 0, checkFailed: true } })).toBe("the updates could not be read");
    expect(t("patch-check", { online: true, updates: { count: 0, supported: false } })).toContain("not supported");
    expect(t("patch-check", { online: true, updates: { count: 0, supported: true } })).toBe("up to date");
    expect(t("patch-check", { online: false }, "failed")).toBe("the server's agent is offline");
    expect(t("patch-apply", { online: true, exitCode: 100, servicesDown: ["nginx"] }, "failed")).toBe("the package manager ended with 100, STILL DOWN: nginx");
    expect(t("cleanup", { error: "no space" }, "failed")).toBe("no space");
  });
  it("a result the hub left out is said to be left out, not read as an empty one", () => {
    for (const kind of ["cleanup", "patch-check", "patch-apply", "server-scan"]) {
      expect(resultText(kind, { serverId: "a", state: "done", withheld: true })).toMatch(/^result not shown: /);
    }
    expect(resultText("cleanup", { serverId: "a", state: "running", withheld: true })).toBe("");
  });
  it("is a success only when every server asked for is done", () => {
    const end = { finishedAt: "x", done: 1 };
    expect(jobExit(job(end))).toBe(0);
    expect(jobExit(job())).toBe(2);
    expect(jobExit(job({ ...end, failed: 1 }))).toBe(1);
    expect(jobExit(job({ ...end, haltedReason: "x" }))).toBe(1);
    expect(jobExit(job({ ...end, skipped: ["b"] }))).toBe(1);
    const check = (updates: unknown) => jobExit(job({ ...end, kind: "patch-check", items: [{ serverId: "a", state: "done", result: { online: true, updates } }] }));
    expect([{ count: 0, supported: true }, { count: 0, supported: false }, { count: 0, supported: true, checkFailed: true }].map(check)).toEqual([0, 1, 1]);
  });
  it("names servers in the reason a staged run stopped", async () => {
    const out = quiet();
    const j = job({ kind: "patch-apply", finishedAt: "x", total: 2, done: 1, haltedReason: "health check failed after the update: a: agent not back", items: [{ serverId: "a", state: "done", result: { online: true, exitCode: 0 } }, { serverId: "b", state: "halted" }] });
    expect(await reportJobs({ getFleetJob: jest.fn() }, [j], nameOf, { wait: true, timeoutMs: 1 }, clock())).toBe(1);
    expect(out.text).toContain("srv-b: not started\n");
    expect(out.text).toContain("stopped: health check failed after the update: srv-a: agent not back\n");
  });
  it("without --wait it only says how to follow it; a job that started is not a failure", async () => {
    const out = quiet();
    const getFleetJob = jest.fn();
    expect(await reportJobs({ getFleetJob }, [job()], nameOf, { timeoutMs: 1 }, clock())).toBe(0);
    expect(getFleetJob).not.toHaveBeenCalled();
    expect(out.text).toContain("tugra fleet job j1 --wait");
  });
  it("a hub that stays away, and a wait whose time is up, are not known: neither done nor failed", async () => {
    const out = quiet();
    const away = async () => { throw new ApiError(0, "away"); };
    expect(await reportJobs({ getFleetJob: away }, [job(), job({ id: "j2" })], nameOf, { wait: true, timeoutMs: 3_600_000 }, clock())).toBe(2);
    expect(out.err.match(/not known/g)).toHaveLength(1);
    const get = jest.fn(async () => job());
    expect(await reportJobs({ getFleetJob: get }, [job(), job({ id: "j2" })], nameOf, { wait: true, timeoutMs: 20_000 }, clock())).toBe(2);
    expect(get).toHaveBeenCalledTimes(4); // one time limit for all of them
  });
  it("a cleanup says that volumes take their data with them", () => {
    expect(bytes(999)).toBe("999 B");
    expect(bytes(1_234_000_000)).toBe("1.2 GB");
    expect(formatPreview("s", { totalBytes: 5e9, cacheKeepGb: 10, journalKeepMb: 500, items: [{ kind: "buildCache", count: null, bytes: 5e9 }, { kind: "volumes", count: 2, bytes: null }] })).toEqual([
      "s: about 5.0 GB",
      "  build cache (keeps 10 GB), 5.0 GB",
      "  UNUSED VOLUMES, with the data in them: 2, size not known",
    ]);
  });
});

describe("a round from this terminal", () => {
  const items = ["a", "b", "c"].map((id) => ({ id, name: nameOf(id) }));
  const round = async (ends: Outcome["state"][], stop = { asked: false }, stopAt = -1) => {
    const ran: string[] = [];
    const lines = await runRound(items, async (id) => {
      if (ran.push(id) - 1 === stopAt) stop.asked = true;
      return { state: ends[ran.length - 1], detail: "" };
    }, stop, () => undefined);
    return { ran, states: lines.map((l) => l.state), exit: roundExit(lines) };
  };
  it("ends at the first that is not fine and names the rest", async () => {
    expect(await round(["done", "done", "done"])).toEqual({ ran: ["a", "b", "c"], states: ["done", "done", "done"], exit: 0 });
    expect(await round(["done", "failed"])).toEqual({ ran: ["a", "b"], states: ["done", "failed", "not_started"], exit: 1 });
    expect(await round(["unknown"])).toEqual({ ran: ["a"], states: ["unknown", "not_started", "not_started"], exit: 2 });
  });
  it("a person can end it: the one that runs is seen through, no other starts", async () => {
    expect(await round(["done"], { asked: false }, 0)).toEqual({ ran: ["a"], states: ["done", "not_started", "not_started"], exit: 2 });
  });

  it("a restart cut off on the way is not known; a refusal is a failure", async () => {
    const end = (e?: Error) => restartOne({ restartApp: async () => { if (e) throw e; return {}; } }, "1");
    expect((await end()).state).toBe("done");
    expect(await Promise.all([0, 500, 502, 504, 524].map(async (s) => (await end(new ApiError(s, ""))).state))).toEqual(Array(5).fill("unknown"));
    expect(await end(new ApiError(503, "agent offline"))).toEqual({ state: "failed", detail: "agent offline" });
  });
  it("restarts running apps only: a stopped one stays stopped", () => {
    const { apps, plan } = planRestarts([app("1"), app("2", { status: "STOPPED" })], nameOf);
    expect(apps.map((a) => a.id)).toEqual(["1"]);
    expect(plan).toContain("left out, not running: app-2");
    expect(() => planRestarts([app("2", { status: "STOPPED" })], nameOf)).toThrow("none of these apps is running");
  });

  const preview = (over = {}) => ({ containers: 3, domains: 2, hostsHub: false, agentOnline: true, ...over });
  it("the hub's own server goes last, and an offline one ends it before anything starts", () => {
    const { order, plan } = planReboots([{ server: server("a"), preview: preview({ hostsHub: true }) }, { server: server("b"), preview: preview() }]);
    expect(order.map((s) => s.id)).toEqual(["b", "a"]);
    expect(plan[1]).toBe("  srv-b: 3 containers, 2 domains");
    expect(plan[2]).toContain("the panel is away");
    expect(() => planReboots([{ server: server("a"), preview: preview({ agentOnline: false }) }])).toThrow("srv-a");
  });

  const view = (over: Partial<RebootViewShape>): RebootViewShape => ({ id: "r1", mode: "now", state: "STARTING", result: null, scheduledAt: null, startedAt: null, agentBackAt: null, verifiedAt: null, snapshot: null, report: null, ...over });
  const reboot = async (answers: (RebootStatusShape | Error)[], timeoutMs = 3_600_000) => {
    const said: string[] = [];
    const requestServerReboot = jest.fn(async () => view({}));
    const next = async () => { const a = answers.length > 1 ? answers.shift()! : answers[0]; if (a instanceof Error) throw a; return a; };
    const end = await rebootOne({ requestServerReboot, getServerReboot: next }, "a", "srv-a", timeoutMs, (l) => said.push(l), clock());
    expect(requestServerReboot).toHaveBeenCalledWith("a", { mode: "now", confirmName: "srv-a" });
    return { ...end, said };
  };
  const old = view({ id: "r0", state: "DONE", result: "ok" });
  it("waits for this reboot's own check, through a hub that goes away meanwhile", async () => {
    const end = await reboot([{ active: view({ state: "REBOOTING" }), last: old }, new ApiError(0, "away"), { active: view({ state: "VERIFYING" }), last: old }, { active: null, last: view({ state: "DONE", result: "ok" }) }]);
    expect(end).toMatchObject({ state: "done", said: ["  starting", "  rebooting", "  verifying"] });
  });
  it("a check that found something missing is not done, and no check is not known", async () => {
    expect(await reboot([{ active: null, last: view({ state: "DONE", result: "degraded" }) }])).toMatchObject({ state: "failed", detail: "the check after the reboot says degraded" });
    expect(await reboot([{ active: view({}), last: old }], 20_000)).toMatchObject({ state: "unknown" });
  });
});

describe("a rollout", () => {
  const rollout = (status: RolloutShape["status"], succeeded = 2): RolloutShape => ({
    id: "o1", name: null, status, haltReason: null, currentWave: 0, waveCount: 1, waveSizes: [2], bakeUntil: null, createdAt: "", finishedAt: null,
    summary: { total: 2, pending: 0, deploying: 0, succeeded, failed: 2 - succeeded, skipped: 0, cancelled: 0 }, targets: [],
  });
  it("is a success only when every app has what was asked for", () => {
    expect((["COMPLETED", "HALTED", "ROLLED_BACK", "ROLLBACK_FAILED", "CANCELLED", "RUNNING", "ROLLING_BACK"] as const).map((s) => rolloutExit(rollout(s)))).toEqual([0, 1, 1, 1, 2, 2, 2]);
    expect(rolloutExit(rollout("COMPLETED", 1))).toBe(1); // it went on past a failure it was allowed
    expect(rolloutExit(rollout("ROLLED_BACK"), "ROLLED_BACK")).toBe(0);
    expect(rolloutExit(rollout("COMPLETED"), "ROLLED_BACK")).toBe(1);
  });
  it("a rollback that left an app on a newer deploy is not a success, and tells how many are back", () => {
    const t = (status: string, outcome: string) => ({ appId: outcome, label: outcome, wave: 0, status, outcome, detail: null });
    const r = { ...rollout("ROLLED_BACK", 0), targets: [t("ROLLED_BACK", "reverted"), t("SKIPPED", "superseded")] };
    expect(rolloutExit(r, "ROLLED_BACK")).toBe(1);
    expect(rolloutExit({ ...r, targets: [t("FAILED", "interrupted")] }, "ROLLED_BACK")).toBe(1);
    expect(rolloutExit({ ...r, targets: [t("ROLLED_BACK", "reverted"), t("FAILED", "rejected_safe")] }, "ROLLED_BACK")).toBe(0);
    expect(formatRollout(r)[0]).toContain("1 of 2 back on the version before");
  });
  it("the plan names each wave and why an app cannot join", () => {
    const t = (name: string, wave: number | null, blocked: string | null = null, warnings: string[] = []) => ({ appId: name, name, serverId: "a", wave, blocked, warnings });
    expect(formatRolloutPlan({ waveSizes: [1, 1], blocked: 1, targets: [t("x", 0, null, ["auto_deploy_on"]), t("y", 1), t("z", null, "swarm_unsupported")] })).toEqual([
      "Deploy 2 apps again from their current source, in 2 waves. The next wave starts only when the one before is healthy:",
      "  wave 1: x",
      "  wave 2: y",
      "note: x, a push can deploy it in between",
      "cannot join: z, it runs on a swarm, which a rollout cannot follow",
    ]);
  });
  it("takes growing percentages up to 100", () => {
    expect(parseSteps("10,50,100")).toEqual([10, 50, 100]);
    for (const v of ["", "50", "50,50,100", "100,50", "a,100", "0,100"]) expect(() => parseSteps(v)).toThrow("--steps");
  });
});
