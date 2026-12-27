import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { BulkService, planTargets, STOPPED_SKIP } from "./bulk.service";
import { unwrapHostScript } from "../common/host-exec";

describe("planTargets (bulk permission gating)", () => {
  const servers = [
    { id: "a", teamId: "t1" },
    { id: "b", teamId: "t2" },
  ];
  // t1 has the "bulk" permission (e.g. OWNER/ADMIN or a custom role granting it); t2 does not.
  const perms = new Map<string, Set<string>>([
    ["t1", new Set(["bulk", "monitors"])],
    ["t2", new Set(["monitors"])],
  ]);

  it("runs targets whose team has the required permission, skips the rest / unknown", () => {
    const out = planTargets(["a", "b", "ghost"], servers, perms, "bulk");
    expect(out.find((t) => t.serverId === "a")!.run).toBe(true); // has "bulk"
    expect(out.find((t) => t.serverId === "b")!.run).toBe(false); // lacks "bulk"
    expect(out.find((t) => t.serverId === "ghost")!.run).toBe(false); // unknown server
  });

  it("gates on the specific permission it is given", () => {
    const out = planTargets(["a", "b"], servers, perms, "monitors");
    expect(out.find((t) => t.serverId === "a")!.run).toBe(true); // has "monitors"
    expect(out.find((t) => t.serverId === "b")!.run).toBe(true); // has "monitors"
  });
});

describe("protected servers sit out fleet-wide operations", () => {
  it("planTargets skips a protected server only when asked to, and says why", () => {
    const servers = [{ id: "a", teamId: "t1", bulkProtected: true }, { id: "b", teamId: "t1", bulkProtected: false }];
    const perms = new Map([["t1", new Set(["bulk"])]]);
    expect(planTargets(["a", "b"], servers, perms, "bulk", { skipProtected: true })).toEqual([
      { serverId: "a", run: false, protected: true },
      { serverId: "b", run: true },
    ]);
    expect(planTargets(["a"], servers, perms, "bulk")).toEqual([{ serverId: "a", run: true }]); // a single, deliberate action still runs
  });

  it("a bulk command records a protected server as skipped with the reason and never sends it the command", async () => {
    const created: Record<string, unknown>[] = [];
    const prisma = {
      server: { findMany: jest.fn().mockResolvedValue([{ id: "a", teamId: "t1", bulkProtected: true }, { id: "b", teamId: "t1", bulkProtected: false }]) },
      bulkOperation: { create: jest.fn().mockResolvedValue({ id: "op1" }) },
      bulkTask: {
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => (created.push(data), { id: `task-${data.serverId}` })),
        findUnique: jest.fn(async () => null),
        update: jest.fn(),
      },
    };
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(["bulk"])]])) };
    const audit = { log: jest.fn() };
    const svc = new BulkService(prisma as never, access as never, audit as never, { sendCommand: jest.fn() } as never, { get: jest.fn() } as never);
    await svc.run("u1", ["a", "b"], "uptime");
    expect(created).toEqual([
      { opId: "op1", serverId: "a", status: "SKIPPED", output: "skipped: this server is protected from fleet-wide operations" },
      { opId: "op1", serverId: "b", status: "PENDING" },
    ]);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ meta: { command: "uptime", total: 2, run: 1, protected: 1 } }));
  });
});

describe("BulkService.runTask: the command is about the SERVER, not the agent's container", () => {
  it("runs in the host's namespaces (df, free, uptime, systemctl, hostname answer for the box), under the bulk capability, bounded just under the command timeout", async () => {
    const tasks = new Map<string, Record<string, unknown>>([["t1", { id: "t1", serverId: "srv1" }]]);
    const prisma = {
      bulkTask: {
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) => tasks.get(where.id)),
        update: jest.fn(async () => undefined),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
    };
    const sendCommand = jest.fn(async () => ({ exitCode: 0, output: "ok" }));
    const config = { get: jest.fn((k: string) => (k === "BULK_COMMAND_TIMEOUT_MS" ? 120_000 : undefined)) };
    const svc = new BulkService(prisma as never, {} as never, {} as never, { sendCommand } as never, config as never);
    await (svc as unknown as { runTask(id: string, c: string): Promise<void> }).runTask("t1", "df -h / && free -h");
    const [srv, sent, cap, timeout] = sendCommand.mock.calls[0] as unknown as [string, string, string, number];
    expect(srv).toBe("srv1");
    expect(cap).toBe("bulk");
    expect(timeout).toBe(120_000);
    expect(sent).toContain("nsenter -t 1 -m");
    expect(sent).toContain("timeout -k 5 115 nsenter"); // the helper's own deadline: 5 s under the command's
    expect(unwrapHostScript(sent)).toBe("df -h / && free -h");
    expect(sent).not.toContain("df -h"); // the command travels encoded, never as text on the agent's shell line
  });
});

describe("BulkService.stop", () => {
  interface Task { id: string; opId: string; serverId: string; status: string; output?: string }
  function make(over: { statuses?: string[]; actorId?: string; kind?: string; perms?: string[] } = {}) {
    const tasks: Task[] = (over.statuses ?? ["DONE", "RUNNING", "PENDING", "PENDING"]).map((status, i) => ({ id: `t${i}`, opId: "op1", serverId: `s${i}`, status }));
    const op = { id: "op1", actorId: over.actorId ?? "u1", kind: over.kind ?? "command", cancelRequestedAt: null as Date | null };
    const prisma = {
      server: { findMany: jest.fn(async () => tasks.map((t) => ({ id: t.serverId, teamId: "t1" }))) },
      bulkOperation: {
        findUnique: jest.fn(async () => ({ ...op, tasks })),
        updateMany: jest.fn(async ({ data }: { data: { cancelRequestedAt: Date } }) => (op.cancelRequestedAt ? { count: 0 } : (Object.assign(op, data), { count: 1 }))),
      },
      bulkTask: {
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) => tasks.find((t) => t.id === where.id)),
        findMany: jest.fn(async () => tasks.map(({ serverId, status }) => ({ serverId, status }))),
        update: jest.fn(),
        updateMany: jest.fn(async ({ where, data }: { where: { id?: string; status: string }; data: Partial<Task> }) => {
          const hit = tasks.filter((t) => t.status === where.status && (!where.id || t.id === where.id));
          hit.forEach((t) => Object.assign(t, data));
          return { count: hit.length };
        }),
      },
    };
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(over.perms ?? ["bulk"])]])) };
    const audit = { log: jest.fn() };
    const sendCommand = jest.fn(async () => ({ exitCode: 0, output: "ok" }));
    const svc = new BulkService(prisma as never, access as never, audit as never, { sendCommand } as never, { get: jest.fn() } as never);
    return { svc, tasks, op, audit, sendCommand };
  }

  it("skips the servers the run has not reached, leaves the ones at work alone, and says which is which", async () => {
    const { svc, tasks, op, audit } = make();
    const r = await svc.stop("u1", "op1");
    expect(r).toEqual({ opId: "op1", stopped: true, tasks: [{ serverId: "s0", status: "DONE" }, { serverId: "s1", status: "RUNNING" }, { serverId: "s2", status: "SKIPPED" }, { serverId: "s3", status: "SKIPPED" }] });
    expect(tasks[2].output).toBe(STOPPED_SKIP);
    expect(op.cancelRequestedAt).toBeInstanceOf(Date);
    expect(audit.log.mock.calls).toEqual([[{ actor: "u1", action: "bulk.stop", target: "op1", meta: { total: 4, skipped: 2 } }]]);
  });

  it("asked for twice, or for a run that is over, changes nothing and records nothing more", async () => {
    const { svc, audit } = make();
    await svc.stop("u1", "op1");
    expect(await svc.stop("u1", "op1")).toMatchObject({ stopped: false });
    expect(audit.log).toHaveBeenCalledTimes(1);
    const over = make({ statuses: ["DONE", "FAILED"] });
    expect(await over.svc.stop("u1", "op1")).toMatchObject({ stopped: false });
    expect(over.audit.log).not.toHaveBeenCalled();
    expect(over.op.cancelRequestedAt).toBeNull();
  });

  it("a server that was skipped is never sent the command", async () => {
    const { svc, sendCommand, tasks } = make({ statuses: ["PENDING"] });
    await svc.stop("u1", "op1");
    await (svc as unknown as { runTask(id: string, c: string): Promise<void> }).runTask("t0", "uptime");
    expect(sendCommand).not.toHaveBeenCalled();
    expect(tasks[0].status).toBe("SKIPPED");
  });

  it("is refused to anyone but the starter, to a starter who may no longer run commands, and for another kind of operation", async () => {
    for (const over of [{ actorId: "u2" }, { perms: ["servers:ops"] }]) {
      const { svc, tasks } = make(over);
      await expect(svc.stop("u1", "op1")).rejects.toBeInstanceOf(ForbiddenException);
      expect(tasks.filter((t) => t.status === "PENDING")).toHaveLength(2);
    }
    await expect(make({ kind: "import" }).svc.stop("u1", "op1")).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("BulkService.get", () => {
  const task = (serverId: string, status = "DONE", output: string | null = `out of ${serverId}`) => ({ id: `t-${serverId}`, opId: "op1", serverId, status, exitCode: status === "DONE" ? 0 : null, output });
  const SERVERS = [{ id: "s1", teamId: "t1" }, { id: "s2", teamId: "t2" }];
  function make(teams: string[], over: { kind?: string; tasks?: ReturnType<typeof task>[]; servers?: typeof SERVERS; permission?: string } = {}) {
    const op = { id: "op1", actorId: "u1", kind: over.kind ?? "command", command: "env", migrationTokenHash: "h", migrationTokenExpiresAt: null, tasks: over.tasks ?? [task("s1"), task("s2")] };
    const prisma = {
      server: { findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => (over.servers ?? SERVERS).filter((s) => where.id.in.includes(s.id))) },
      bulkOperation: { findUnique: jest.fn(async () => op) },
    };
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map(teams.map((t) => [t, new Set([over.permission ?? "bulk"])]))) };
    return { op, svc: new BulkService(prisma as never, access as never, {} as never, {} as never, {} as never) };
  }

  it("shows everything but the token columns while the starter may run commands on every server", async () => {
    const { svc, op } = make(["t1", "t2"]);
    expect(await svc.get("u1", "op1")).toEqual({ id: "op1", actorId: "u1", kind: "command", command: "env", tasks: op.tasks });
  });

  it("keeps back, and marks, what a server printed once the starter may no longer run commands there or it is gone", async () => {
    for (const { svc, op } of [make(["t1"]), make(["t1"], { servers: [SERVERS[0]] })]) {
      const [one, two] = (await svc.get("u1", "op1")).tasks;
      expect(one).toEqual(op.tasks[0]);
      expect(two).toEqual({ ...op.tasks[1], output: null, withheld: true });
    }
  });

  it("reads as no such operation when none of the servers it reached is left to the starter; another permission does not count", async () => {
    await expect(make([]).svc.get("u1", "op1")).rejects.toBeInstanceOf(NotFoundException);
    await expect(make(["t1", "t2"], { permission: "servers:ops" }).svc.get("u1", "op1")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("is still shown, without output, when all its servers were removed", async () => {
    expect((await make(["t1"], { servers: [] }).svc.get("u1", "op1")).tasks).toMatchObject([{ output: null, withheld: true }, { output: null, withheld: true }]);
  });

  it("a server that was skipped keeps its line and reason, also when no other was reached", async () => {
    const skipped = [task("s2", "SKIPPED", STOPPED_SKIP)];
    expect((await make(["t1"], { tasks: skipped }).svc.get("u1", "op1")).tasks).toEqual(skipped);
    expect((await make(["t1"], { tasks: [task("s1"), ...skipped] }).svc.get("u1", "op1")).tasks).toEqual([task("s1"), ...skipped]);
  });

  it("leaves an import to its own rules, and stays closed to anyone but the starter", async () => {
    const { svc, op } = make([], { kind: "import" });
    expect((await svc.get("u1", "op1")).tasks).toEqual(op.tasks);
    await expect(make(["t1", "t2"]).svc.get("u2", "op1")).rejects.toBeInstanceOf(ForbiddenException);
  });
});
