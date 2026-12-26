import { Logger } from "@nestjs/common";
import { StackConvergeService, isBehind, CONVERGE_RECORD_KEY, CONVERGE_PASS_KEY, HELPER_LEASE_S, leaseTokenOf } from "./stack-converge.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { AuditService } from "../audit/audit.service";
import type { RedisService } from "../redis/redis.service";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import type { LatestEntryResult, UpdateService } from "./update.service";
import { UPDATE_HALF_STATE_KEY, UPDATE_LOCK_KEY, UPDATE_STATUS_KEY } from "./updater.service";
import { UPDATE_SCOPE_KEY } from "./update-status";
import { WATCHER_KEY } from "./stack-converge.service";
import { BACKOFF_MS, MAX_ATTEMPTS, VERIFY_AFTER_MS, VERIFY_WINDOW_MS } from "./updater-converge-state";

const U = "a".repeat(64);
const A_AMD = "b".repeat(64);
const A_ARM = "d".repeat(64);
const H = "c".repeat(64);
const OWN = "0.1.0-beta.20";
const HID = "e".repeat(64);

const savedVersion = process.env.TUGRA_VERSION;
const T0 = Date.parse("2026-12-08T10:00:00Z");
const at = (ms: number) => jest.setSystemTime(T0 + ms);
beforeEach(() => {
  process.env.TUGRA_VERSION = OWN;
  jest.useFakeTimers({ now: T0 });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  if (savedVersion === undefined) delete process.env.TUGRA_VERSION;
  else process.env.TUGRA_VERSION = savedVersion;
});

/** A Redis with the lease/CAS operations and key expiry on the (fake) clock; two service instances can share one. */
class FakeRedis {
  readonly data = new Map<string, { v: string; exp: number | null }>();
  ttlOf = (k: string): number | null => {
    const e = this.data.get(k);
    return e && e.exp !== null ? Math.round((e.exp - Date.now()) / 1000) : null;
  };
  private live(k: string) {
    const e = this.data.get(k);
    if (e && e.exp !== null && e.exp <= Date.now()) {
      this.data.delete(k);
      return undefined;
    }
    return e;
  }
  get = jest.fn(async (k: string) => this.live(k)?.v ?? null);
  set = jest.fn(async (k: string, v: string, t?: number) => void this.data.set(k, { v, exp: t ? Date.now() + t * 1000 : null }));
  del = jest.fn(async (...ks: string[]) => ks.forEach((k) => this.data.delete(k)));
  expire = jest.fn(async (k: string, t: number) => {
    const e = this.live(k);
    if (e) e.exp = Date.now() + t * 1000;
  });
  firstInWindow = jest.fn(async (k: string, t: number) => {
    if (this.live(k)) return false;
    this.data.set(k, { v: "1", exp: Date.now() + t * 1000 });
    return true;
  });
  acquireLease = jest.fn(async (k: string, token: string, t: number) => {
    if (this.live(k)) return false;
    this.data.set(k, { v: token, exp: Date.now() + t * 1000 });
    return true;
  });
  renewLease = jest.fn(async (k: string, token: string, t: number) => {
    const e = this.live(k);
    if (!e || e.v !== token) return false;
    e.exp = Date.now() + t * 1000;
    return true;
  });
  releaseLease = jest.fn(async (k: string, token: string) => {
    const e = this.live(k);
    if (!e || e.v !== token) return false;
    this.data.delete(k);
    return true;
  });
  /** What CLIENT LIST says: by default an idle old watcher is parked in BLPOP on its queue. */
  parked = true;
  clientListFails = false;
  queueLen = 0;
  clientList = jest.fn(async () => {
    if (this.clientListFails) throw new Error("CLIENT disabled");
    return `id=1 addr=1.2.3.4:5 cmd=client flags=N\nid=2 addr=1.2.3.4:6 cmd=${this.parked ? "blpop" : "get"} flags=${this.parked ? "b" : "N"}\n`;
  });
  client = { llen: jest.fn(async () => this.queueLen) };
  ttl = jest.fn(async (k: string) => {
    const e = this.live(k);
    if (!e) return -2;
    return e.exp === null ? -1 : Math.round((e.exp - Date.now()) / 1000);
  });
  compareAndDelete = jest.fn(async (k: string, expected: string) => {
    const e = this.live(k);
    if (!e || e.v !== expected) return false;
    this.data.delete(k);
    return true;
  });
  compareAndSet = jest.fn(async (k: string, expected: string | null, next: string, t: number) => {
    const cur = this.live(k)?.v ?? null;
    if (cur !== expected) return false;
    this.data.set(k, { v: next, exp: Date.now() + t * 1000 });
    return true;
  });
}

interface Svc {
  present: boolean;
  running: boolean;
  version: string | null;
}
/** What docker would say, mutable by tests; `onRefresh` plays the part of the helper. */
interface World {
  updater: Svc;
  agent: Svc;
  /** TUGRA_PROBE lines for restart helpers. */
  helperLines: string;
  refreshExit: number;
  refreshOut: string | ((script: string) => string);
  refreshThrows: boolean;
  probeThrows: boolean;
  onRefresh?: (script: string) => void;
  onProbe?: (n: number) => void;
  probes: number;
  commands: string[];
  db: { target: string | null; attempts: number; phase: string | null; reason: string | null; nextAt: Date | null; gen: number };
}
const newWorld = (o: Partial<World> = {}): World => ({
  updater: { present: true, running: true, version: "0.1.0-beta.17" },
  agent: { present: true, running: true, version: "0.1.0-beta.18" },
  helperLines: "",
  refreshExit: 0,
  refreshOut: "TUGRA_STEP container=" + HID + "\nTUGRA_STEP scheduled=tugra-updater,agent\n",
  refreshThrows: false,
  probeThrows: false,
  probes: 0,
  commands: [],
  db: { target: null, attempts: 0, phase: null, reason: null, nextAt: null, gen: 0 },
  ...o,
});
const probeOut = (w: World) =>
  [
    w.helperLines,
    w.updater.present ? `TUGRA_PROBE updater=present\nTUGRA_PROBE version=${w.updater.version ?? ""}\nTUGRA_PROBE image=ghcr.io/simeraycom/tugra-updater:${w.updater.version ?? "latest"}\nTUGRA_PROBE running=${w.updater.running}` : "TUGRA_PROBE updater=absent",
    w.agent.present ? `TUGRA_PROBE agent=present\nTUGRA_PROBE agentversion=${w.agent.version ?? ""}\nTUGRA_PROBE agentimage=x\nTUGRA_PROBE agentrunning=${w.agent.running}` : "TUGRA_PROBE agent=absent",
    "",
  ].join("\n");

interface Opts {
  configured?: boolean;
  local?: { id: string; arch: string | null; agentVersion: string | null; capabilities: string[] } | null;
  online?: boolean;
  entry?: LatestEntryResult;
  redis?: FakeRedis;
  world?: World;
  init?: Record<string, string>;
  /** kinds of work running on the hub's own server */
  running?: () => string[];
}

function rig(o: Opts = {}) {
  const redis = o.redis ?? new FakeRedis();
  for (const [k, v] of Object.entries(o.init ?? {})) redis.data.set(k, { v, exp: null });
  const world = o.world ?? newWorld();
  const local = o.local === undefined ? { id: "srv1", arch: "x86_64", agentVersion: "0.1.0-beta.18", capabilities: ["deploy", "logs"] } : o.local;
  const prisma = {
    server: { findFirst: jest.fn().mockResolvedValue(local) },
    instanceSettings: {
      findUnique: jest.fn(async () => ({ updaterConvergeTarget: world.db.target, updaterConvergeAttempts: world.db.attempts, updaterConvergePhase: world.db.phase, updaterConvergeReason: world.db.reason, updaterConvergeNextAt: world.db.nextAt, updaterConvergeGen: world.db.gen })),
      updateMany: jest.fn(async ({ where, data }: { where: { updaterConvergeGen?: number }; data: Record<string, unknown> }) => {
        if (where.updaterConvergeGen !== undefined && where.updaterConvergeGen !== world.db.gen) return { count: 0 };
        world.db.gen += 1;
        const d = data as { updaterConvergeTarget?: string | null; updaterConvergeAttempts?: number; updaterConvergePhase?: string | null; updaterConvergeReason?: string | null; updaterConvergeNextAt?: Date | null };
        if ("updaterConvergeTarget" in d) world.db.target = d.updaterConvergeTarget ?? null;
        if ("updaterConvergeAttempts" in d) world.db.attempts = d.updaterConvergeAttempts ?? 0;
        if ("updaterConvergePhase" in d) world.db.phase = d.updaterConvergePhase ?? null;
        if ("updaterConvergeReason" in d) world.db.reason = d.updaterConvergeReason ?? null;
        if ("updaterConvergeNextAt" in d) world.db.nextAt = d.updaterConvergeNextAt ?? null;
        return { count: 1 };
      }),
    },
  } as unknown as PrismaService;
  const agentWs = {
    isOnline: jest.fn().mockReturnValue(o.online ?? true),
    sendCommand: jest.fn(async (_id: string, script: string) => {
      world.commands.push(script);
      if (script.includes("TUGRA_PROBE")) {
        world.probes++;
        world.onProbe?.(world.probes);
        if (world.probeThrows) throw new Error("agent offline");
        return { exitCode: 0, output: probeOut(world) };
      }
      if (script.includes("TUGRA_REAP")) return { exitCode: 0, output: "" };
      world.onRefresh?.(script);
      if (world.refreshThrows) throw new Error("command timed out");
      return { exitCode: world.refreshExit, output: typeof world.refreshOut === "function" ? world.refreshOut(script) : world.refreshOut };
    }),
  } as unknown as AgentWsServer;
  const entry: LatestEntryResult = o.entry ?? {
    status: "ok",
    channel: "beta",
    entry: { version: OWN, imageDigests: { updater: U }, hostFilesDigest: H, agentSha256: { amd64: A_AMD, arm64: A_ARM } },
  };
  const update = { isConfigured: jest.fn().mockReturnValue(o.configured ?? true), isForcedOff: jest.fn().mockReturnValue(false), verifyLatestEntry: jest.fn().mockResolvedValue(entry) } as unknown as UpdateService;
  const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const svc = new StackConvergeService(prisma, audit, redis as unknown as RedisService, agentWs, update, { listForServers: async () => (o.running?.() ?? []).map((kind) => ({ kind })) } as never);
  const refreshCommands = () => world.commands.filter((c) => !c.includes("TUGRA_PROBE") && !c.includes("TUGRA_REAP"));
  const record = () => (redis.data.get(CONVERGE_RECORD_KEY) ? JSON.parse(redis.data.get(CONVERGE_RECORD_KEY)!.v) : null);
  return { svc, redis, world, agentWs, audit, update, prisma, refreshCommands, record };
}
const attemptOf = (script: string) => /ATTEMPT='([a-f0-9]+)'/.exec(script)?.[1] ?? "";
/** The helper has recreated both services onto the release and is running. */
const recreated = (w: World) => {
  w.updater = { present: true, running: true, version: OWN };
  w.agent = { present: true, running: true, version: OWN };
};

describe("isBehind", () => {
  it("only a parseable strictly-older version is behind", () => {
    expect(isBehind("0.1.0-beta.20", "0.1.0-beta.17")).toBe(true);
    expect(isBehind("0.1.0-beta.20", "0.1.0-beta.20")).toBe(false);
    expect(isBehind("0.1.0-beta.20", "0.1.0")).toBe(false);
    expect(isBehind("0.1.0-beta.20", null)).toBe(false);
    expect(isBehind("0.1.0-beta.20", "nope")).toBe(false);
  });
});

describe("StackConvergeService.reconcile (bootstrap of an updater/agent that lags the hub)", () => {
  it("a lagging updater + agent: probes, then asks the LOCAL agent once to refresh both by signed digests, applying the signed host files", async () => {
    const r = rig();
    expect(await r.svc.reconcile()).toBe("scheduled");
    // probe, re-probe under the update lease, then the refresh
    expect(r.world.commands.filter((c) => c.includes("TUGRA_PROBE"))).toHaveLength(2);
    const refresh = r.refreshCommands();
    expect(refresh).toHaveLength(1);
    const [, script, capability] = (r.agentWs.sendCommand as jest.Mock).mock.calls.find((c) => !String(c[1]).includes("TUGRA_PROBE") && !String(c[1]).includes("TUGRA_REAP"))!;
    expect(capability).toBe("deploy");
    expect(script).toContain(`'${U}'`);
    expect(script).toContain(`'${A_AMD}'`); // the x86_64 agent's per-platform digest, not the arm64 one
    expect(script).not.toContain(A_ARM);
    expect(script).toContain(`'${H}' tugra-updater agent`); // the signed host-files digest goes to the helper, which applies them under the lock
    expect(script).not.toContain("--apply-host-files");
    expect(script).toMatch(/ 'c{64}' tugra-updater agent 2>&1\)"/);
    expect(script).toContain(`VERSION='${OWN}'`);
    expect(r.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "instance_update.stack_converge", target: "srv1" }));
    expect(r.record()).toMatchObject({ phase: "restarting", services: ["tugra-updater", "agent"], containerId: HID, attemptId: attemptOf(script) });
  });

  it("an arm64 local agent gets the arm64 platform digest", async () => {
    const r = rig({ local: { id: "srv1", arch: "aarch64", agentVersion: "0.1.0-beta.18", capabilities: ["deploy"] } });
    await r.svc.reconcile();
    expect(r.refreshCommands()[0]).toContain(`'${A_ARM}'`);
    expect(r.refreshCommands()[0]).not.toContain(A_AMD);
  });

  it("a scheduled refresh is not a success: a pass inside the verify window waits, one after it still seeing the old helper counts it failed and waits out the backoff", async () => {
    const r = rig();
    expect(await r.svc.reconcile()).toBe("scheduled");
    at(30_000);
    expect(await r.svc.reconcile()).toBe("waiting"); // the helper has not had time yet
    expect(r.refreshCommands()).toHaveLength(1);
    at(VERIFY_AFTER_MS + 1000);
    expect(await r.svc.reconcile()).toBe("waiting"); // judged failed (old helper still there), next attempt not due
    expect(r.refreshCommands()).toHaveLength(1);
    expect(r.record()).toMatchObject({ phase: "failed", attempts: 1, reason: "recreate_not_applied" });
    expect(await r.svc.view()).toMatchObject({ state: "failed", attempts: 1, reason: "recreate_not_applied", maxAttempts: MAX_ATTEMPTS });
  });

  it("BOUNDED RETRY: each unconfirmed attempt is retried after its backoff, a helper's own error is the recorded reason, and after MAX_ATTEMPTS the hub gives up", async () => {
    const r = rig();
    let t = 0;
    expect(await r.svc.reconcile()).toBe("scheduled");
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      t += VERIFY_AFTER_MS + 1000;
      at(t);
      r.world.helperLines = `TUGRA_PROBE helper=${HID}:${r.record().attemptId}:exited:1\nTUGRA_PROBE helperlines=${HID}:locked;verified;up=1 diag=name_conflict;\n`;
      expect(await r.svc.reconcile()).toBe("waiting"); // judged failed
      expect(r.record()).toMatchObject({ attempts: n, phase: "failed", reason: "helper_failed" });
      r.world.helperLines = "";
      t += BACKOFF_MS[n - 1];
      at(t);
      expect(await r.svc.reconcile()).toBe("scheduled"); // the next attempt is due
      expect(r.refreshCommands()).toHaveLength(n + 1);
    }
    t += VERIFY_AFTER_MS + 1000;
    at(t);
    expect(await r.svc.reconcile()).toBe("gave-up");
    expect(r.record()).toMatchObject({ phase: "gave_up", attempts: MAX_ATTEMPTS, nextAttemptAt: null });
    expect(await r.svc.view()).toMatchObject({ state: "failed", attempts: MAX_ATTEMPTS, nextAttemptAt: null });
    at(t + 7 * 24 * 3600_000);
    expect(await r.svc.reconcile()).toBe("gave-up");
    expect(r.refreshCommands()).toHaveLength(MAX_ATTEMPTS);
  });

  it("a new hub release starts afresh: a record (even a given-up one) for the previous release is ignored", async () => {
    const stale = { target: "0.1.0-beta.19", attempts: MAX_ATTEMPTS, phase: "gave_up", startedAt: null, scheduledAt: null, lastAttemptAt: null, nextAttemptAt: null, reason: "pull_failed", detail: null, helper: null, attemptId: null, services: [], containerId: null, manual: false };
    const r = rig({ init: { [CONVERGE_RECORD_KEY]: JSON.stringify(stale) } });
    expect(await r.svc.reconcile()).toBe("scheduled");
  });

  it("NEVER MID-JOB: an update that is queued/pulling/recreating, or a held update lease, blocks it (nothing but probes is sent)", async () => {
    for (const phase of ["queued", "pulling", "recreating"]) {
      const r = rig({ init: { [UPDATE_STATUS_KEY]: JSON.stringify({ phase, targetVersion: "0.1.0-beta.21", error: null }) } });
      expect(await r.svc.reconcile()).toBe("update-in-progress");
      expect(r.refreshCommands()).toHaveLength(0);
    }
    const locked = rig({ init: { [UPDATE_LOCK_KEY]: "1" } });
    expect(await locked.svc.reconcile()).toBe("update-in-progress");
    expect(locked.refreshCommands()).toHaveLength(0);
    expect(locked.redis.data.get(UPDATE_LOCK_KEY)?.v).toBe("1"); // someone else's lease is never released by us
  });

  it("an agent that lags on an install WITHOUT an updater container is refreshed too (agent only, by its signed platform digest)", async () => {
    const r = rig({ world: newWorld({ updater: { present: false, running: false, version: null }, refreshOut: "TUGRA_STEP scheduled=agent\n" }) });
    expect(await r.svc.reconcile()).toBe("scheduled");
    const s = r.refreshCommands()[0];
    expect(s).toContain(`pull_release "$AGENT_REPO" '${A_AMD}'`);
    expect(s).toMatch(/ '' agent 2>&1\)"/);
    expect(s).not.toContain("--apply-host-files");
  });

  it("a refresh that does not start: failure with a FIXED class as the reason, lease released, retried after the first backoff", async () => {
    const r = rig({ world: newWorld({ refreshExit: 4, refreshOut: "TUGRA_STEP diag=disk_full\nTUGRA_STEP error=pull-updater\n" }) });
    expect(await r.svc.reconcile()).toBe("failed");
    expect(r.redis.data.has(UPDATE_LOCK_KEY)).toBe(false);
    const v = await r.svc.view();
    expect(v).toMatchObject({ version: "0.1.0-beta.17", behind: true, state: "failed", attempts: 1, reason: "pull_failed", detail: "no space left on the disk" });
    expect(Date.parse(v.nextAttemptAt as string)).toBe(T0 + BACKOFF_MS[0]);
    at(BACKOFF_MS[0] - 1000);
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.refreshCommands()).toHaveLength(1);
    at(BACKOFF_MS[0] + 1000);
    expect(await r.svc.reconcile()).toBe("failed");
    expect(r.refreshCommands()).toHaveLength(2);
  });

  it("a pass where the agent throws is a counted failure with a recorded reason, never an exception", async () => {
    const r = rig({ world: newWorld({ refreshThrows: true }) });
    expect(await r.svc.reconcile()).toBe("failed");
    expect(await r.svc.view()).toMatchObject({ state: "failed", attempts: 1, reason: "agent_error" });
    expect(r.redis.data.has(UPDATE_LOCK_KEY)).toBe(false);
  });

  it("the agent is only refreshed with a signed digest: a manifest for ANOTHER release gives the updater a plain-tag refresh and skips agent + host files", async () => {
    const r = rig({ entry: { status: "ok", channel: "beta", entry: { version: "0.1.0-beta.21", imageDigests: { updater: U }, agentSha256: { amd64: A_AMD }, hostFilesDigest: H } }, world: newWorld({ refreshOut: "TUGRA_STEP scheduled=tugra-updater\n" }) });
    expect(await r.svc.reconcile()).toBe("scheduled");
    const s = r.refreshCommands()[0];
    expect(s).toContain(`pull_release "$UPD_REPO" ''`);
    expect(s).not.toContain(`'${H}'`); // no host-files digest for another release's manifest
    expect(s).not.toContain('pull_release "$AGENT_REPO"');
    expect(s).toMatch(/ '' tugra-updater 2>&1\)"/);
  });

  it("an agent that lags with no digest for its platform (and a current updater) cannot be refreshed: no-digest, lease released", async () => {
    const r = rig({ world: newWorld({ updater: { present: true, running: true, version: OWN } }), entry: { status: "ok", channel: "beta", entry: { version: OWN, agentSha256: { arm64: A_ARM } } } });
    expect(await r.svc.reconcile()).toBe("no-digest");
    expect(r.refreshCommands()).toHaveLength(0);
    expect(r.redis.data.has(UPDATE_LOCK_KEY)).toBe(false);
  });

  it.each([
    ["the agent of the hub's own server is replaced", newWorld(), undefined, "srv1"],
    ["only the updater is replaced", newWorld({ agent: { present: true, running: true, version: OWN } }), { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] }, ""],
  ])("%s: the lease says so before the refresh is sent, so that work elsewhere goes on", async (_n, world, local, server) => {
    let scope: string | undefined;
    const r = rig({ world, ...(local ? { local } : {}) });
    world.onRefresh = () => void (scope = r.redis.data.get(UPDATE_SCOPE_KEY)?.v);
    expect(await r.svc.reconcile()).toBe("scheduled");
    expect(scope).toBe(`${r.redis.data.get(UPDATE_LOCK_KEY)!.v} ${server}`);
  });

  it("nothing lags: only the read-only probe runs", async () => {
    const w = newWorld();
    recreated(w);
    const r = rig({ world: w, local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] } });
    expect(await r.svc.reconcile()).toBe("current");
    expect(w.commands).toHaveLength(1);
    expect(w.commands[0]).toContain("TUGRA_PROBE");
    expect(r.redis.acquireLease).toHaveBeenCalledTimes(1); // the pass lease only; no update lease for nothing
    expect(await r.svc.view()).toMatchObject({ version: OWN, behind: false, state: "current" });
  });

  it("does nothing when update checks are off, there is no local agent, it is offline, or it lacks the deploy capability", async () => {
    expect(await rig({ configured: false }).svc.reconcile()).toBe("disabled");
    expect(await rig({ local: null }).svc.reconcile()).toBe("no-local-agent");
    const offline = rig({ online: false });
    expect(await offline.svc.reconcile()).toBe("agent-offline");
    expect(offline.agentWs.sendCommand).not.toHaveBeenCalled();
    const noCap = rig({ local: { id: "srv1", arch: "x86_64", agentVersion: "0.1.0-beta.18", capabilities: ["logs"] } });
    expect(await noCap.svc.reconcile()).toBe("no-capability");
    expect(noCap.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("an install without an updater container, or an unlabeled/source-built one, is left alone", async () => {
    const absent = rig({ world: newWorld({ updater: { present: false, running: false, version: null }, agent: { present: true, running: true, version: OWN } }), local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] } });
    expect(await absent.svc.reconcile()).toBe("current");
    const unknown = rig({ world: newWorld({ updater: { present: true, running: true, version: null }, agent: { present: true, running: true, version: OWN } }), local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] } });
    expect(await unknown.svc.reconcile()).toBe("current");
    expect(unknown.refreshCommands()).toHaveLength(0);
  });

  it("a probe that fails (agent hiccup) is reported, never throws, and changes nothing", async () => {
    const r = rig({ world: newWorld({ probeThrows: true }) });
    expect(await r.svc.reconcile()).toBe("probe-failed");
    expect(r.refreshCommands()).toHaveLength(0);
  });
});

describe("success needs a fresh look at every recreated service (stopped / missing / unreadable is inconclusive)", () => {
  it("both services running the release: confirmed, record dropped, the update lease released", async () => {
    const r = rig();
    await r.svc.reconcile();
    expect(r.redis.data.has(UPDATE_LOCK_KEY)).toBe(true);
    at(VERIFY_AFTER_MS + 1000);
    recreated(r.world);
    (r.prisma.server.findFirst as jest.Mock).mockResolvedValue({ id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] });
    expect(await r.svc.reconcile()).toBe("current");
    expect(r.record()).toBeNull();
    expect(r.redis.data.has(UPDATE_LOCK_KEY)).toBe(false);
    expect(await r.svc.view()).toMatchObject({ state: "current", behind: false });
  });

  it("a partial recreate that left the current-release updater STOPPED is not success: waits, then fails as not_running", async () => {
    const r = rig();
    await r.svc.reconcile();
    r.world.updater = { present: true, running: false, version: OWN };
    r.world.agent = { present: true, running: true, version: OWN };
    at(VERIFY_AFTER_MS + 1000);
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.record()).toMatchObject({ phase: "restarting" }); // not cleared
    expect(await r.svc.view()).toMatchObject({ state: "refreshing", step: "restarting" }); // and the card does not say "Up to date" either
    await jest.advanceTimersByTimeAsync(0); // the pass the card's polling nudged finishes first
    at(VERIFY_WINDOW_MS + 5000);
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.record()).toMatchObject({ phase: "failed", attempts: 1, reason: "not_running" });
  });

  it("an updater that is missing, or whose version cannot be read, after the recreate is inconclusive too", async () => {
    for (const updater of [{ present: false, running: false, version: null }, { present: true, running: true, version: null }]) {
      const r = rig();
      await r.svc.reconcile();
      r.world.updater = updater;
      r.world.agent = { present: true, running: true, version: OWN };
      at(VERIFY_AFTER_MS + 1000);
      await r.svc.reconcile();
      expect(r.record()).toMatchObject({ phase: "restarting" });
    }
  });

  it("an agent that is stopped after the recreate is inconclusive, even when the updater is fine", async () => {
    const r = rig();
    await r.svc.reconcile();
    r.world.updater = { present: true, running: true, version: OWN };
    r.world.agent = { present: true, running: false, version: OWN };
    at(VERIFY_AFTER_MS + 1000);
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.record()).toMatchObject({ phase: "restarting" });
  });
});

describe("blocked while another operation owns the stack", () => {
  it("manual recovery (recovery_required) or a half-finished update blocks it: nothing but the probe, a reason on the card", async () => {
    const rec = rig({ init: { [UPDATE_STATUS_KEY]: JSON.stringify({ phase: "recovery_required", targetVersion: "0.1.0-beta.21", error: "x" }) } });
    await rec.svc.reconcile();
    expect(rec.refreshCommands()).toHaveLength(0);
    expect(await rec.svc.view()).toMatchObject({ behind: true, reason: "recovery_required", attempts: 0 });
    expect(rec.redis.data.has(UPDATE_LOCK_KEY)).toBe(false);
    const half = rig({ init: { [UPDATE_HALF_STATE_KEY]: JSON.stringify({ envVersion: "0.1.0-beta.21", runningVersion: OWN }) } });
    await half.svc.reconcile();
    expect(half.refreshCommands()).toHaveLength(0);
    expect(await half.svc.view()).toMatchObject({ reason: "half_update" });
    // and the owner's button says it cannot start, with the same reason
    expect(await half.svc.refreshNow()).toBe("unavailable");
    expect(half.refreshCommands()).toHaveLength(0);
  });

  it("when the refresh script itself finds the install inconsistent (.env, compose project, images or live hub) it changes nothing: blocked with stack_mismatch, no attempt used", async () => {
    const r = rig({ world: newWorld({ refreshExit: 5, refreshOut: "TUGRA_STEP error=stack-mismatch:env\n" }) });
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(await r.svc.view()).toMatchObject({ reason: "stack_mismatch", attempts: 0 });
    expect(r.redis.data.has(UPDATE_LOCK_KEY)).toBe(false);
    // the same for a busy host lock and a helper that is still working
    const busy = rig({ world: newWorld({ refreshExit: 5, refreshOut: "TUGRA_STEP error=lock-busy\n" }) });
    await busy.svc.reconcile();
    expect(await busy.svc.view()).toMatchObject({ reason: "lock_busy", attempts: 0 });
  });

  it("a helper that stopped with 'stack-mismatch' (it re-checked under the lock and changed nothing) is judged as that", async () => {
    const r = rig();
    await r.svc.reconcile();
    r.world.helperLines = `TUGRA_PROBE helper=${HID}:${r.record().attemptId}:exited:5\nTUGRA_PROBE helperlines=${HID}:locked;error=stack-mismatch:env;\n`;
    at(VERIFY_AFTER_MS + 1000);
    await r.svc.reconcile();
    expect(r.record()).toMatchObject({ phase: "failed", reason: "stack_mismatch" });
  });
});

describe("the update lease: owned, held through the helper's recreate, never released by another holder", () => {
  it("a helper that outlives the old 2-minute window still blocks 'Update now' (the lease is kept until a probe has the verdict)", async () => {
    const r = rig();
    await r.svc.reconcile();
    const token = leaseTokenOf(r.record().attemptId);
    expect(r.redis.data.get(UPDATE_LOCK_KEY)?.v).toBe(token);
    expect(r.redis.ttlOf(UPDATE_LOCK_KEY)).toBeGreaterThan(120);
    expect(r.redis.ttlOf(UPDATE_LOCK_KEY)).toBeLessThanOrEqual(HELPER_LEASE_S);
    // 3 minutes later the helper is still running (compose is slow): the lease is still there, and a pass renews it
    at(3 * 60_000);
    r.world.helperLines = `TUGRA_PROBE helper=${HID}:${r.record().attemptId}:running:0\n`;
    expect(r.redis.data.get(UPDATE_LOCK_KEY)?.v).toBe(token);
    await r.svc.reconcile();
    expect(r.redis.data.get(UPDATE_LOCK_KEY)?.v).toBe(token);
    expect(r.redis.renewLease).toHaveBeenCalledWith(UPDATE_LOCK_KEY, token, HELPER_LEASE_S);
    // ... and it is released at the verdict
    at(3 * 60_000 + VERIFY_WINDOW_MS);
    r.world.helperLines = "";
    recreated(r.world);
    (r.prisma.server.findFirst as jest.Mock).mockResolvedValue({ id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] });
    await r.svc.reconcile();
    expect(r.redis.data.has(UPDATE_LOCK_KEY)).toBe(false);
  });

  it("a lease that lapsed and was taken by someone else is never released (or renewed) by the old holder", async () => {
    const redis = new FakeRedis();
    expect(await redis.acquireLease("k", "converge:a", 10)).toBe(true);
    at(11_000);
    expect(await redis.acquireLease("k", "update:b", 600)).toBe(true);
    expect(await redis.releaseLease("k", "converge:a")).toBe(false);
    expect(await redis.renewLease("k", "converge:a", 600)).toBe(false);
    expect(redis.data.get("k")?.v).toBe("update:b");
  });
});

describe("two hub processes sharing Redis (races)", () => {
  it("two passes at once: ONE probe-plan-attempt, the other waits; exactly one refresh command is sent", async () => {
    const redis = new FakeRedis();
    const world = newWorld();
    const a = rig({ redis, world });
    const b = rig({ redis, world });
    const [x, y] = await Promise.all([a.svc.reconcile(), b.svc.reconcile()]);
    expect([x, y].sort()).toEqual(["scheduled", "waiting"]);
    expect(world.commands.filter((c) => !c.includes("TUGRA_PROBE") && !c.includes("TUGRA_REAP"))).toHaveLength(1);
  });

  it("two owners clicking at once: one 'started', the other 'in-progress' - and only a really started attempt says started", async () => {
    const redis = new FakeRedis();
    const world = newWorld();
    const a = rig({ redis, world });
    const b = rig({ redis, world });
    const [x, y] = await Promise.all([a.svc.refreshNow(), b.svc.refreshNow()]);
    expect([x, y].sort()).toEqual(["in-progress", "started"]);
    await a.svc.settled();
    await b.svc.settled();
    expect(world.commands.filter((c) => !c.includes("TUGRA_PROBE") && !c.includes("TUGRA_REAP"))).toHaveLength(1);
    // the same process too: a second click while the first is under way
    const c = rig();
    const [p, q] = await Promise.all([c.svc.refreshNow(), c.svc.refreshNow()]);
    expect([p, q].sort()).toEqual(["in-progress", "started"]);
    await c.svc.settled();
    expect(c.refreshCommands()).toHaveLength(1);
  });

  it("a periodic pass that arrives while a manual refresh runs does not start a second attempt", async () => {
    const r = rig();
    expect(await r.svc.refreshNow()).toBe("started");
    expect(await r.svc.reconcile()).toBe("waiting");
    await r.svc.settled();
    expect(r.refreshCommands()).toHaveLength(1);
  });

  it("a pass that waited for the lease re-probes under it: a stack that became current meanwhile is NOT refreshed from the old picture", async () => {
    const w = newWorld();
    w.onProbe = (n) => {
      if (n === 1) {
        // between the first probe and the second (under the update lease) another actor finished the job
        setImmediate(() => recreated(w));
      }
    };
    const r = rig({ world: w, local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] } });
    w.agent = { present: true, running: true, version: "0.1.0-beta.18" };
    // the first probe still shows the lag; the second shows the stack current
    let n = 0;
    (r.agentWs.sendCommand as jest.Mock).mockImplementation(async (_id: string, script: string) => {
      w.commands.push(script);
      if (script.includes("TUGRA_PROBE")) {
        n++;
        if (n >= 2) recreated(w);
        return { exitCode: 0, output: probeOut(w) };
      }
      return { exitCode: 0, output: "TUGRA_STEP scheduled=tugra-updater,agent\n" };
    });
    expect(await r.svc.reconcile()).toBe("current");
    expect(r.refreshCommands()).toHaveLength(0);
    expect(r.redis.data.has(UPDATE_LOCK_KEY)).toBe(false);
  });

  it("compare-and-set: a record that changed under a pass is never overwritten (the pass stops)", async () => {
    const r = rig();
    await r.svc.reconcile(); // record: restarting
    at(VERIFY_AFTER_MS + 1000);
    // another process rewrites the record between this pass's read and its write
    r.world.onProbe = () => {
      const cur = JSON.parse(r.redis.data.get(CONVERGE_RECORD_KEY)!.v);
      r.redis.data.set(CONVERGE_RECORD_KEY, { v: JSON.stringify({ ...cur, attempts: 3, reason: "pull_failed", phase: "failed", nextAttemptAt: new Date(Date.now() + 3600_000).toISOString() }), exp: null });
    };
    // the pass reads the record AFTER its probe; to race it, flip the record once the pass has read it
    const realGet = r.redis.get.getMockImplementation()!;
    let reads = 0;
    r.redis.get.mockImplementation(async (k: string) => {
      const v = await realGet(k);
      if (k === CONVERGE_RECORD_KEY && ++reads === 1) {
        const cur = JSON.parse(v!);
        r.redis.data.set(CONVERGE_RECORD_KEY, { v: JSON.stringify({ ...cur, attempts: 4 }), exp: null });
      }
      return v;
    });
    r.world.onProbe = undefined;
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(JSON.parse(r.redis.data.get(CONVERGE_RECORD_KEY)!.v).attempts).toBe(4); // the winner's record stands
  });
});

describe("helper bookkeeping (trace before removal, adoption after Redis loss)", () => {
  it("an exited helper's trace is written to the record BEFORE its container is reaped; only its own attempt's container is reaped", async () => {
    const r = rig();
    await r.svc.reconcile();
    const attempt = r.record().attemptId as string;
    const otherId = "f".repeat(64);
    r.world.helperLines = `TUGRA_PROBE helper=${HID}:${attempt}:exited:1\nTUGRA_PROBE helperlines=${HID}:locked;verified;up=1 diag=network;\nTUGRA_PROBE helper=${otherId}:somebody-elses:exited:0\n`;
    const order: string[] = [];
    const realCas = r.redis.compareAndSet.getMockImplementation()!;
    r.redis.compareAndSet.mockImplementation(async (k: string, e: string | null, n: string, t: number) => {
      const ok = await realCas(k, e, n, t);
      if (k === CONVERGE_RECORD_KEY && JSON.parse(n).helper?.id === HID) order.push("record");
      return ok;
    });
    const send = r.agentWs.sendCommand as jest.Mock;
    const real = send.getMockImplementation()!;
    send.mockImplementation(async (id: string, script: string, cap: string, to: number) => {
      if (script.includes("TUGRA_REAP")) order.push(`reap:${script.includes(HID) ? "mine" : ""}${script.includes(otherId) ? "other" : ""}`);
      return real(id, script, cap, to);
    });
    at(VERIFY_AFTER_MS + 1000);
    await r.svc.reconcile();
    expect(order.slice(0, 2)).toEqual(["record", "reap:mine"]); // the first record write with the trace comes before the reap
    expect(r.record().helper).toMatchObject({ id: HID, status: "exited", exitCode: 1, log: "a network error (timeout, connection refused or DNS)" });
  });

  it("Redis lost its record while a labelled helper is still running: the attempt is ADOPTED, not started over", async () => {
    const r = rig({ world: newWorld({ helperLines: `TUGRA_PROBE helper=${HID}:abcdef0123456789:running:0\nTUGRA_PROBE helperlabels=${HID}:${OWN}:tugra-updater,agent\n` }) });
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.refreshCommands()).toHaveLength(0);
    expect(r.record()).toMatchObject({ phase: "restarting", attemptId: "abcdef0123456789", containerId: HID, services: ["tugra-updater", "agent"] });
  });

  it("a give-up survives the loss of Redis: the budget and terminal state come back from the database", async () => {
    const r = rig();
    let t = 0;
    await r.svc.reconcile();
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      t += VERIFY_AFTER_MS + 1000;
      at(t);
      await r.svc.reconcile();
      t += BACKOFF_MS[n - 1];
      at(t);
      await r.svc.reconcile();
    }
    t += VERIFY_AFTER_MS + 1000;
    at(t);
    expect(await r.svc.reconcile()).toBe("gave-up");
    expect(r.world.db).toMatchObject({ phase: "gave_up", attempts: MAX_ATTEMPTS, target: OWN });
    const sent = r.refreshCommands().length;
    // Redis is wiped (flush, restore, restart without persistence)
    r.redis.data.clear();
    expect(await r.svc.reconcile()).toBe("gave-up");
    expect(await r.svc.view()).toMatchObject({ state: "failed", attempts: MAX_ATTEMPTS, nextAttemptAt: null });
    expect(r.refreshCommands()).toHaveLength(sent);
  });

  it("the durable state is cleared when the stack converges (a later release does not inherit a spent budget)", async () => {
    const r = rig({ world: newWorld({ refreshExit: 4, refreshOut: "TUGRA_STEP error=pull-updater\n" }) });
    await r.svc.reconcile();
    expect(r.world.db).toMatchObject({ phase: "failed", attempts: 1 });
    recreated(r.world);
    (r.prisma.server.findFirst as jest.Mock).mockResolvedValue({ id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] });
    expect(await r.svc.reconcile()).toBe("current");
    expect(r.world.db).toMatchObject({ target: null, attempts: 0, phase: null });
  });
});

describe("secret-shaped diagnostics never reach the record, the API view or the logs", () => {
  const SECRETS = ["hunter2-s3cret", "ghp_AbCdEf1234567890AbCdEf1234567890", "topsecret123", "short-secret"];
  const leaky = "TUGRA_STEP diag=unknown\nTUGRA_STEP detail=Error https://deploy:hunter2-s3cret@ghcr.io/v2/x TOKEN=ghp_AbCdEf1234567890AbCdEf1234567890 PASSWORD=topsecret123\nTUGRA_STEP error=pull-updater\n";

  it("a failed refresh with credentials in its output: redacted everywhere", async () => {
    const logs: string[] = [];
    for (const m of ["warn", "log", "error", "debug"] as const) jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
    const r = rig({ world: newWorld({ refreshExit: 4, refreshOut: leaky }) });
    await r.svc.reconcile();
    const everything = JSON.stringify([r.redis.data.get(CONVERGE_RECORD_KEY), await r.svc.view(), r.world.db, logs, (r.audit.log as jest.Mock).mock.calls]);
    for (const secret of SECRETS) expect(everything).not.toContain(secret);
    expect((await r.svc.view()).detail).toBe("an error the hub does not recognise"); // a fixed class, never the output
  });

  it("a helper's log excerpt with credentials is redacted too, and an exception message is never logged", async () => {
    const logs: string[] = [];
    for (const m of ["warn", "log", "error", "debug"] as const) jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
    const r = rig();
    await r.svc.reconcile();
    r.world.helperLines = `TUGRA_PROBE helper=${HID}:${r.record().attemptId}:exited:1\nTUGRA_PROBE helperlines=${HID}:locked;up=1 diag=unknown;password: short-secret;\n`;
    at(VERIFY_AFTER_MS + 1000);
    await r.svc.reconcile();
    (r.agentWs.sendCommand as jest.Mock).mockRejectedValue(new Error("boom PASSWORD=topsecret123"));
    at(VERIFY_AFTER_MS + BACKOFF_MS[0] + 5000);
    await r.svc.reconcile();
    const everything = JSON.stringify([r.redis.data.get(CONVERGE_RECORD_KEY), await r.svc.view(), logs]);
    for (const secret of SECRETS) expect(everything).not.toContain(secret);
  });
});

describe("StackConvergeService.view (what the panel shows)", () => {
  it("unknown before any probe; refreshing right after the refresh was scheduled; behind with a waiting precondition says why", async () => {
    const r = rig({ world: newWorld({ probeThrows: true }) });
    expect(await r.svc.view()).toMatchObject({ version: null, behind: false, state: "unknown", checkedAt: null, step: null, reason: null, attempts: 0 });
    const ok = rig();
    await ok.svc.reconcile();
    const v = await ok.svc.view();
    expect(v).toMatchObject({ version: "0.1.0-beta.17", behind: true, state: "refreshing", step: "restarting" });
    expect(typeof v.checkedAt).toBe("string");
    const off = rig({ online: false });
    await off.svc.reconcile(); // nothing known yet: stays quiet
    expect(await off.svc.view()).toMatchObject({ state: "unknown", reason: null });
    const probed = rig();
    await probed.svc.reconcile();
    probed.redis.data.delete(CONVERGE_RECORD_KEY);
    (probed.agentWs.isOnline as jest.Mock).mockReturnValue(false);
    await probed.svc.reconcile();
    expect(await probed.svc.view()).toMatchObject({ behind: true, state: "behind", reason: "agent_offline" });
  });

  it("while the script runs the panel says 'preparing' (no percentages); a record that never finished is a failure, not an eternal 'refreshing'", async () => {
    const r = rig();
    await r.svc.reconcile();
    const rec = r.record();
    r.redis.data.set(CONVERGE_RECORD_KEY, { v: JSON.stringify({ ...rec, phase: "running", scheduledAt: null, startedAt: new Date(T0).toISOString() }), exp: null });
    expect(await r.svc.view()).toMatchObject({ state: "refreshing", step: "preparing" });
    at(15 * 60_000);
    expect(await r.svc.view()).toMatchObject({ state: "failed", reason: "agent_error" });
  });

  it("a restart that nothing confirmed for minutes shows as failed (the agent could not even be probed)", async () => {
    const r = rig();
    await r.svc.reconcile();
    at(20 * 60_000);
    expect(await r.svc.view()).toMatchObject({ behind: true, state: "failed", reason: "recreate_not_applied" });
  });

  it("becomes current once the helper reports the hub's release (old attempt state is dropped)", async () => {
    const r = rig();
    await r.svc.reconcile();
    const w = newWorld();
    recreated(w);
    const next = rig({ world: w, local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] }, redis: r.redis });
    await next.svc.reconcile();
    expect(await next.svc.view()).toMatchObject({ version: OWN, behind: false, state: "current" });
  });
});

describe("StackConvergeService.refreshNow (the panel's one-click refresh)", () => {
  it("starts the same converge at once, resets a given-up count and runs in the background", async () => {
    const given = { target: OWN, attempts: MAX_ATTEMPTS, phase: "gave_up", startedAt: null, scheduledAt: null, lastAttemptAt: null, nextAttemptAt: null, reason: "pull_failed", detail: "boom", helper: null, attemptId: null, services: [], containerId: null, manual: false };
    const r = rig({ init: { [CONVERGE_RECORD_KEY]: JSON.stringify(given) } });
    expect(await r.svc.reconcile()).toBe("gave-up");
    expect(r.refreshCommands()).toHaveLength(0);
    expect(await r.svc.refreshNow()).toBe("started");
    expect(r.record()).toMatchObject({ phase: "running", attempts: 0, manual: true }); // visible right away
    expect(await r.svc.settled()).toBe("scheduled");
    expect(r.refreshCommands()).toHaveLength(1);
    expect(await r.svc.view()).toMatchObject({ state: "refreshing", step: "restarting", attempts: 0 });
    expect(r.redis.data.has(CONVERGE_PASS_KEY)).toBe(false); // the pass lease is let go
  });

  it("ignores the backoff of an automatic retry and a failed manual run counts as attempt 1 again", async () => {
    const r = rig({ world: newWorld({ refreshExit: 4, refreshOut: "TUGRA_STEP error=pull-updater\n" }) });
    await r.svc.reconcile();
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(await r.svc.refreshNow()).toBe("started");
    expect(await r.svc.settled()).toBe("failed");
    expect(r.refreshCommands()).toHaveLength(2);
    expect(await r.svc.view()).toMatchObject({ state: "failed", attempts: 1, reason: "pull_failed" });
  });

  it("works against a helper one release behind (it only needs the local agent, never the old updater)", async () => {
    const r = rig({ world: newWorld({ updater: { present: true, running: true, version: "0.1.0-beta.19" } }) });
    expect(await r.svc.refreshNow()).toBe("started");
    expect(await r.svc.settled()).toBe("scheduled");
    expect(r.refreshCommands()[0]).toContain(`VERSION='${OWN}'`);
    expect(r.refreshCommands()[0]).toContain(`'${U}'`);
  });

  it("answers in-progress while a refresh runs or restarts, and current when the helper already is on the hub's release", async () => {
    const r = rig();
    await r.svc.reconcile(); // restarting
    expect(await r.svc.refreshNow()).toBe("in-progress");
    const w = newWorld();
    recreated(w);
    const cur = rig({ world: w, local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] } });
    await cur.svc.reconcile();
    expect(await cur.svc.refreshNow()).toBe("current");
    expect(cur.refreshCommands()).toHaveLength(0);
  });

  it("is unavailable, with the reason recorded for the panel, when there is no way to reach docker", async () => {
    const offline = rig({ online: false });
    expect(await offline.svc.refreshNow()).toBe("unavailable");
    expect(offline.agentWs.sendCommand).not.toHaveBeenCalled();
    expect(await offline.svc.view()).toMatchObject({ reason: "agent_offline" });
    const noCap = rig({ local: { id: "srv1", arch: "x86_64", agentVersion: "0.1.0-beta.18", capabilities: ["logs"] } });
    expect(await noCap.svc.refreshNow()).toBe("unavailable");
    expect(await noCap.svc.view()).toMatchObject({ reason: "no_capability" });
    expect(await rig({ configured: false }).svc.refreshNow()).toBe("unavailable");
  });

  it("never mid-update: a running update turns the attempt into a waiting 'update_in_progress', not a failure", async () => {
    const r = rig({ init: { [UPDATE_STATUS_KEY]: JSON.stringify({ phase: "pulling", targetVersion: "0.1.0-beta.21", error: null }) } });
    await r.svc.reconcile(); // learn that the helper lags
    expect(await r.svc.refreshNow()).toBe("unavailable");
    expect(await r.svc.view()).toMatchObject({ state: "behind", reason: "update_in_progress", attempts: 0 });
    expect(r.refreshCommands()).toHaveLength(0);
  });
});


describe("a stopped or missing service never becomes `current` (item 3)", () => {
  const stopped = (w: World) => {
    w.updater = { present: true, running: false, version: OWN };
    w.agent = { present: true, running: true, version: OWN };
  };
  const failAfterWindow = async (r: ReturnType<typeof rig>) => {
    await r.svc.reconcile();
    stopped(r.world);
    at(VERIFY_WINDOW_MS + 5000);
    await r.svc.reconcile();
    expect(r.record()).toMatchObject({ phase: "failed", reason: "not_running", services: expect.arrayContaining(["tugra-updater"]) });
  };

  it("after the failure is recorded the card still says failed (the label matches, the container is stopped), and the next pass does NOT clear it or its budget", async () => {
    const r = rig();
    await failAfterWindow(r);
    expect(await r.svc.view()).toMatchObject({ state: "failed", behind: true, reason: "not_running", attempts: 1 });
    at(VERIFY_WINDOW_MS + 6000);
    expect(await r.svc.reconcile()).toBe("waiting"); // backoff: not due, not cleared
    expect(r.record()).toMatchObject({ phase: "failed", attempts: 1, services: ["tugra-updater", "agent"] });
    expect(r.world.db).toMatchObject({ phase: "failed", attempts: 1 });
    expect(await r.svc.view()).toMatchObject({ state: "failed", reason: "not_running" });
  });

  it("when the retry is due it STARTS the stopped service again (a current label is not a reason to do nothing), and only a probe that sees it running clears the failure", async () => {
    const r = rig({ world: newWorld({ refreshOut: "TUGRA_STEP scheduled=tugra-updater\n" }) });
    await failAfterWindow(r);
    const sent = r.refreshCommands().length;
    at(VERIFY_WINDOW_MS + 5000 + BACKOFF_MS[0] + 1000);
    expect(await r.svc.reconcile()).toBe("scheduled");
    expect(r.refreshCommands()).toHaveLength(sent + 1);
    expect(r.record()).toMatchObject({ phase: "restarting", services: expect.arrayContaining(["tugra-updater"]) });
    // the helper's compose up started it
    recreated(r.world);
    (r.prisma.server.findFirst as jest.Mock).mockResolvedValue({ id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] });
    at(VERIFY_WINDOW_MS + 5000 + BACKOFF_MS[0] + 1000 + VERIFY_AFTER_MS + 1000);
    expect(await r.svc.reconcile()).toBe("current");
    expect(r.record()).toBeNull();
    expect(r.world.db).toMatchObject({ target: null, attempts: 0, phase: null });
  });

  it("a MISSING updater after the recreate keeps its failure too (a later pass does not lose it)", async () => {
    const r = rig();
    await r.svc.reconcile();
    r.world.updater = { present: false, running: false, version: null };
    r.world.agent = { present: true, running: true, version: OWN };
    at(VERIFY_WINDOW_MS + 5000);
    await r.svc.reconcile();
    expect(r.record()).toMatchObject({ phase: "failed", services: ["tugra-updater", "agent"] });
    at(VERIFY_WINDOW_MS + 7000);
    await r.svc.reconcile();
    expect(r.record()).toMatchObject({ phase: "failed" });
    expect(await r.svc.view()).toMatchObject({ state: "failed" });
  });

  it("the manual route's `current` shortcut needs a fresh RUNNING observation and no unresolved attempt", async () => {
    // a cached probe that says the updater runs the release, but a stopped container is what the last attempt left
    const r = rig();
    await r.svc.reconcile();
    stopped(r.world);
    at(VERIFY_WINDOW_MS + 5000);
    await r.svc.reconcile(); // failed record, probe info: version OWN, running false
    expect(await r.svc.refreshNow()).toBe("started"); // not "current"
    await r.svc.settled();
    // and a cached probe with running=false never short-cuts either
    const w = newWorld();
    recreated(w);
    w.updater.running = false;
    const cur = rig({ world: w, local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] } });
    await cur.svc.reconcile();
    expect(await cur.svc.refreshNow()).not.toBe("current");
    await cur.svc.settled();
  });
});

describe("a restore on the hub's own server", () => {
  it.each(["restore", "pitr-restore", "volume-transfer"])("the agent that runs it is not replaced under it: nothing is sent, the lease is given back, and it goes on once it is over (%s)", async (kind) => {
    let running = [kind];
    const r = rig({ world: newWorld({ agent: { present: true, running: true, version: "0.1.0-beta.17" } }), running: () => running });
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.refreshCommands()).toHaveLength(0);
    expect(await r.svc.view()).toMatchObject({ reason: "restore_running", attempts: 0 });
    expect(r.redis.data.has(UPDATE_LOCK_KEY)).toBe(false);
    running = ["deployment"];
    expect(await r.svc.reconcile()).toBe("scheduled");
  });
});

describe("the beta.89 transition: nothing is touched while the old updater may still be working (item 2)", () => {
  it("an unlabelled legacy helper that is still running means waiting_for_old_updater, and nothing is pulled or recreated", async () => {
    const r = rig({ world: newWorld({ helperLines: "TUGRA_PROBE legacyhelper=running\n" }) });
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.refreshCommands()).toHaveLength(0);
    expect(await r.svc.view()).toMatchObject({ reason: "waiting_for_old_updater", attempts: 0 });
    expect(r.redis.data.has(UPDATE_LOCK_KEY)).toBe(false);
    // an EXITED legacy helper no longer blocks
    const done = rig({ world: newWorld({ helperLines: "TUGRA_PROBE legacyhelper=exited\n" }) });
    expect(await done.svc.reconcile()).toBe("scheduled");
  });

  it("a watcher that never announced the lock is waited for until it is PROVEN idle: parked in BLPOP on an empty queue (status age proves nothing)", async () => {
    // a job that ended long ago does not make a busy watcher idle: no parked BLPOP means it is working
    const busy = rig({ init: { [UPDATE_STATUS_KEY]: JSON.stringify({ phase: "done", targetVersion: OWN, error: null }) } });
    busy.redis.parked = false;
    busy.redis.data.get(UPDATE_STATUS_KEY)!.exp = Date.now() + 10_000; // an hour old
    expect(await busy.svc.reconcile()).toBe("waiting");
    expect(busy.refreshCommands()).toHaveLength(0);
    expect(await busy.svc.view()).toMatchObject({ reason: "waiting_for_old_updater" });
    // a job that finished seconds ago but whose watcher is parked again IS idle
    const idle = rig({ init: { [UPDATE_STATUS_KEY]: JSON.stringify({ phase: "done", targetVersion: OWN, error: null }) } });
    idle.redis.data.get(UPDATE_STATUS_KEY)!.exp = Date.now() + 3600_000 - 5_000;
    expect(await idle.svc.reconcile()).toBe("scheduled");
    // parked but something is queued, or Redis will not say: not proven
    const queued = rig();
    queued.redis.queueLen = 1;
    expect(await queued.svc.reconcile()).toBe("waiting");
    const unknown = rig();
    unknown.redis.clientListFails = true;
    expect(await unknown.svc.reconcile()).toBe("waiting");
    // a lock-aware watcher announces itself: no evidence needed
    const aware = rig({ init: { [WATCHER_KEY]: '{"lock":true}' } });
    aware.redis.parked = false;
    expect(await aware.svc.reconcile()).toBe("scheduled");
  });

  it("a STOPPED legacy updater (container present, not running) does not block its own refresh: the queue is empty and no helper is active, so it is refreshed instead of waiting forever", async () => {
    const stopped = rig({ world: newWorld({ updater: { present: true, running: false, version: "0.1.0-beta.17" } }) });
    stopped.redis.parked = false; // nobody is parked in BLPOP: the old updater is not running
    expect(await stopped.svc.reconcile()).toBe("scheduled");
    expect(stopped.refreshCommands()).toHaveLength(1);
    // the same facts decide the owner's refresh
    const owner = rig({ world: newWorld({ updater: { present: true, running: false, version: "0.1.0-beta.17" } }) });
    owner.redis.parked = false;
    await owner.svc.reconcile();
    expect(await owner.svc.refreshNow()).not.toBe("unavailable");
    // ... but not when anything could still be working: a queued job, an active helper (ours or the legacy one), a running updater, an absent one
    const queued = rig({ world: newWorld({ updater: { present: true, running: false, version: "0.1.0-beta.17" } }) });
    queued.redis.parked = false;
    queued.redis.queueLen = 1;
    expect(await queued.svc.reconcile()).toBe("waiting");
    expect(queued.refreshCommands()).toHaveLength(0);
    expect(await queued.svc.view()).toMatchObject({ reason: "waiting_for_old_updater" });
    const legacyHelper = rig({ world: newWorld({ updater: { present: true, running: false, version: "0.1.0-beta.17" }, helperLines: "TUGRA_PROBE legacyhelper=running\n" }) });
    legacyHelper.redis.parked = false;
    expect(await legacyHelper.svc.reconcile()).toBe("waiting");
    const ownHelper = rig({ world: newWorld({ updater: { present: true, running: false, version: "0.1.0-beta.17" }, helperLines: `TUGRA_PROBE helper=${HID}:other-attempt:running:\n` }) });
    ownHelper.redis.parked = false;
    expect(await ownHelper.svc.reconcile()).toBe("waiting");
    expect(ownHelper.refreshCommands()).toHaveLength(0);
    const running = rig();
    running.redis.parked = false;
    expect(await running.svc.reconcile()).toBe("waiting"); // a running old updater that is not parked is busy
  });

  it("the stopped-updater allowance is re-checked UNDER the update lease: an updater that came back to life between the two probes blocks the refresh and the lease is released", async () => {
    const w = newWorld({ updater: { present: true, running: false, version: "0.1.0-beta.17" } });
    w.onProbe = (n) => {
      if (n === 2) w.updater = { ...w.updater, running: true };
    };
    const r = rig({ world: w });
    r.redis.parked = false;
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.refreshCommands()).toHaveLength(0);
    expect(r.redis.data.has(UPDATE_LOCK_KEY)).toBe(false);
    expect(await r.svc.view()).toMatchObject({ reason: "waiting_for_old_updater" });
  });

  it("the owner's refresh waits with the same reason while the old updater is not proven idle", async () => {
    const r = rig();
    r.redis.parked = false;
    await r.svc.reconcile(); // learn that the helper lags (and why nothing starts)
    expect(await r.svc.refreshNow()).toBe("unavailable");
    expect(await r.svc.view()).toMatchObject({ reason: "waiting_for_old_updater" });
    expect(r.refreshCommands()).toHaveLength(0);
  });
});

describe("ownership in Redis and the database (item 4)", () => {
  it("a pass that lost its pass lease writes and deletes NOTHING (a paused pass cannot wipe a newer attempt)", async () => {
    const r = rig();
    await r.svc.reconcile(); // restarting record
    const before = r.redis.data.get(CONVERGE_RECORD_KEY)!.v;
    at(VERIFY_AFTER_MS + 1000);
    recreated(r.world);
    (r.prisma.server.findFirst as jest.Mock).mockResolvedValue({ id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] });
    // while this pass is probing, its pass lease lapses and another pass takes it
    r.world.onProbe = () => r.redis.data.set(CONVERGE_PASS_KEY, { v: "pass:someone-else", exp: Date.now() + 600_000 });
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.redis.data.get(CONVERGE_RECORD_KEY)!.v).toBe(before); // untouched, not deleted
    expect(r.redis.data.get(CONVERGE_PASS_KEY)!.v).toBe("pass:someone-else"); // and the other holder's lease is not released
  });

  it("the record is deleted only if it is still the exact record this pass read (compare-and-delete)", async () => {
    const r = rig();
    await r.svc.reconcile();
    at(VERIFY_AFTER_MS + 1000);
    recreated(r.world);
    (r.prisma.server.findFirst as jest.Mock).mockResolvedValue({ id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] });
    const realGet = r.redis.get.getMockImplementation()!;
    let flipped = false;
    r.redis.get.mockImplementation(async (k: string) => {
      const v = await realGet(k);
      if (k === CONVERGE_RECORD_KEY && !flipped) {
        flipped = true;
        r.redis.data.set(CONVERGE_RECORD_KEY, { v: JSON.stringify({ ...JSON.parse(v!), attempts: 2 }), exp: null }); // a newer record lands right after the read
      }
      return v;
    });
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(JSON.parse(r.redis.data.get(CONVERGE_RECORD_KEY)!.v).attempts).toBe(2); // the newer record stands
  });

  it("the DATABASE is authoritative for the attempt budget: Redis cannot hand back attempts that were spent", async () => {
    const r = rig();
    r.world.db = { target: OWN, attempts: 3, phase: "failed", reason: "pull_failed", nextAt: new Date(Date.now() + 3600_000), gen: 7 };
    await r.svc.reconcile(); // Redis has no record: the durable one is what the pass sees (and waits on)
    expect(r.refreshCommands()).toHaveLength(0);
    expect(await r.svc.view()).toMatchObject({ state: "failed", attempts: 3 });
    // a Redis record that claims fewer attempts is corrected from the database
    r.redis.data.set(CONVERGE_RECORD_KEY, { v: JSON.stringify({ target: OWN, attempts: 1, phase: "failed", startedAt: null, scheduledAt: null, lastAttemptAt: null, nextAttemptAt: new Date(Date.now() + 3600_000).toISOString(), reason: "pull_failed", detail: null, helper: null, attemptId: null, services: ["tugra-updater"], containerId: null, manual: false }), exp: null });
    expect(await r.svc.view()).toMatchObject({ attempts: 3 });
  });

  it("every durable write names the generation it read: a newer generation (another pass wrote) stops this pass instead of being overwritten", async () => {
    const r = rig({ world: newWorld({ refreshExit: 4, refreshOut: "TUGRA_STEP error=pull-updater\n" }) });
    r.world.onRefresh = () => {
      r.world.db.gen += 5; // another process wrote the durable row while the refresh script was running
    };
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.world.db).toMatchObject({ attempts: 0, phase: null }); // the stale writer did not land
  });

  it("the update lease is released with its own token only", async () => {
    const r = rig({ world: newWorld({ refreshExit: 4, refreshOut: "TUGRA_STEP error=pull-updater\n" }) });
    r.redis.releaseLease.mockClear();
    await r.svc.reconcile();
    const calls = r.redis.releaseLease.mock.calls.filter((c) => c[0] === UPDATE_LOCK_KEY);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(String(c[1])).toMatch(/^converge:[0-9a-f]{16}$/);
  });
});

describe("adoption after a Redis loss uses the helper's own labels (item 7)", () => {
  const live = (services: string, target = OWN) => `TUGRA_PROBE helper=${HID}:abcdef0123456789:running:0\nTUGRA_PROBE helperlabels=${HID}:${target}:${services}\n`;

  it("the target release and the EXACT service list come from the labels, not from what still looks behind", async () => {
    // the helper already replaced the updater with a stopped current-version container; only the agent still looks behind
    const w = newWorld({ helperLines: live("tugra-updater,agent") });
    w.updater = { present: true, running: false, version: OWN };
    const r = rig({ world: w });
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.record()).toMatchObject({ phase: "restarting", attemptId: "abcdef0123456789", services: ["tugra-updater", "agent"], containerId: HID });
    // the helper ends; the stopped updater is NOT mistaken for success
    r.world.helperLines = `TUGRA_PROBE helper=${HID}:abcdef0123456789:exited:0\nTUGRA_PROBE helperlabels=${HID}:${OWN}:tugra-updater,agent\n`;
    r.world.agent = { present: true, running: true, version: OWN };
    (r.prisma.server.findFirst as jest.Mock).mockResolvedValue({ id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] });
    at(VERIFY_AFTER_MS + 1000);
    await r.svc.reconcile();
    expect(r.record()).not.toBeNull();
    expect(await r.svc.view()).not.toMatchObject({ state: "current" });
  });

  it("a helper started for ANOTHER release, or without labels, is not adopted", async () => {
    const other = rig({ world: newWorld({ helperLines: live("agent", "0.1.0-beta.19") }) });
    expect(await other.svc.reconcile()).toBe("scheduled"); // a normal attempt: the foreign helper is not ours to adopt
    const bare = rig({ world: newWorld({ helperLines: `TUGRA_PROBE helper=${HID}:abcdef0123456789:running:0\n` }) });
    expect(await bare.svc.reconcile()).toBe("scheduled");
  });
});


describe("round 3", () => {
  it("a retry does NOT drop an unresolved agent when its digest is unavailable and the updater can be refreshed: the agent stays under verification", async () => {
    // both lag; the manifest has no agent digest for this platform: only the updater can be refreshed now
    const r = rig({ entry: { status: "ok", channel: "beta", entry: { version: OWN, imageDigests: { updater: U }, hostFilesDigest: H, agentSha256: { arm64: A_ARM } } }, world: newWorld({ refreshOut: "TUGRA_STEP container=" + HID + "\nTUGRA_STEP scheduled=tugra-updater\n" }) });
    expect(await r.svc.reconcile()).toBe("scheduled");
    expect(r.refreshCommands()[0]).not.toContain('pull_release "$AGENT_REPO"');
    expect(r.record()).toMatchObject({ phase: "restarting", services: expect.arrayContaining(["tugra-updater", "agent"]) });
    // the updater comes up on the release; the agent is still behind: NOT current
    r.world.updater = { present: true, running: true, version: OWN };
    at(VERIFY_AFTER_MS + 1000);
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.record()).not.toBeNull();
    expect(await r.svc.view()).not.toMatchObject({ state: "current" });
    // a later retry that still has no digest keeps it too
    at(VERIFY_AFTER_MS + 1000 + BACKOFF_MS[0] + 5000);
    await r.svc.reconcile();
    expect(r.record()).toMatchObject({ services: expect.arrayContaining(["agent"]) });
  });

  it("Redis loss during a retry keeps the attempt budget: a durable row for this release with a COUNT but no phase is restored", async () => {
    const r = rig();
    r.world.db = { target: OWN, attempts: 3, phase: null, reason: null, nextAt: null, gen: 4 };
    await r.svc.reconcile();
    // the pass sees attempts=3 (not a fresh budget): its next failure is attempt 4
    r.world.refreshExit = 4;
    r.world.refreshOut = "TUGRA_STEP error=pull-updater\n";
    r.redis.data.delete(CONVERGE_RECORD_KEY);
    at(10 * 3600_000);
    await r.svc.reconcile();
    expect(r.record()).toMatchObject({ phase: "failed", attempts: 4 });
    expect(r.world.db).toMatchObject({ attempts: 4, phase: "failed" });
  });

  it("a version-mismatch failure stores no image label text", async () => {
    const r = rig({ world: newWorld({ refreshExit: 4, refreshOut: "TUGRA_STEP error=version-mismatch\n" }) });
    await r.svc.reconcile();
    expect(JSON.stringify([r.record(), await r.svc.view()])).toContain("version_mismatch");
    expect((await r.svc.view()).detail).toBe("version-mismatch"); // the fixed code, never the image's label or repository
    expect(r.record().detail).toBe("version-mismatch");
  });
});
