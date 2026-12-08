import { StackConvergeService, isBehind } from "./stack-converge.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { AuditService } from "../audit/audit.service";
import type { RedisService } from "../redis/redis.service";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import type { LatestEntryResult, UpdateService } from "./update.service";
import { UPDATE_LOCK_KEY, UPDATE_STATUS_KEY } from "./updater.service";
import { CONVERGE_RECORD_KEY } from "./stack-converge.service";
import { BACKOFF_MS, MAX_ATTEMPTS, VERIFY_AFTER_MS } from "./updater-converge-state";

const U = "a".repeat(64);
const A_AMD = "b".repeat(64);
const A_ARM = "d".repeat(64);
const H = "c".repeat(64);
const OWN = "0.1.0-beta.20";

const savedVersion = process.env.TUGRA_VERSION;
const T0 = Date.parse("2026-12-08T10:00:00Z");
const at = (ms: number) => jest.setSystemTime(T0 + ms);
beforeEach(() => {
  process.env.TUGRA_VERSION = OWN;
  jest.useFakeTimers({ now: T0 });
});
afterEach(() => {
  jest.useRealTimers();
  if (savedVersion === undefined) delete process.env.TUGRA_VERSION;
  else process.env.TUGRA_VERSION = savedVersion;
});

const probeOut = (version: string | null, helper = "") => `${helper}TUGRA_PROBE updater=present\nTUGRA_PROBE version=${version ?? ""}\nTUGRA_PROBE image=ghcr.io/simeraycom/tugra-updater:${version ?? "latest"}\nTUGRA_PROBE running=true\n`;

interface Opts {
  configured?: boolean;
  local?: { id: string; arch: string | null; agentVersion: string | null; capabilities: string[] } | null;
  online?: boolean;
  updaterVersion?: string | null;
  updaterAbsent?: boolean;
  entry?: LatestEntryResult;
  refreshExit?: number;
  refreshOut?: string;
  probeThrows?: boolean;
  redisInit?: Record<string, string>;
  onRefresh?: () => void;
  /** Extra probe lines (what the restart helper left behind). */
  helperLines?: string;
}

function rig(o: Opts = {}) {
  const store = new Map<string, string>(Object.entries(o.redisInit ?? {}));
  const ttl = new Map<string, number | undefined>();
  const redis = {
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string, t?: number) => {
      store.set(k, v);
      ttl.set(k, t);
    }),
    del: jest.fn(async (...ks: string[]) => ks.forEach((k) => store.delete(k))),
    firstInWindow: jest.fn(async (k: string, t: number) => {
      if (store.has(k)) return false;
      store.set(k, "1");
      ttl.set(k, t);
      return true;
    }),
    expire: jest.fn(async (k: string, t: number) => {
      ttl.set(k, t);
    }),
  } as unknown as RedisService;
  const local = o.local === undefined ? { id: "srv1", arch: "x86_64", agentVersion: "0.1.0-beta.18", capabilities: ["deploy", "logs"] } : o.local;
  const prisma = { server: { findFirst: jest.fn().mockResolvedValue(local) } } as unknown as PrismaService;
  const commands: string[] = [];
  const agentWs = {
    isOnline: jest.fn().mockReturnValue(o.online ?? true),
    sendCommand: jest.fn(async (_id: string, script: string) => {
      commands.push(script);
      if (!script.includes("TUGRA_PROBE")) o.onRefresh?.();
      if (script.includes("TUGRA_PROBE")) {
        if (o.probeThrows) throw new Error("agent offline");
        return { exitCode: 0, output: o.updaterAbsent ? "TUGRA_PROBE updater=absent" : probeOut(o.updaterVersion === undefined ? "0.1.0-beta.17" : o.updaterVersion, o.helperLines) };
      }
      return { exitCode: o.refreshExit ?? 0, output: o.refreshOut ?? "TUGRA_STEP hostfiles=applied\nTUGRA_STEP scheduled=tugra-updater,agent\n" };
    }),
  } as unknown as AgentWsServer;
  const entry: LatestEntryResult = o.entry ?? {
    status: "ok",
    channel: "beta",
    entry: { version: OWN, imageDigests: { updater: U }, hostFilesDigest: H, agentSha256: { amd64: A_AMD, arm64: A_ARM } },
  };
  const update = { isConfigured: jest.fn().mockReturnValue(o.configured ?? true), isForcedOff: jest.fn().mockReturnValue(false), verifyLatestEntry: jest.fn().mockResolvedValue(entry) } as unknown as UpdateService;
  const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const svc = new StackConvergeService(prisma, audit, redis, agentWs, update);
  const setProbe = (version: string | null, helperLines = "") => {
    o.updaterVersion = version;
    o.helperLines = helperLines;
  };
  const refreshCommands = () => commands.filter((c) => !c.includes("TUGRA_PROBE"));
  return { svc, redis, store, ttl, agentWs, audit, update, commands, refreshCommands, prisma, setProbe };
}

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
    expect(r.agentWs.sendCommand).toHaveBeenCalledTimes(2);
    const [, script, capability] = (r.agentWs.sendCommand as jest.Mock).mock.calls[1];
    expect(capability).toBe("deploy");
    expect(script).toContain(`'${U}'`); // updater index digest
    expect(script).toContain(`'${A_AMD}'`); // the x86_64 agent's per-platform digest, not the arm64 one
    expect(script).not.toContain(A_ARM);
    expect(script).toContain(`--apply-host-files "$VERSION" '${H}'`);
    expect(script).toContain("tugra-updater agent");
    expect(script).toContain(`VERSION='${OWN}'`);
    expect(r.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "instance_update.stack_converge", target: "srv1" }));
  });

  it("an arm64 local agent gets the arm64 platform digest", async () => {
    const r = rig({ local: { id: "srv1", arch: "aarch64", agentVersion: "0.1.0-beta.18", capabilities: ["deploy"] } });
    await r.svc.reconcile();
    expect(r.refreshCommands()[0]).toContain(`'${A_ARM}'`);
    expect(r.refreshCommands()[0]).not.toContain(A_AMD);
  });

  it("a refresh that was only SCHEDULED is not a success: a pass inside the verify window waits, one after it still seeing the old helper counts it failed and waits out the backoff", async () => {
    const r = rig();
    expect(await r.svc.reconcile()).toBe("scheduled");
    r.store.delete(UPDATE_LOCK_KEY); // the lock window passed
    at(30_000);
    expect(await r.svc.reconcile()).toBe("waiting"); // the helper has not had time yet
    expect(r.refreshCommands()).toHaveLength(1);
    at(VERIFY_AFTER_MS + 1000);
    expect(await r.svc.reconcile()).toBe("waiting"); // judged failed (old helper still there), next attempt not due
    expect(r.refreshCommands()).toHaveLength(1);
    const rec = JSON.parse(r.store.get(CONVERGE_RECORD_KEY) as string);
    expect(rec).toMatchObject({ phase: "failed", attempts: 1, reason: "recreate_not_applied" });
    expect(await r.svc.view()).toMatchObject({ state: "failed", attempts: 1, reason: "recreate_not_applied", maxAttempts: MAX_ATTEMPTS });
  });

  it("BOUNDED RETRY: each unconfirmed attempt is retried after its backoff, a helper's own error is the recorded reason, and after MAX_ATTEMPTS the hub gives up", async () => {
    const r = rig();
    let t = 0;
    expect(await r.svc.reconcile()).toBe("scheduled");
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      t += VERIFY_AFTER_MS + 1000;
      at(t);
      r.setProbe("0.1.0-beta.17", "TUGRA_PROBE helper=exited\nTUGRA_PROBE helperexit=1\nTUGRA_PROBE helperlog=Error response from daemon: Conflict. container name is already in use\n");
      r.store.delete(UPDATE_LOCK_KEY);
      expect(await r.svc.reconcile()).toBe("waiting"); // judged failed
      expect(JSON.parse(r.store.get(CONVERGE_RECORD_KEY) as string)).toMatchObject({ attempts: n, phase: "failed", reason: "helper_failed" });
      r.setProbe("0.1.0-beta.17");
      t += BACKOFF_MS[n - 1];
      at(t);
      expect(await r.svc.reconcile()).toBe("scheduled"); // the next attempt is due
      expect(r.refreshCommands()).toHaveLength(n + 1);
    }
    t += VERIFY_AFTER_MS + 1000;
    at(t);
    r.store.delete(UPDATE_LOCK_KEY);
    expect(await r.svc.reconcile()).toBe("gave-up");
    const rec = JSON.parse(r.store.get(CONVERGE_RECORD_KEY) as string);
    expect(rec).toMatchObject({ phase: "gave_up", attempts: MAX_ATTEMPTS, nextAttemptAt: null });
    expect(await r.svc.view()).toMatchObject({ state: "failed", attempts: MAX_ATTEMPTS, nextAttemptAt: null });
    // and it stays given up: no more refreshes however long it waits
    at(t + 7 * 24 * 3600_000);
    expect(await r.svc.reconcile()).toBe("gave-up");
    expect(r.refreshCommands()).toHaveLength(MAX_ATTEMPTS);
  });

  it("the helper's last output survives the probe that removes it: a probe BEFORE the verify point keeps the trace for the verdict", async () => {
    const r = rig();
    await r.svc.reconcile();
    r.store.delete(UPDATE_LOCK_KEY);
    at(20_000);
    r.setProbe("0.1.0-beta.17", "TUGRA_PROBE helper=exited\nTUGRA_PROBE helperexit=125\nTUGRA_PROBE helperlog=no such image\n");
    await r.svc.reconcile(); // too early to judge, but it read (and the probe removed) the helper
    r.setProbe("0.1.0-beta.17"); // the later probe finds no helper at all
    at(VERIFY_AFTER_MS + 5000);
    await r.svc.reconcile();
    expect(JSON.parse(r.store.get(CONVERGE_RECORD_KEY) as string)).toMatchObject({ reason: "helper_failed", detail: "no such image" });
  });

  it("success is what a later probe sees: the new release drops the record and the panel says current", async () => {
    const r = rig();
    await r.svc.reconcile();
    r.store.delete(UPDATE_LOCK_KEY);
    at(VERIFY_AFTER_MS + 1000);
    r.setProbe(OWN);
    // the agent reconnected on the new release too
    (r.prisma.server.findFirst as jest.Mock).mockResolvedValue({ id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] });
    expect(await r.svc.reconcile()).toBe("current");
    expect(r.store.has(CONVERGE_RECORD_KEY)).toBe(false);
    expect(await r.svc.view()).toMatchObject({ version: OWN, behind: false, state: "current" });
  });

  it("a new hub release starts afresh: a record (even a given-up one) for the previous release is ignored", async () => {
    const stale = { target: "0.1.0-beta.19", attempts: MAX_ATTEMPTS, phase: "gave_up", startedAt: null, scheduledAt: null, lastAttemptAt: null, nextAttemptAt: null, reason: "pull_failed", detail: null, helper: null, manual: false };
    const r = rig({ redisInit: { [CONVERGE_RECORD_KEY]: JSON.stringify(stale) } });
    expect(await r.svc.reconcile()).toBe("scheduled");
  });

  it("NEVER MID-JOB: an update that is queued/pulling/recreating, or a held update lock, blocks it (nothing but the probe is sent)", async () => {
    for (const phase of ["queued", "pulling", "recreating"]) {
      const r = rig({ redisInit: { [UPDATE_STATUS_KEY]: JSON.stringify({ phase, targetVersion: "0.1.0-beta.21", error: null }) } });
      expect(await r.svc.reconcile()).toBe("update-in-progress");
      expect(r.refreshCommands()).toHaveLength(0);
    }
    const locked = rig({ redisInit: { [UPDATE_LOCK_KEY]: "1" } });
    expect(await locked.svc.reconcile()).toBe("update-in-progress");
    expect(locked.refreshCommands()).toHaveLength(0);
    expect(locked.store.get(UPDATE_LOCK_KEY)).toBe("1"); // someone else's lock is never released by us
  });

  it("takes the update lock for the recreate window (no 'Update now' can slip in) and keeps it after a successful start", async () => {
    const r = rig();
    await r.svc.reconcile();
    expect(r.redis.firstInWindow).toHaveBeenCalledWith(UPDATE_LOCK_KEY, expect.any(Number));
    expect(r.store.has(UPDATE_LOCK_KEY)).toBe(true);
  });

  it("the update lock covers the WHOLE refresh (pulls + host files can take minutes) and is only then shortened to the recreate window", async () => {
    let held: { has: boolean; ttl: number | undefined } | undefined;
    const r = rig({ onRefresh: () => undefined });
    // while the (long) refresh script runs, the lock must still be there for at least as long as the script may take
    (r.agentWs.sendCommand as jest.Mock).mockImplementationOnce(async () => ({ exitCode: 0, output: probeOut("0.1.0-beta.17") })).mockImplementationOnce(async () => {
      held = { has: r.store.has(UPDATE_LOCK_KEY), ttl: r.ttl.get(UPDATE_LOCK_KEY) };
      return { exitCode: 0, output: "TUGRA_STEP scheduled=tugra-updater,agent\n" };
    });
    expect(await r.svc.reconcile()).toBe("scheduled");
    expect(held?.has).toBe(true);
    expect(held?.ttl).toBeGreaterThanOrEqual(12 * 60 + 60); // REFRESH_TIMEOUT (12 min) + margin: a lock that lapsed mid-script lets "Update now" slip in
    expect(r.redis.expire).toHaveBeenCalledWith(UPDATE_LOCK_KEY, expect.any(Number));
    const after = r.ttl.get(UPDATE_LOCK_KEY) as number;
    expect(after).toBeGreaterThanOrEqual(60);
    expect(after).toBeLessThanOrEqual(300);
    expect(r.store.has(UPDATE_LOCK_KEY)).toBe(true);
  });

  it("an agent that lags on an install WITHOUT an updater container is refreshed too (agent only, by its signed platform digest)", async () => {
    const r = rig({ updaterAbsent: true });
    expect(await r.svc.reconcile()).toBe("scheduled");
    const s = r.refreshCommands()[0];
    expect(s).toContain(`pull_release "$AGENT_REPO" '${A_AMD}'`);
    expect(s).toMatch(/"\$VERSION" agent 2>&1\)"/);
    expect(s).not.toContain("--apply-host-files");
  });

  it("a refresh that does not start: failure with the command's own reason recorded, lock released, retried after the first backoff", async () => {
    const r = rig({ refreshExit: 4, refreshOut: "TUGRA_STEP detail=no space left on device\nTUGRA_STEP error=pull-updater\n" });
    expect(await r.svc.reconcile()).toBe("failed");
    expect(r.store.has(UPDATE_LOCK_KEY)).toBe(false);
    const v = await r.svc.view();
    expect(v).toMatchObject({ version: "0.1.0-beta.17", behind: true, state: "failed", attempts: 1, reason: "pull_failed", detail: "no space left on device" });
    expect(Date.parse(v.nextAttemptAt as string)).toBe(T0 + BACKOFF_MS[0]);
    at(BACKOFF_MS[0] - 1000);
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(r.refreshCommands()).toHaveLength(1);
    at(BACKOFF_MS[0] + 1000);
    expect(await r.svc.reconcile()).toBe("failed"); // due again (the shim keeps failing)
    expect(r.refreshCommands()).toHaveLength(2);
  });

  it("a pass where the agent throws is a counted failure with a recorded reason, never an exception", async () => {
    const r = rig();
    (r.agentWs.sendCommand as jest.Mock).mockImplementationOnce(async () => ({ exitCode: 0, output: probeOut("0.1.0-beta.17") })).mockImplementationOnce(async () => {
      throw new Error("command timed out");
    });
    expect(await r.svc.reconcile()).toBe("failed");
    expect(await r.svc.view()).toMatchObject({ state: "failed", attempts: 1, reason: "agent_error" });
    expect(r.store.has(UPDATE_LOCK_KEY)).toBe(false);
  });

  it("the agent is only refreshed with a signed digest: a manifest for ANOTHER release gives the updater a plain-tag refresh and skips agent + host files", async () => {
    const r = rig({ entry: { status: "ok", channel: "beta", entry: { version: "0.1.0-beta.21", imageDigests: { updater: U }, agentSha256: { amd64: A_AMD }, hostFilesDigest: H } } });
    expect(await r.svc.reconcile()).toBe("scheduled");
    const s = r.refreshCommands()[0];
    expect(s).toContain(`pull_release "$UPD_REPO" ''`);
    expect(s).not.toContain("--apply-host-files");
    expect(s).not.toContain("pull_release \"$AGENT_REPO\"");
    expect(s).toMatch(/"\$VERSION" tugra-updater 2>&1\)"/);
  });

  it("an agent that lags with no digest for its platform (and a current updater) cannot be refreshed: no-digest, lock released", async () => {
    const r = rig({ updaterVersion: OWN, entry: { status: "ok", channel: "beta", entry: { version: OWN, agentSha256: { arm64: A_ARM } } } });
    expect(await r.svc.reconcile()).toBe("no-digest");
    expect(r.refreshCommands()).toHaveLength(0);
    expect(r.store.has(UPDATE_LOCK_KEY)).toBe(false);
  });

  it("nothing lags: only the read-only probe runs", async () => {
    const r = rig({ updaterVersion: OWN, local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] } });
    expect(await r.svc.reconcile()).toBe("current");
    expect(r.commands).toHaveLength(1);
    expect(r.commands[0]).toContain("TUGRA_PROBE");
    expect(r.redis.firstInWindow).not.toHaveBeenCalled();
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
    const absent = rig({ updaterAbsent: true, local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] } });
    expect(await absent.svc.reconcile()).toBe("current");
    const unknown = rig({ updaterVersion: null, local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] } });
    expect(await unknown.svc.reconcile()).toBe("current");
    expect(unknown.refreshCommands()).toHaveLength(0);
  });

  it("a probe that fails (agent hiccup) is reported, never throws, and changes nothing", async () => {
    const r = rig({ probeThrows: true });
    expect(await r.svc.reconcile()).toBe("probe-failed");
    expect(r.refreshCommands()).toHaveLength(0);
  });
});

describe("StackConvergeService.view (what the panel shows)", () => {
  it("unknown before any probe; refreshing right after the refresh was scheduled; behind with a waiting precondition says why", async () => {
    const r = rig({ probeThrows: true });
    expect(await r.svc.view()).toMatchObject({ version: null, behind: false, state: "unknown", checkedAt: null, step: null, reason: null, attempts: 0 });
    const ok = rig();
    await ok.svc.reconcile();
    const v = await ok.svc.view();
    expect(v).toMatchObject({ version: "0.1.0-beta.17", behind: true, state: "refreshing", step: "restarting" });
    expect(typeof v.checkedAt).toBe("string");
    // behind, then the agent drops: the panel names the cause instead of "the hub updates it by itself"
    const off = rig({ online: false });
    await off.svc.reconcile(); // nothing known yet: stays quiet
    expect(await off.svc.view()).toMatchObject({ state: "unknown", reason: null });
    const probed = rig();
    await probed.svc.reconcile();
    probed.store.delete(CONVERGE_RECORD_KEY);
    (probed.agentWs.isOnline as jest.Mock).mockReturnValue(false);
    await probed.svc.reconcile();
    expect(await probed.svc.view()).toMatchObject({ behind: true, state: "behind", reason: "agent_offline" });
  });

  it("while the script runs the panel says 'preparing' (no percentages); a record that never finished is a failure, not an eternal 'refreshing'", async () => {
    const r = rig();
    await r.svc.reconcile();
    const rec = JSON.parse(r.store.get(CONVERGE_RECORD_KEY) as string);
    r.store.set(CONVERGE_RECORD_KEY, JSON.stringify({ ...rec, phase: "running", scheduledAt: null, startedAt: new Date(T0).toISOString() }));
    expect(await r.svc.view()).toMatchObject({ state: "refreshing", step: "preparing" });
    at(15 * 60_000);
    expect(await r.svc.view()).toMatchObject({ state: "failed", reason: "agent_error" });
  });

  it("a restart that nothing confirmed for minutes shows as failed with the helper's reason (the agent could not even be probed)", async () => {
    const r = rig();
    await r.svc.reconcile();
    at(20 * 60_000);
    expect(await r.svc.view()).toMatchObject({ behind: true, state: "failed", reason: "recreate_not_applied" });
  });

  it("becomes current once the helper reports the hub's release (old attempt state is dropped)", async () => {
    const r = rig();
    await r.svc.reconcile();
    const next = rig({ updaterVersion: OWN, local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] }, redisInit: Object.fromEntries(r.store) });
    await next.svc.reconcile();
    expect(await next.svc.view()).toMatchObject({ version: OWN, behind: false, state: "current" });
  });
});

describe("StackConvergeService.refreshNow (the panel's one-click refresh)", () => {
  it("starts the same converge at once, resets a given-up count and runs in the background", async () => {
    const given = { target: OWN, attempts: MAX_ATTEMPTS, phase: "gave_up", startedAt: null, scheduledAt: null, lastAttemptAt: null, nextAttemptAt: null, reason: "pull_failed", detail: "boom", helper: null, manual: false };
    const r = rig({ redisInit: { [CONVERGE_RECORD_KEY]: JSON.stringify(given) } });
    expect(await r.svc.reconcile()).toBe("gave-up");
    expect(r.refreshCommands()).toHaveLength(0);
    expect(await r.svc.refreshNow()).toBe("started");
    expect(JSON.parse(r.store.get(CONVERGE_RECORD_KEY) as string)).toMatchObject({ phase: "running", attempts: 0, manual: true }); // visible right away
    expect(await r.svc.settled()).toBe("scheduled");
    expect(r.refreshCommands()).toHaveLength(1);
    expect(await r.svc.view()).toMatchObject({ state: "refreshing", step: "restarting", attempts: 0 });
  });

  it("ignores the backoff of an automatic retry and a failed manual run counts as attempt 1 again", async () => {
    const r = rig({ refreshExit: 4, refreshOut: "TUGRA_STEP error=pull-updater\n" });
    await r.svc.reconcile();
    expect(await r.svc.reconcile()).toBe("waiting");
    expect(await r.svc.refreshNow()).toBe("started");
    expect(await r.svc.settled()).toBe("failed");
    expect(r.refreshCommands()).toHaveLength(2);
    expect(await r.svc.view()).toMatchObject({ state: "failed", attempts: 1, reason: "pull_failed" });
  });

  it("works against a helper one release behind (it only needs the local agent, never the old updater)", async () => {
    const r = rig({ updaterVersion: "0.1.0-beta.19" });
    expect(await r.svc.refreshNow()).toBe("started");
    expect(await r.svc.settled()).toBe("scheduled");
    expect(r.refreshCommands()[0]).toContain(`VERSION='${OWN}'`);
    expect(r.refreshCommands()[0]).toContain(`'${U}'`);
  });

  it("answers in-progress while a refresh runs or restarts, and current when the helper already is on the hub's release", async () => {
    const r = rig();
    await r.svc.reconcile(); // restarting
    expect(await r.svc.refreshNow()).toBe("in-progress");
    const cur = rig({ updaterVersion: OWN, local: { id: "srv1", arch: "x86_64", agentVersion: OWN, capabilities: ["deploy"] } });
    await cur.svc.reconcile(); // a fresh probe says current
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
    const r = rig({ redisInit: { [UPDATE_STATUS_KEY]: JSON.stringify({ phase: "pulling", targetVersion: "0.1.0-beta.21", error: null }) } });
    await r.svc.reconcile(); // learn that the helper lags
    expect(await r.svc.refreshNow()).toBe("started");
    expect(await r.svc.settled()).toBe("update-in-progress");
    expect(await r.svc.view()).toMatchObject({ state: "behind", reason: "update_in_progress", attempts: 0 });
    expect(r.refreshCommands()).toHaveLength(0);
  });
});
