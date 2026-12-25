import { AgentRolloutService } from "./agent-rollout.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { InstanceSettingsService } from "../instance/instance-settings.service";
import type { UpdateService } from "../update/update.service";
import type { AgentUpdateService } from "./agent-update.service";
import { InFlightService } from "../in-flight/in-flight.service";
import type { AuditService } from "../audit/audit.service";
import type { NotificationsService } from "../notifications/notifications.service";
import type { InFlightItem } from "../in-flight/in-flight.dto";

const ENTRY = { status: "ok" as const, channel: "stable", entry: { version: "0.2.0", agentSha256: { amd64: "aaa" } } };

type Row = { id: string; teamId: string; arch: string; agentVersion: string | null; status: "ONLINE" | "OFFLINE"; bulkProtected?: boolean };
const row = (id: string, agentVersion: string | null, status: Row["status"] = "ONLINE"): Row => ({ id, teamId: "t1", arch: "x86_64", agentVersion, status });

interface Req {
  target: string;
  createdAt: Date;
  meta: { to: string; phase?: string; error?: string };
  action?: string;
}

function make(opts: {
  autoUpdate?: boolean;
  agentAutoUpdate?: boolean | null;
  rows: Row[];
  verified?: unknown;
  applyStatus?: "sent" | "offline" | "skipped";
  hubBehind?: boolean;
  requests?: Req[];
  inFlight?: InFlightItem[];
  inFlightFails?: boolean;
}) {
  const rows = opts.rows;
  const requests: Req[] = opts.requests ?? [];
  const clock = { t: 0 };
  const prisma = {
    server: { findMany: jest.fn(async () => rows), findFirst: jest.fn(async () => null) },
    membership: { findMany: jest.fn(async () => [{ teamId: "owner-team" }]) },
    auditLog: {
      findMany: jest.fn(async (args: { where: { action: string | { in: string[] }; target: { in: string[] }; createdAt: { gte: Date } } }) =>
        requests
          .map((r) => ({ action: "agent.update.request", ...r }))
          .filter((r) => (typeof args.where.action === "string" ? args.where.action === r.action : args.where.action.in.includes(r.action)))
          .filter((r) => args.where.target.in.includes(r.target) && r.createdAt >= args.where.createdAt.gte),
      ),
    },
  } as unknown as PrismaService;
  const settings = { get: jest.fn(async () => ({ autoUpdate: opts.autoUpdate ?? true, agentAutoUpdate: opts.agentAutoUpdate ?? null })) } as unknown as InstanceSettingsService;
  const update = {
    verifyLatestEntry: jest.fn(async () => opts.verified ?? ENTRY),
    getStatus: jest.fn(async () => ({ updateAvailable: opts.hubBehind ?? false })),
  } as unknown as UpdateService;
  // A sent update is audited by the real service; the fake does the same at the test clock.
  const applyAuto = jest.fn(async (s: { id: string }) => {
    const status = opts.applyStatus ?? "sent";
    if (status === "sent") requests.push({ target: s.id, createdAt: new Date(clock.t), meta: { to: "0.2.0" } });
    return { serverId: s.id, status };
  });
  const agentUpdate = { applyAuto } as unknown as AgentUpdateService;
  const inFlight = {
    list: jest.fn(async () => {
      if (opts.inFlightFails) throw new Error("db down");
      return opts.inFlight ?? [];
    }),
  } as unknown as InFlightService;
  const audit = { log: jest.fn(async (e: { action: string; target: string; meta: { to: string } }) => { requests.push({ action: e.action, target: e.target, createdAt: new Date(clock.t), meta: e.meta }); }) } as unknown as AuditService;
  const fireForEvent = jest.fn().mockResolvedValue(undefined);
  const notifications = { fireForEvent } as unknown as NotificationsService;
  const svc = new AgentRolloutService(prisma, update, agentUpdate, settings, inFlight, audit, notifications);
  const tick = (t: number) => {
    clock.t = t;
    return svc.tick(t);
  };
  return { svc, rows, applyAuto, update, prisma, settings, requests, tick, audit, fireForEvent };
}

describe("AgentRolloutService", () => {
  const prev = process.env.TUGRA_VERSION;
  beforeEach(() => {
    process.env.TUGRA_VERSION = "0.2.0"; // the hub is on the published release
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.TUGRA_VERSION;
    else process.env.TUGRA_VERSION = prev;
  });

  it("does nothing, and reads no fleet, when 'Apply updates automatically' is off", async () => {
    const { svc, applyAuto, prisma } = make({ autoUpdate: false, rows: [row("a", "0.1.0")] });
    expect(await svc.tick()).toEqual({ action: "off" });
    expect(applyAuto).not.toHaveBeenCalled();
    expect(prisma.server.findMany).not.toHaveBeenCalled();
  });

  it("is idle, and fetches no manifest, when every agent is current", async () => {
    const { svc, update, applyAuto } = make({ rows: [row("a", "0.2.0"), row("b", null)] });
    expect(await svc.tick()).toEqual({ action: "idle" });
    expect(update.verifyLatestEntry).not.toHaveBeenCalled();
    expect(applyAuto).not.toHaveBeenCalled();
  });

  it("the agents have a switch of their own: off keeps them as they are while the hub updates itself, on rolls them out without it", async () => {
    const agentsOff = make({ autoUpdate: true, agentAutoUpdate: false, rows: [row("a", "0.1.0")] });
    expect(await agentsOff.svc.tick()).toEqual({ action: "off" });
    expect(agentsOff.applyAuto).not.toHaveBeenCalled();
    const agentsOn = make({ autoUpdate: false, agentAutoUpdate: true, rows: [row("a", "0.1.0")] });
    expect(await agentsOn.svc.tick()).toEqual({ action: "sent", serverId: "a" });
    const follows = make({ autoUpdate: false, agentAutoUpdate: null, rows: [row("a", "0.1.0")] });
    expect(await follows.svc.tick()).toEqual({ action: "off" }); // unset: the agents follow the hub's switch, as before
  });

  it("updates one agent per pass and waits for it to come back before starting the next", async () => {
    const { applyAuto, rows, tick } = make({ rows: [row("a", "0.1.0"), row("b", "0.1.0"), row("c", "0.1.0")] });
    const t0 = 1_000_000;
    expect(await tick(t0)).toEqual({ action: "sent", serverId: "a" });
    expect(await tick(t0 + 60_000)).toEqual({ action: "waiting-agent", serverId: "a" });
    expect(applyAuto).toHaveBeenCalledTimes(1);
    rows[0].agentVersion = "0.2.0"; // a reconnected on the new version
    expect(await tick(t0 + 120_000)).toEqual({ action: "sent", serverId: "b" });
    rows[1].agentVersion = "0.2.0";
    expect(await tick(t0 + 180_000)).toEqual({ action: "sent", serverId: "c" });
    rows[2].agentVersion = "0.2.0";
    expect(await tick(t0 + 240_000)).toEqual({ action: "idle" });
    expect(applyAuto.mock.calls.map((c) => (c[0] as { id: string }).id)).toEqual(["a", "b", "c"]);
  });

  it("an agent that reports its update failed stops the automatic rollout and tells its team once (a canary)", async () => {
    const { requests, tick, applyAuto, fireForEvent, update } = make({ rows: [row("a", "0.1.0"), row("b", "0.1.0")] });
    const t0 = 2_000_000;
    expect(await tick(t0)).toEqual({ action: "sent", serverId: "a" });
    requests.push({ action: "agent.update.failed", target: "a", createdAt: new Date(t0 + 90_000), meta: { to: "0.2.0", phase: "pull", error: "docker pull: boom" } });
    expect(await tick(t0 + 120_000)).toEqual({ action: "halted", serverId: "a", reason: "failed" });
    expect(await tick(t0 + 180_000)).toEqual({ action: "halted", serverId: "a", reason: "failed" });
    expect(applyAuto.mock.calls.map((c) => (c[0] as { id: string }).id)).toEqual(["a"]); // b is not touched
    expect(fireForEvent).toHaveBeenCalledTimes(2); // the team and the instance owner, once each
    expect(fireForEvent).toHaveBeenCalledWith("t1", "agent_rollout_halted", expect.objectContaining({ serverId: "a", version: "0.2.0", reason: "failed", phase: "pull", error: "docker pull: boom" }));
    expect(fireForEvent).toHaveBeenCalledWith("owner-team", "agent_rollout_halted", { serverId: "a", serverName: "a", version: "0.2.0", reason: "failed" });
    (update.verifyLatestEntry as jest.Mock).mockClear();
    await tick(t0 + 240_000);
    expect(update.verifyLatestEntry).not.toHaveBeenCalled(); // a halted rollout does not fetch the manifest
  });

  it("an agent that is not back on the new version after the settle time stops the rollout too", async () => {
    const { tick, applyAuto, fireForEvent } = make({ rows: [row("a", "0.1.0"), row("b", "0.1.0")] });
    const t0 = 5_000_000;
    expect(await tick(t0)).toEqual({ action: "sent", serverId: "a" });
    expect(await tick(t0 + 9 * 60_000)).toEqual({ action: "waiting-agent", serverId: "a" });
    expect(await tick(t0 + 11 * 60_000)).toEqual({ action: "halted", serverId: "a", reason: "not-back" });
    expect(applyAuto).toHaveBeenCalledTimes(1);
    expect(fireForEvent).toHaveBeenCalledWith("t1", "agent_rollout_halted", expect.objectContaining({ serverId: "a", reason: "not-back" }));
  });

  it("goes on by itself once the stuck agent is on the new version, or its server is protected from fleet-wide operations", async () => {
    const { rows, tick, applyAuto } = make({ rows: [row("a", "0.1.0"), row("b", "0.1.0"), row("c", "0.1.0")] });
    const t0 = 7_000_000;
    expect(await tick(t0)).toEqual({ action: "sent", serverId: "a" });
    expect(await tick(t0 + 11 * 60_000)).toMatchObject({ action: "halted", serverId: "a" });
    rows[0].agentVersion = "0.2.0"; // the owner updated it by hand
    expect(await tick(t0 + 12 * 60_000)).toEqual({ action: "sent", serverId: "b" });
    expect(await tick(t0 + 24 * 60_000)).toMatchObject({ action: "halted", serverId: "b" });
    rows[1].bulkProtected = true; // or left it out of the rollout
    expect(await tick(t0 + 25 * 60_000)).toEqual({ action: "sent", serverId: "c" });
    expect(applyAuto.mock.calls.map((c) => (c[0] as { id: string }).id)).toEqual(["a", "b", "c"]);
  });

  it("a stuck agent stops the rollout for its own team only", async () => {
    const { tick, applyAuto } = make({ rows: [row("a", "0.1.0"), row("b", "0.1.0"), { ...row("c", "0.1.0"), teamId: "t2" }] });
    const t0 = 4_000_000;
    expect(await tick(t0)).toEqual({ action: "sent", serverId: "a" });
    expect(await tick(t0 + 11 * 60_000)).toEqual({ action: "sent", serverId: "c" }); // another team carries on; b waits with a
    expect(applyAuto.mock.calls.map((c) => (c[0] as { id: string }).id)).toEqual(["a", "c"]);
  });

  it("stops for everyone once several teams are stuck on the release", async () => {
    const team = (id: string, teamId: string) => ({ ...row(id, "0.1.0"), teamId });
    const { tick, applyAuto } = make({ rows: [team("a", "t1"), team("b", "t2"), team("c", "t3"), team("d", "t4")] });
    const t0 = 8_000_000;
    expect(await tick(t0)).toEqual({ action: "sent", serverId: "a" });
    expect(await tick(t0 + 11 * 60_000)).toEqual({ action: "sent", serverId: "b" });
    expect(await tick(t0 + 22 * 60_000)).toEqual({ action: "sent", serverId: "c" });
    expect(await tick(t0 + 33 * 60_000)).toMatchObject({ action: "halted", serverId: "a" });
    expect(applyAuto).toHaveBeenCalledTimes(3);
  });

  it("never updates a protected server by itself", async () => {
    const { applyAuto, tick } = make({ rows: [{ ...row("a", "0.1.0"), bulkProtected: true } as Row, row("b", "0.1.0")] });
    expect(await tick(3_000_000)).toEqual({ action: "sent", serverId: "b" });
    expect(applyAuto.mock.calls.map((c) => (c[0] as { id: string }).id)).toEqual(["b"]);
  });


  it("waits while the hub is behind the published release, without fetching the manifest", async () => {
    const { svc, applyAuto, update } = make({ rows: [row("a", "0.1.0")], hubBehind: true });
    expect(await svc.tick()).toEqual({ action: "waiting-hub" });
    expect(applyAuto).not.toHaveBeenCalled();
    expect(update.verifyLatestEntry).not.toHaveBeenCalled();
  });

  it("also waits for the hub when the verified manifest is newer than the hub", async () => {
    process.env.TUGRA_VERSION = "0.1.5";
    const { svc, applyAuto } = make({ rows: [row("a", "0.1.0")] });
    expect(await svc.tick()).toEqual({ action: "waiting-hub" });
    expect(applyAuto).not.toHaveBeenCalled();
  });

  it("does not fetch the manifest every pass while the only agents behind are offline or out of attempts", async () => {
    const offline = make({ rows: [row("a", "0.1.0", "OFFLINE")] });
    await offline.svc.tick();
    await offline.svc.tick();
    expect(offline.update.verifyLatestEntry).not.toHaveBeenCalled();
    const old = new Date(0);
    const exhausted = make({
      rows: [row("a", "0.1.0")],
      requests: [1, 2, 3].map(() => ({ target: "a", createdAt: old, meta: { to: "0.2.0" } })),
    });
    const now = 3 * 60 * 60_000; // old enough to be settled, recent enough to count
    expect(await exhausted.svc.tick(now)).toMatchObject({ action: "halted", serverId: "a" }); // tries that did not take: the rollout waits for the owner
    expect(exhausted.update.verifyLatestEntry).not.toHaveBeenCalled();
  });

  it("keeps one-at-a-time across a hub restart: a fresh service still waits for an agent sent moments ago", async () => {
    const now = 9_000_000;
    const { svc, applyAuto } = make({
      rows: [row("a", "0.1.0", "OFFLINE"), row("b", "0.1.0")], // a is restarting onto the new version
      requests: [{ target: "a", createdAt: new Date(now - 2 * 60_000), meta: { to: "0.2.0" } }],
    });
    expect(await svc.tick(now)).toEqual({ action: "waiting-agent", serverId: "a" });
    expect(applyAuto).not.toHaveBeenCalled();
    expect(await svc.tick(now + 9 * 60_000)).toMatchObject({ action: "halted", serverId: "a", reason: "not-back" }); // past the settle time: stop, not move on
  });

  it("skips offline agents (they are retried once they reconnect) and reports no manifest as unavailable", async () => {
    const off = make({ rows: [row("a", "0.1.0", "OFFLINE")] });
    expect(await off.svc.tick()).toEqual({ action: "idle" });
    expect(off.applyAuto).not.toHaveBeenCalled();
    const noManifest = make({ rows: [row("a", "0.1.0")], verified: { status: "error", reason: "fetch" } });
    expect(await noManifest.svc.tick()).toEqual({ action: "unavailable" });
    expect(noManifest.applyAuto).not.toHaveBeenCalled();
  });

  it("a refused update (capability not granted) is not retried every pass, but is retried after the back-off", async () => {
    const { svc, applyAuto } = make({ rows: [row("a", "0.1.0"), row("b", "0.1.0")], applyStatus: "skipped" });
    expect(await svc.tick(1)).toEqual({ action: "idle" });
    expect(await svc.tick(2)).toEqual({ action: "idle" });
    expect(applyAuto.mock.calls.map((c) => (c[0] as { id: string }).id)).toEqual(["a", "b"]);
    expect(await svc.tick(2 * 60 * 60_000)).toEqual({ action: "idle" }); // an hour on, both are tried again
    expect(applyAuto).toHaveBeenCalledTimes(3);
  });

  it("only ever looks at remote servers that have an agent", async () => {
    const { svc, prisma } = make({ rows: [] });
    await svc.tick();
    const where = (prisma.server.findMany as jest.Mock).mock.calls[0][0].where;
    expect(where).toEqual({ isLocal: false, status: { not: "PENDING" } });
  });

  describe("work in flight", () => {
    const run: InFlightItem = { kind: "migration-run", id: "run1", label: "coolify.example.com", serverIds: ["a"], teamId: "t1", since: "2026-11-27T10:00:00.000Z" };

    it("skips a server with a migration running and carries on with the others", async () => {
      const { svc, applyAuto } = make({ rows: [row("a", "0.1.0"), row("b", "0.1.0")], inFlight: [run] });
      expect(await svc.tick(1)).toEqual({ action: "sent", serverId: "b" });
      expect(applyAuto.mock.calls.map((c) => (c[0] as { id: string }).id)).toEqual(["b"]);
    });

    it("says why when every server still behind is held, and updates none of them (no manifest fetch)", async () => {
      const { svc, applyAuto, update } = make({ rows: [row("a", "0.1.0")], inFlight: [run] });
      expect(await svc.tick(1)).toEqual({ action: "held", held: [{ serverId: "a", inFlight: [run] }] });
      expect(applyAuto).not.toHaveBeenCalled();
      expect(update.verifyLatestEntry).not.toHaveBeenCalled();
    });

    it("updates the held server on the pass after the work ended", async () => {
      const { svc, applyAuto } = make({ rows: [row("a", "0.1.0")], inFlight: [run] });
      expect((await svc.tick(1)).action).toBe("held");
      (svc as unknown as { inFlightSvc: { list: jest.Mock } }).inFlightSvc.list.mockResolvedValue([]);
      expect(await svc.tick(2)).toEqual({ action: "sent", serverId: "a" });
      expect(applyAuto).toHaveBeenCalledTimes(1);
    });

    it("work on a server that is already current does not matter", async () => {
      const { svc } = make({ rows: [row("a", "0.1.0"), row("b", "0.2.0")], inFlight: [{ ...run, serverIds: ["b"] }] });
      expect(await svc.tick(1)).toEqual({ action: "sent", serverId: "a" });
    });

    it("does nobody blind when the work cannot be read", async () => {
      const { svc, applyAuto } = make({ rows: [row("a", "0.1.0")], inFlightFails: true });
      expect(await svc.tick(1)).toEqual({ action: "unavailable" });
      expect(applyAuto).not.toHaveBeenCalled();
    });
  });
});
