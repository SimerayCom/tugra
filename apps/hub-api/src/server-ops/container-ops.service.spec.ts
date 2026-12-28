import { BadRequestException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { ContainerOpsService, containerActionScript, type ContainerAction } from "./container-ops.service";
import { FIXED_OPS } from "./fixed-ops";
import { shortSha } from "./patch-apply-op";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { LogStreamService } from "../agent-gateway/log-stream.service";
import { ContainerMetricsService } from "../metrics/container-metrics.service";
import type { CryptoService } from "../crypto/crypto.service";
import { firstValueFrom, of, toArray } from "rxjs";

const audit = { log: jest.fn() } as unknown as AuditService;
const server = { id: "s1", teamId: "t1" };

// `docker ps -a` output the agent returns: nginx (foreign, stopped), a managed db (running), Tugra's own
// hub (running). kind is derived from the name by resolveContainerLabel, so no app/db rows are needed.
const PS_OUTPUT = "nginx\texited\ntugra_db_x\trunning\ntugra-hub-api-1\trunning";
// A sendCommand mock that answers the `docker ps -a` inventory call with PS_OUTPUT and every other command
// (the actual lifecycle action) with `result`. action() lists first, then runs the command.
function sendMock(result: { exitCode: number; output: string } = { exitCode: 0, output: "" }) {
  return jest.fn().mockImplementation((_s: string, cmd: string) =>
    Promise.resolve(cmd.includes("ps -a") ? { exitCode: 0, output: PS_OUTPUT } : result),
  );
}

function make(over: {
  requirePermission?: jest.Mock;
  isOnline?: jest.Mock;
  forServer?: jest.Mock;
  stream?: jest.Mock;
  sendCommand?: jest.Mock;
  sendOp?: jest.Mock;
  features?: string[];
  stateFindMany?: jest.Mock;
  apps?: unknown[];
  app?: unknown;
} = {}) {
  const prisma = {
    server: { findUnique: jest.fn().mockResolvedValue(server) },
    application: { findMany: jest.fn().mockResolvedValue(over.apps ?? []), findUnique: jest.fn().mockResolvedValue(over.app ?? null) },
    sharedVariable: { findMany: jest.fn().mockResolvedValue([]) },
    projectVariable: { findMany: jest.fn().mockResolvedValue([]) },
    environmentVariable: { findMany: jest.fn().mockResolvedValue([]) },
    appRunSecrets: { findUnique: jest.fn().mockResolvedValue(null) },
    database: { findMany: jest.fn().mockResolvedValue([]) },
    // list() joins ContainerState for crash/health badges; default empty so existing list() tests stay bare.
    containerState: { findMany: over.stateFindMany ?? jest.fn().mockResolvedValue([]) },
  } as unknown as PrismaService;
  const access = { requirePermission: over.requirePermission ?? jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
  const agentWs = {
    isOnline: over.isOnline ?? jest.fn().mockReturnValue(true),
    sendCommand: over.sendCommand ?? sendMock(),
    sendOp: over.sendOp ?? jest.fn(),
    supportsOp: (_s: string, op: string) => (over.features ?? []).includes(`op:${op}`),
    agentSupports: (_s: string, f: string) => (over.features ?? []).includes(f),
  } as unknown as AgentWsServer;
  const logStream = { stream: over.stream ?? jest.fn().mockReturnValue({ pipe: jest.fn() }) } as unknown as LogStreamService;
  const containerMetrics = {
    forServer:
      over.forServer ??
      jest.fn().mockResolvedValue({
        containers: [
          { name: "nginx", kind: "other" },
          { name: "tugra_db_x", kind: "db" },
          { name: "tugra-hub-api-1", kind: "system" },
        ],
      }),
  } as unknown as ContainerMetricsService;
  const crypto = { decrypt: (v: string) => v, encrypt: (v: string) => v } as unknown as CryptoService;
  return new ContainerOpsService(prisma, access, audit, agentWs, logStream, containerMetrics, crypto);
}

describe("ContainerOpsService", () => {
  it("streams a container that is actually on the host (writer) and audits", async () => {
    const stream = jest.fn().mockReturnValue({ pipe: jest.fn() });
    (audit.log as jest.Mock).mockClear();
    const svc = make({ stream });
    await svc.streamLogs("u1", "s1", "nginx", { tail: 100 });
    expect(stream).toHaveBeenCalledWith("s1", "nginx", expect.objectContaining({ follow: true }));
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.container.logs.stream" }));
  });

  it("hides the write-only values of the app a container belongs to, live and in the download", async () => {
    const forServer = jest.fn().mockResolvedValue({ containers: [{ name: "tugra_a1", kind: "app", resourceId: "a1" }] });
    const app = { id: "a1", teamId: "t1", environmentId: "e1", envEnc: JSON.stringify({ PW: "nobody-reads-this" }), writeOnlyEnv: ["PW"] };
    const svc = make({ forServer, app, stream: jest.fn(() => of({ chunk: "pw nobody-reads-this" })) });
    const live = await firstValueFrom((await svc.streamLogs("u1", "s1", "tugra_a1", {})).pipe(toArray()));
    const file = await firstValueFrom((await svc.downloadLogs("u1", "s1", "tugra_a1", {})).stream.pipe(toArray()));
    expect([live, file]).toEqual([[{ chunk: "pw ••••" }], [{ chunk: "pw ••••" }]]);
  });

  it("rejects a container that is NOT in the host inventory (no arbitrary target)", async () => {
    const stream = jest.fn();
    await expect(make({ stream }).streamLogs("u1", "s1", "someone-elses-db", {})).rejects.toBeInstanceOf(BadRequestException);
    expect(stream).not.toHaveBeenCalled();
  });

  it("rejects an invalid container name before touching the inventory", async () => {
    const forServer = jest.fn();
    await expect(make({ forServer }).streamLogs("u1", "s1", "bad name; rm -rf", {})).rejects.toBeInstanceOf(BadRequestException);
    expect(forServer).not.toHaveBeenCalled();
  });

  it("rejects a non-writer (servers:ops required)", async () => {
    const requirePermission = jest.fn().mockRejectedValue(new ForbiddenException());
    await expect(make({ requirePermission }).streamLogs("u1", "s1", "nginx", {})).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("rejects when the agent is offline", async () => {
    const isOnline = jest.fn().mockReturnValue(false);
    await expect(make({ isOnline }).streamLogs("u1", "s1", "nginx", {})).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("restarts a container and audits", async () => {
    const sendCommand = sendMock();
    (audit.log as jest.Mock).mockClear();
    await make({ sendCommand }).action("u1", "s1", "tugra_db_x", "restart");
    expect(sendCommand).toHaveBeenCalledWith("s1", "docker restart tugra_db_x", "bulk", expect.any(Number));
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.container.restart" }));
  });

  it("starts a STOPPED container (the metrics inventory can't see it; the live ps -a list can)", async () => {
    const sendCommand = sendMock();
    (audit.log as jest.Mock).mockClear();
    await make({ sendCommand }).action("u1", "s1", "nginx", "start"); // nginx is `exited` in PS_OUTPUT
    expect(sendCommand).toHaveBeenCalledWith("s1", "docker start nginx", "bulk", expect.any(Number));
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.container.start" }));
  });

  it("force-removes a FOREIGN container when the name is confirmed", async () => {
    const sendCommand = sendMock();
    await make({ sendCommand }).action("u1", "s1", "nginx", "remove", "nginx");
    expect(sendCommand).toHaveBeenCalledWith("s1", "docker rm -f nginx", "bulk", expect.any(Number));
  });

  it("THROWS and does not audit success when the docker command exits non-zero", async () => {
    // sendCommand resolves even on a non-zero exit (the command ran but failed) — the action must not
    // report success, or the 200 + UI toast would lie. (The ps -a listing still succeeds.)
    const sendCommand = sendMock({ exitCode: 1, output: "Error response from daemon" });
    (audit.log as jest.Mock).mockClear();
    await expect(make({ sendCommand }).action("u1", "s1", "tugra_db_x", "restart")).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("refuses to remove a MANAGED (db/app) container — steer to resource delete", async () => {
    const sendCommand = sendMock();
    await expect(make({ sendCommand }).action("u1", "s1", "tugra_db_x", "remove", "tugra_db_x")).rejects.toBeInstanceOf(BadRequestException);
    expect(sendCommand).not.toHaveBeenCalledWith("s1", "docker rm -f tugra_db_x", "bulk", expect.any(Number)); // guard fired; action never ran
  });

  it("treats a compose app's container under its own name as managed: not removable here, a foreign one still is", async () => {
    const apps = [{ id: "a1", name: "Shop", source: "COMPOSE", composeAdopt: null }];
    const stateFindMany = jest.fn().mockResolvedValue([{ containerName: "nginx", composeProject: "tugra_a1" }]);
    const sendCommand = sendMock();
    await expect(make({ apps, stateFindMany, sendCommand }).action("u1", "s1", "nginx", "remove", "nginx")).rejects.toThrow(BadRequestException);
    expect(sendCommand).toHaveBeenCalledTimes(1); // the listing only
    const foreign = jest.fn().mockResolvedValue([{ containerName: "nginx", composeProject: "blog" }]);
    await expect(make({ apps, stateFindMany: foreign }).action("u1", "s1", "nginx", "remove", "nginx")).resolves.toBeUndefined();
  });

  it("refuses remove without a matching name confirmation", async () => {
    const sendCommand = sendMock();
    await expect(make({ sendCommand }).action("u1", "s1", "nginx", "remove", "wrong")).rejects.toBeInstanceOf(BadRequestException);
    expect(sendCommand).not.toHaveBeenCalledWith("s1", "docker rm -f nginx", "bulk", expect.any(Number));
  });

  it("never acts on Tugra's own control-plane containers", async () => {
    const sendCommand = sendMock();
    await expect(make({ sendCommand }).action("u1", "s1", "tugra-hub-api-1", "stop")).rejects.toBeInstanceOf(BadRequestException);
    expect(sendCommand).not.toHaveBeenCalledWith("s1", "docker stop tugra-hub-api-1", "bulk", expect.any(Number));
  });

  it("rejects an action on a container that isn't on the host at all", async () => {
    const sendCommand = sendMock();
    await expect(make({ sendCommand }).action("u1", "s1", "ghost", "restart")).rejects.toBeInstanceOf(BadRequestException);
    expect(sendCommand).not.toHaveBeenCalledWith("s1", "docker restart ghost", "bulk", expect.any(Number));
  });

  it("rejects a non-writer (servers:ops required) for actions", async () => {
    const requirePermission = jest.fn().mockRejectedValue(new ForbiddenException());
    await expect(make({ requirePermission }).action("u1", "s1", "nginx", "restart")).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("rejects an action when the agent is offline (before any command)", async () => {
    const isOnline = jest.fn().mockReturnValue(false);
    const sendCommand = sendMock();
    await expect(make({ isOnline, sendCommand }).action("u1", "s1", "nginx", "restart")).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(sendCommand).not.toHaveBeenCalled();
  });
});

describe("ContainerOpsService.list (host-wide incl. stopped)", () => {
  it("returns every container with its state + resolved kind", async () => {
    const r = await make().list("u1", "s1");
    const names = r.containers.map((c) => c.name).sort();
    expect(names).toEqual(["nginx", "tugra-hub-api-1", "tugra_db_x"]);
    const nginx = r.containers.find((c) => c.name === "nginx")!;
    expect(nginx.state).toBe("exited");
    expect(nginx.kind).toBe("other");
    expect(r.containers.find((c) => c.name === "tugra_db_x")!.kind).toBe("db");
    expect(r.containers.find((c) => c.name === "tugra-hub-api-1")!.kind).toBe("system");
  });

  it("rejects a non-writer (servers:ops required)", async () => {
    const requirePermission = jest.fn().mockRejectedValue(new ForbiddenException());
    await expect(make({ requirePermission }).list("u1", "s1")).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("rejects when the agent is offline", async () => {
    const isOnline = jest.fn().mockReturnValue(false);
    await expect(make({ isOnline }).list("u1", "s1")).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("enriches a stopped container with its crash state (exit code / OOM / restart count, ISO finishedAt); unseen stays bare", async () => {
    const finishedAt = new Date("2026-11-05T00:00:00.000Z");
    const stateFindMany = jest.fn().mockResolvedValue([
      { containerName: "nginx", exitCode: 137, oomKilled: true, restartCount: 4, health: null, finishedAt },
    ]);
    const r = await make({ stateFindMany }).list("u1", "s1");
    expect(stateFindMany.mock.calls.map(([q]) => q.where)).toContainEqual({ serverId: "s1" });
    const nginx = r.containers.find((c) => c.name === "nginx")!;
    expect(nginx).toMatchObject({ exitCode: 137, oomKilled: true, restartCount: 4 });
    expect(nginx.finishedAt).toBe(finishedAt.toISOString());
    // A container with no ContainerState row keeps only its docker ps fields.
    expect(r.containers.find((c) => c.name === "tugra_db_x")!.exitCode).toBeUndefined();
  });

  describe("from the agent's operation catalog", () => {
    const list = `opv:container.list:${shortSha(FIXED_OPS["container.list"].build())}`;
    const sendOp = () => jest.fn().mockImplementation((_s: string, op: string) => Promise.resolve(op === "container.list" ? { exitCode: 0, output: PS_OUTPUT } : { exitCode: 0, output: "" }));

    it("asks an agent that knows the operations by name; no script is sent", async () => {
      const op = sendOp();
      const sendCommand = jest.fn();
      await make({ sendOp: op, sendCommand, features: ["op:container.list", list, "op:container.restart"] }).action("u1", "s1", "tugra_db_x", "restart");
      expect(op.mock.calls).toEqual([
        ["s1", "container.list", {}, "bulk", 15_000],
        ["s1", "container.restart", { name: "tugra_db_x" }, "bulk", 60_000],
      ]);
      expect(sendCommand).not.toHaveBeenCalled();
    });

    it("an operation the agent refused or that failed is an error, not a success", async () => {
      const op = jest.fn().mockImplementation((_s: string, name: string) => Promise.resolve(name === "container.list" ? { exitCode: 0, output: PS_OUTPUT } : { exitCode: 126, output: "TUGRA_OP_REFUSED" }));
      await expect(make({ sendOp: op, features: ["op:container.list", list, "op:container.stop"] }).action("u1", "s1", "nginx", "stop")).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it("the hub's own rules still come first: Tugra's stack and a managed database's container never reach the agent", async () => {
      const op = sendOp();
      const svc = make({ sendOp: op, features: ["op:container.list", list, "op:container.stop", "op:container.remove"] });
      await expect(svc.action("u1", "s1", "tugra-hub-api-1", "stop")).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.action("u1", "s1", "tugra_db_x", "remove", "tugra_db_x")).rejects.toBeInstanceOf(BadRequestException);
      expect(op.mock.calls.every((c) => c[1] === "container.list")).toBe(true);
    });

    it("the signed script of an older agent and the catalog's are the same bytes", () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const gold = require("../../../../packages/shared/fixtures/op-container.json") as { cases: Array<{ op: string; args: { name: string }; script: string }> };
      expect(gold.cases.length).toBeGreaterThan(0);
      for (const c of gold.cases) expect(containerActionScript(c.op.replace("container.", "") as ContainerAction, c.args.name)).toBe(c.script);
    });
  });
});
