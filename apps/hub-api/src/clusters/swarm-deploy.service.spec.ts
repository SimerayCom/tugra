import { buildSwarmInfoScript } from "../deploy/swarm-script";
import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { SwarmDeployService, appEnvConfigHash, effectivePollSec } from "./swarm-deploy.service";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import type { Application } from "@prisma/client";
import type { AppSpec } from "../deploy/deploy-script";

function app(over: Partial<Application> = {}): Application {
  return {
    id: "abc",
    clusterId: "c1",
    source: "IMAGE",
    image: "ghcr.io/org/app:1",
    buildServerId: null,
    hostPort: null,
    replicas: 3,
    healthCmd: null,
    ...(over as object),
  } as unknown as Application;
}

function spec(over: Partial<AppSpec> = {}): AppSpec {
  return {
    id: "abc",
    source: "IMAGE",
    image: "ghcr.io/org/app:1",
    env: {},
    containerPort: 80,
    hostPort: null,
    ...over,
  } as AppSpec;
}

function make(opts: { swarmStatus?: string; swarmManagerId?: string | null; managerStatus?: string; backupManagerId?: string | null; backupStatus?: string; sendImpl?: jest.Mock; journal?: boolean; online?: (id: string) => boolean } = {}) {
  const cluster = { swarmStatus: opts.swarmStatus ?? "ACTIVE", swarmManagerId: opts.swarmManagerId ?? "mgr" };
  const prisma = {
    cluster: { findUnique: jest.fn().mockResolvedValue(cluster) },
    server: {
      findUnique: jest.fn().mockResolvedValue({ status: opts.managerStatus ?? "ONLINE", clusterId: "c1" }),
      // the primary being offline (or having no live socket) triggers a search for any other MANAGER.
      findMany: jest.fn().mockResolvedValue(opts.backupManagerId ? [{ id: opts.backupManagerId, status: opts.backupStatus ?? "ONLINE" }] : []),
    },
  } as unknown as PrismaService;
  const send =
    opts.sendImpl ??
    jest.fn(async (_serverId: string, _cmd: string, _cap: string) => ({ exitCode: 0, output: "TUGRA_ROLLOUT: converged\nTUGRA_SVC_DIGEST=ghcr.io/org/app@sha256:" + "d".repeat(64) }));
  const agent = { sendCommand: send, supportsOp: () => false, agentSupports: jest.fn().mockReturnValue(opts.journal ?? false), isOnline: jest.fn().mockImplementation(opts.online ?? (() => true)) } as unknown as AgentWsServer;
  const swarmProxy = { ensure: jest.fn().mockResolvedValue(undefined) } as unknown as import("./swarm-proxy.service").SwarmProxyService;
  return { svc: new SwarmDeployService(prisma, agent, swarmProxy), send, prisma, swarmProxy, agent };
}

describe("SwarmDeployService.resolveManager", () => {
  it("returns the manager id for an ACTIVE (or DEGRADED) swarm", async () => {
    expect(await make({ swarmStatus: "ACTIVE" }).svc.resolveManager("c1")).toBe("mgr");
    expect(await make({ swarmStatus: "DEGRADED" }).svc.resolveManager("c1")).toBe("mgr");
  });
  it("blocks NONE / FORMING / DISSOLVING", async () => {
    for (const st of ["NONE", "FORMING", "DISSOLVING"]) {
      await expect(make({ swarmStatus: st }).svc.resolveManager("c1")).rejects.toBeInstanceOf(BadRequestException);
    }
  });
  it("errors when the manager is offline and there is no other online manager to fail over to", async () => {
    await expect(make({ managerStatus: "OFFLINE" }).svc.resolveManager("c1")).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
  it("fails over to another ONLINE manager when the primary is offline", async () => {
    const { svc, prisma } = make({ managerStatus: "OFFLINE", backupManagerId: "mgr2" });
    expect(await svc.resolveManager("c1")).toBe("mgr2");
    // the fallback query excludes the primary and requires a swarm-capable manager (status is judged by socket, not the DB)
    expect((prisma.server.findMany as unknown as jest.Mock)).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ clusterId: "c1", swarmRole: "MANAGER", NOT: { id: "mgr" } }) }),
    );
  });
  it("fails over to a backup with a live socket when the primary is DB-ONLINE but has no socket (stale after a hub restart)", async () => {
    const { svc } = make({ managerStatus: "ONLINE", backupManagerId: "mgr2", backupStatus: "OFFLINE", online: (id) => id === "mgr2" });
    expect(await svc.resolveManager("c1")).toBe("mgr2");
  });
  it("keeps the primary when it is DB-ONLINE and no manager has a socket (the dispatch reports the failure)", async () => {
    const { svc } = make({ managerStatus: "ONLINE", backupManagerId: "mgr2", online: () => false });
    expect(await svc.resolveManager("c1")).toBe("mgr");
  });
  it("falls back to a DB-ONLINE backup when the primary is DB-OFFLINE and no socket is up", async () => {
    const { svc } = make({ managerStatus: "OFFLINE", backupManagerId: "mgr2", online: () => false });
    expect(await svc.resolveManager("c1")).toBe("mgr2");
  });
});

describe("SwarmDeployService.deploy", () => {
  it("IMAGE: ensures the overlay + deploys the service on the MANAGER under the swarm capability", async () => {
    const { svc, send } = make();
    const r = await svc.deploy(app(), spec(), "dep1", { timeoutMs: 300_000 });
    expect(send).toHaveBeenCalledTimes(1); // no separate build step for IMAGE
    const [serverId, script, cap] = send.mock.calls[0];
    expect(serverId).toBe("mgr");
    expect(cap).toBe("swarm");
    expect(script).toContain("docker network create -d overlay --opt encrypted --attachable 'tugra-swarm'");
    expect(script).toContain("docker service create --detach");
    expect(script).toContain("'ghcr.io/org/app:1'");
    expect(r).toMatchObject({ exitCode: 0, digest: `ghcr.io/org/app@sha256:${"d".repeat(64)}`, registryRef: null });
  });

  it("IMAGE with a registry login: the manager is asked first whether the image is private, and a refused question stops nothing", async () => {
    const nonce = "0123456789abcdef0123456789abcdef";
    const sendImpl = jest.fn(async (_s: string, cmd: string) => {
      if (cmd.includes("TUGRA_USED_IMAGE=")) throw new Error("the agent went away");
      return { exitCode: 0, output: "TUGRA_ROLLOUT: converged" };
    });
    const { svc, send } = make({ sendImpl });
    const onChunk = jest.fn();
    const r = await svc.deploy(app(), spec({ markNonce: nonce, registryAuth: { url: "ghcr.io", user: "u", token: "t0ken" } } as Partial<AppSpec>), "dep1", { timeoutMs: 1000, onChunk });
    expect(r.exitCode).toBe(0);
    const calls = send.mock.calls as unknown[][];
    expect(calls).toHaveLength(2);
    expect(String(calls[0][1])).toContain(`TUGRA_USED_IMAGE=${nonce}:`);
    expect(String(calls[0][1])).toContain("ghcr.io/org/app:1");
    expect([calls[0][4], calls[0][6]]).toEqual([onChunk, { sensitive: true }]);
    expect(String(calls[1][1])).toContain("docker service create --detach");
  });

  describe("an app that keeps data on one node, whose swarm node id was never recorded", () => {
    const pinned = app({ constraintServerId: "mgr", replicas: 1 });
    const stateful = spec({ volumes: [{ name: "data", path: "/data" }] });
    const setup = (info: { exitCode: number; output: string }) => {
      const sendImpl = jest.fn(async (_s: string, cmd: string) => (cmd === buildSwarmInfoScript() ? info : { exitCode: 0, output: "TUGRA_ROLLOUT: converged\n" }));
      const h = make({ sendImpl });
      const update = jest.fn().mockResolvedValue({});
      Object.assign(h.prisma.server, { update });
      return { ...h, update, services: () => sendImpl.mock.calls.filter((c) => c[1].includes("docker service create")).map((c) => c[1]) };
    };

    it("is pinned to the id read from its server, which is recorded", async () => {
      const h = setup({ exitCode: 0, output: '{"NodeID":"n1","LocalNodeState":"active","ControlAvailable":true}' });
      await h.svc.deploy(pinned, stateful, "dep1", { timeoutMs: 300_000 });
      expect(h.services()[0]).toContain("node.id==n1");
      expect(h.update).toHaveBeenCalledWith({ where: { id: "mgr" }, data: { swarmNodeId: "n1" } });
    });

    it.each([[{ exitCode: 1, output: "" }], [{ exitCode: 0, output: '{"NodeID":"","LocalNodeState":"inactive"}' }], [{ exitCode: 0, output: '{"NodeID":"n1","LocalNodeState":"pending"}' }]])("is not deployed when its server does not tell it (%j)", async (info) => {
      const h = setup(info);
      await expect(h.svc.deploy(pinned, stateful, "dep1", { timeoutMs: 300_000 })).rejects.toThrow(/could not find the swarm node that holds this app's data/);
      expect(h.services()).toEqual([]); // never a service without its pin
      expect(h.update).not.toHaveBeenCalled();
      await expect(h.svc.rollbackTo(pinned, stateful, "ghcr.io/org/app:0", null, {})).rejects.toThrow(/could not find the swarm node/);
      expect(h.services()).toEqual([]);
      const asked = () => h.send.mock.calls.filter((c) => c[1] === buildSwarmInfoScript()).length;
      const before = asked();
      await h.svc.deploy(pinned, spec(), "dep1", { timeoutMs: 300_000 }); // no data: nothing to lose, nothing to ask
      expect(h.services()).toHaveLength(1);
      expect(asked()).toBe(before);
    });

    it("a failing agent's own error comes through", async () => {
      const h = setup({ exitCode: 0, output: "" });
      h.send.mockRejectedValue(new Error("agent update required"));
      await expect(h.svc.deploy(pinned, stateful, "dep1", { timeoutMs: 300_000 })).rejects.toThrow("agent update required");
    });

    it("the recorded id is used without asking the server", async () => {
      const h = setup({ exitCode: 0, output: '{"NodeID":"other","LocalNodeState":"active"}' });
      (h.prisma.server.findUnique as unknown as jest.Mock).mockResolvedValue({ status: "ONLINE", swarmNodeId: "n1", clusterId: "c1" });
      await h.svc.deploy(pinned, stateful, "dep1", { timeoutMs: 300_000 });
      expect(h.services()[0]).toContain("node.id==n1");
      expect(h.update).not.toHaveBeenCalled();
    });
  });

  describe("an app that keeps data on a server's disk", () => {
    const VOLS = [{ name: "data", path: "/data" }];
    const stateful = spec({ volumes: VOLS } as Partial<AppSpec>);
    const row = (over: Partial<Application> = {}) => app({ replicas: 1, volumes: VOLS as never, serverId: "s1", constraintServerId: "w1", ...over });
    const setup = (o: { nodes?: string; down?: string; downExit?: number; exit?: number; upExit?: number; members?: object[]; pinned?: object | null } = {}) => {
      const order: string[] = [];
      const sendImpl = jest.fn(async (s: string, cmd: string) => {
        const kind = cmd.includes("docker service create") ? "service" : cmd.includes("TUGRA_TASK_NODE") ? "nodes" : cmd.includes("docker stop") ? "down" : cmd.includes("docker start") ? "up" : cmd.includes("docker rm ") ? "rm" : "other";
        order.push(`${kind}@${s}`);
        if (kind === "service") return { exitCode: o.exit ?? 0, output: o.exit ? "TUGRA_ROLLOUT: failed" : "TUGRA_ROLLOUT: converged" };
        if (kind === "nodes") return { exitCode: o.nodes === undefined ? 1 : 0, output: o.nodes ?? "" };
        if (kind === "down") return { exitCode: o.downExit ?? 0, output: o.down ?? "" };
        if (kind === "up") return { exitCode: o.upExit ?? 0, output: "" };
        return { exitCode: 0, output: "" };
      });
      const h = make({ sendImpl });
      const appUpdate = jest.fn().mockResolvedValue({});
      Object.assign(h.prisma, { application: { update: appUpdate } });
      (h.prisma.server.findUnique as unknown as jest.Mock).mockImplementation(async (q: { where: { id: string } }) =>
        q.where.id === "mgr" ? { status: "ONLINE", swarmNodeId: "nmgr", clusterId: "c1" } : o.pinned === undefined ? { status: "ONLINE", swarmNodeId: `n${q.where.id}`, clusterId: "c1" } : o.pinned);
      (h.prisma.server.findMany as unknown as jest.Mock).mockResolvedValue(o.members ?? [{ id: "mgr", swarmNodeId: "nmgr" }, { id: "w1", swarmNodeId: "nw1" }, { id: "s1", swarmNodeId: "ns1" }]);
      const script = () => String(sendImpl.mock.calls.find((c) => String(c[1]).includes("docker service create"))?.[1] ?? "");
      return { ...h, order, appUpdate, script };
    };
    const run = (h: ReturnType<typeof setup>, a = row()) => h.svc.deploy(a, stateful, "dep1", { timeoutMs: 300_000 });

    it("frees the volumes on its server before the service starts, and removes the old container after", async () => {
      const h = setup({ down: "TUGRA_STOOD_DOWN" });
      await run(h);
      expect(h.order).toEqual(["down@w1", "service@mgr", "rm@w1"]);
      expect(h.script()).toContain("node.id==nw1");
      expect(h.script()).toMatch(/docker service create --detach [^\n]*--update-order stop-first/);
      expect(h.script()).toMatch(/docker service update --detach [^\n]*--update-order stop-first/);
      expect(h.script()).not.toContain("start-first");
    });

    it("the volumes could not be freed: no service", async () => {
      const h = setup({ downExit: 1 });
      await expect(run(h)).rejects.toThrow(/could not free this app's volumes/);
      expect(h.order).toEqual(["down@w1"]);
    });

    it("the service never came up: the container that was stopped for it runs again, and the log says so", async () => {
      const h = setup({ down: "TUGRA_STOOD_DOWN", exit: 1, nodes: "TUGRA_NO_SERVICE" });
      const r = await run(h);
      expect(h.order).toEqual(["down@w1", "service@mgr", "nodes@mgr", "up@w1"]);
      expect(r).toMatchObject({ exitCode: 1, output: expect.stringContaining("previous container runs again") });
      const stuck = setup({ down: "TUGRA_STOOD_DOWN", exit: 1, upExit: 1, nodes: "TUGRA_NO_SERVICE" });
      expect((await run(stuck)).output).toContain("its data is untouched");
      // a service that is still there may start a task on the same volumes; a manager that does not answer may have one
      for (const nodes of ["TUGRA_TASK_NODE nw1 failed", undefined]) {
        const there = setup({ down: "TUGRA_STOOD_DOWN", exit: 1, nodes });
        expect((await run(there)).output).toContain("its data is untouched");
        expect(there.order).toEqual(["down@w1", "service@mgr", "nodes@mgr"]);
      }
    });

    it("a deploy queued again after a hub restart finds the container stopped already, and still starts it when the service fails", async () => {
      const h = setup({ exit: 1, nodes: "TUGRA_NO_SERVICE" });
      expect((await run(h, row({ status: "RUNNING" as never }))).output).toContain("previous container runs again");
      const later = setup({ exit: 1, nodes: "TUGRA_TASK_NODE nw1 failed" }); // an ordinary failed update
      expect((await run(later, row({ status: "RUNNING" as never }))).output).toBe("TUGRA_ROLLOUT: failed");
      expect(later.order).not.toContain("up@w1");
    });

    it("nothing was stopped, or the service went back to its previous version: no container is started", async () => {
      const none = setup({ exit: 1 });
      await run(none);
      expect(none.order).toEqual(["down@w1", "service@mgr"]);
      const back = setup({ down: "TUGRA_STOOD_DOWN", exit: 3 });
      await run(back);
      expect(back.order).toEqual(["down@w1", "service@mgr"]);
    });

    it("without a recorded server: kept where its service runs, which is recorded", async () => {
      const h = setup({ nodes: "TUGRA_TASK_NODE nmgr shutdown\nTUGRA_TASK_NODE nw1 running" });
      await run(h, row({ constraintServerId: null }));
      expect(h.appUpdate).toHaveBeenCalledWith({ where: { id: "abc" }, data: { constraintServerId: "w1" } });
      expect(h.script()).toContain("node.id==nw1");
    });

    it("the live log says when such an app ran on another node before", async () => {
      const said = async (nodes: string) => {
        const onChunk = jest.fn();
        const r = await setup({ nodes }).svc.deploy(row({ constraintServerId: null }), stateful, "dep1", { timeoutMs: 300_000, onChunk });
        expect(r.output.includes("more than one node")).toBe(onChunk.mock.calls.some((c) => String(c[0]).includes("more than one node"))); // kept too
        return onChunk.mock.calls.map((c) => String(c[0])).join("");
      };
      expect(await said("TUGRA_TASK_NODE nmgr shutdown\nTUGRA_TASK_NODE nw1 running")).toContain("ran on more than one node before");
      expect(await said("TUGRA_TASK_NODE nw1 shutdown\nTUGRA_TASK_NODE nw1 running")).not.toContain("more than one node");
    });

    it("a manager that is not connected is known before the app's own container is stopped", async () => {
      const h = setup({ down: "TUGRA_STOOD_DOWN" });
      (h.agent.isOnline as jest.Mock).mockReturnValue(false);
      await expect(run(h)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(h.order).toEqual([]);
    });

    it("a deploy that lost its lease before the service was asked for starts the stopped container again; a call that was cut off does not", async () => {
      const lost = setup({ down: "TUGRA_STOOD_DOWN", nodes: "TUGRA_NO_SERVICE" });
      const plain = lost.send.getMockImplementation()!;
      (lost.agent.agentSupports as jest.Mock).mockReturnValue(true);
      lost.send.mockImplementation((async (s: string, cmd: string, cap: string, _t: number, _c: unknown, _o: unknown, opts?: { reqId: string; beforeSend?: (r: string) => Promise<void> }) => {
        await opts?.beforeSend?.(opts.reqId);
        return plain(s, cmd, cap);
      }) as never);
      const durable = { prepare: jest.fn().mockResolvedValue(undefined), beforeDispatch: jest.fn().mockRejectedValue(new Error("deploy lease lost before dispatch")) };
      await expect(lost.svc.deploy(row(), stateful, "dep1", { timeoutMs: 300_000, durable })).rejects.toThrow("lease lost");
      expect(lost.order).toEqual(["down@w1", "nodes@mgr", "up@w1"]);

      const cut = setup({ down: "TUGRA_STOOD_DOWN" });
      const rest = cut.send.getMockImplementation()!;
      cut.send.mockImplementation((async (s: string, cmd: string, cap: string) => {
        if (cmd.includes("docker service create")) throw new Error("command timed out");
        return rest(s, cmd, cap);
      }) as never);
      await expect(run(cut)).rejects.toThrow("timed out");
      expect(cut.order).toEqual(["down@w1"]); // the service may still start
    });

    it.each([
      [0, true, ["rm@w1"]],
      [1, true, ["nodes@mgr", "up@w1"]],
      [1, false, []], // it was stopped before the deploy
      [3, true, []], // the service runs its previous version
    ])("an outcome read after a hub restart (exit %s, ran before: %s) is settled the same way", async (exit, ran, order) => {
      const h = setup({ nodes: "TUGRA_NO_SERVICE" });
      await h.svc.settleOwnContainer(row(), "mgr", exit as number, ran as boolean);
      expect(h.order).toEqual(order);
      await h.svc.settleOwnContainer(app({ constraintServerId: "w1" }), "mgr", exit as number, ran as boolean); // no volumes: nothing was stopped
      expect(h.order).toEqual(order);
    });

    it("asks a server for the app's volumes, and whether its own container runs", async () => {
      const h = setup();
      h.send.mockResolvedValue({ exitCode: 0, output: "TUGRA_HAS_VOLUME\n" });
      expect(await h.svc.hasVolumesOn(row(), "s1")).toBe(true);
      expect(h.send.mock.calls[0]).toEqual(["s1", expect.stringContaining("'tugra_appv_abc_data'"), "deploy", 30_000]);
      h.send.mockResolvedValue({ exitCode: 1, output: "" });
      await expect(h.svc.hasVolumesOn(row(), "s1")).rejects.toBeInstanceOf(ServiceUnavailableException);
      h.send.mockResolvedValue({ exitCode: 0, output: "true\n" });
      expect(await h.svc.ownContainerRuns(row())).toBe(true);
      h.send.mockRejectedValue(new Error("agent offline"));
      expect(await h.svc.ownContainerRuns(row())).toBe(false);
    });

    it.each([
      ["it ran on two nodes", "TUGRA_TASK_NODE nmgr shutdown\nTUGRA_TASK_NODE nw1 shutdown"],
      ["it runs on a node Tugra does not know", "TUGRA_TASK_NODE nzz running"],
      ["the swarm lists no task", ""],
    ])("without a recorded server, and %s: not deployed", async (_n, nodes) => {
      const h = setup({ nodes });
      await expect(run(h, row({ constraintServerId: null }))).rejects.toThrow(/where its data is is not certain/);
      expect(h.appUpdate).not.toHaveBeenCalled();
      expect(h.script()).toBe("");
    });

    it("the swarm does not answer: not deployed", async () => {
      const h = setup();
      await expect(run(h, row({ constraintServerId: null }))).rejects.toThrow(/could not ask the swarm/);
      expect(h.script()).toBe("");
    });

    it("a service that does not exist yet starts on the app's own server when that is a node, else on the manager", async () => {
      const own = setup({ nodes: "TUGRA_NO_SERVICE" });
      await run(own, row({ constraintServerId: null }));
      expect(own.appUpdate.mock.calls[0][0].data).toEqual({ constraintServerId: "s1" });
      const other = setup({ nodes: "TUGRA_NO_SERVICE", members: [{ id: "mgr", swarmNodeId: "nmgr" }] });
      await run(other, row({ constraintServerId: null }));
      expect(other.appUpdate.mock.calls[0][0].data).toEqual({ constraintServerId: "mgr" });
    });

    it.each([[{ swarmNodeId: "nx", clusterId: "c2" }], [{ swarmNodeId: null, clusterId: null }], [null]])("the server with the data left the cluster (%j): not deployed", async (pinned) => {
      const h = setup({ pinned });
      await expect(run(h)).rejects.toThrow(/not in the app's cluster any more/);
      expect(h.script()).toBe("");
    });

    it("more than one replica on the same volume is refused", async () => {
      const h = setup();
      await expect(run(h, row({ replicas: 2 }))).rejects.toThrow(/one replica/);
      expect(h.order).toEqual([]);
    });

    it("start and restart wait for a deploy to find the data; stop always works; a restart ends the old task first", async () => {
      const h = setup();
      const lost = row({ constraintServerId: null });
      await expect(h.svc.scale(lost, 1)).rejects.toThrow(/deploy the app instead/);
      await expect(h.svc.restart(lost)).rejects.toThrow(/deploy the app instead/);
      expect(h.order).toEqual([]);
      await h.svc.scale(lost, 0);
      await h.svc.restart(row());
      expect(String(h.send.mock.calls[1][1])).toContain("docker service update --detach --force --update-order stop-first 'tugra_abc'");
      await h.svc.restart(app());
      expect(String(h.send.mock.calls[2][1])).not.toContain("--update-order");
    });

    it("a restart that keeps data is never the catalog's plain one, also on an agent that has it", async () => {
      const h = setup();
      const sendOp = jest.fn(async () => ({ exitCode: 0, output: "" }));
      Object.assign(h.agent, { supportsOp: () => true, agentSupports: () => true, sendOp });
      await h.svc.restart(row());
      expect(sendOp).not.toHaveBeenCalled();
      expect(String(h.send.mock.calls[0][1])).toContain("--update-order stop-first");
      await h.svc.restart(app());
      expect(sendOp).toHaveBeenCalledWith("mgr", "service.restart", expect.objectContaining({ name: "tugra_abc" }), "swarm", expect.any(Number));
    });

    it("retire takes the service away, waits for its last task, and throws when it may still be there", async () => {
      const h = setup();
      await h.svc.retire(row());
      expect(String(h.send.mock.calls[0][1])).toContain("docker service rm 'tugra_abc'");
      expect([h.send.mock.calls[0][0], h.send.mock.calls[1][0]]).toEqual(["mgr", "w1"]);
      h.send.mockResolvedValue({ exitCode: 1, output: "" });
      await expect(h.svc.retire(row())).rejects.toBeInstanceOf(ServiceUnavailableException);
      // the service is gone but its last task still writes, or its server does not say
      h.send.mockImplementation((async (s: string) => ({ exitCode: s === "w1" ? 1 : 0, output: "" })) as never);
      await expect(h.svc.retire(row())).rejects.toThrow(/last task/);
      h.send.mockImplementation((async (s: string) => { if (s === "w1") throw new Error("agent offline"); return { exitCode: 0, output: "" }; }) as never);
      await expect(h.svc.retire(row())).rejects.toThrow(/last task/);
    });
  });

  it("the live log says that folders of the server are not mounted in a cluster", async () => {
    const { svc } = make();
    const onChunk = jest.fn();
    await svc.deploy(app({ hostMounts: [{ hostPath: "/srv", containerPath: "/srv" }] as never }), spec(), "dep1", { timeoutMs: 1000, onChunk });
    expect(onChunk).toHaveBeenCalledWith(expect.stringContaining("are not mounted in a cluster"));
    const quiet = jest.fn();
    await svc.deploy(app({ dockerOptions: "--init --volume-driver local" }), spec(), "dep2", { timeoutMs: 1000, onChunk: quiet });
    expect(quiet).not.toHaveBeenCalled();
  });

  it("raw sockets: the service the manager is told to create AND update drops NET_RAW, unless the app's owner opted in", async () => {
    const { svc, send } = make();
    await svc.deploy(app(), spec(), "dep1", { timeoutMs: 300_000 });
    const script = send.mock.calls[0][1] as string;
    expect(script).toMatch(/docker service create --detach [^\n]*--cap-drop NET_RAW/);
    expect(script).toMatch(/docker service update --detach [^\n]*--cap-drop NET_RAW/);

    const owner = make();
    await owner.svc.deploy(app(), spec({ allowPrivilegedDockerOptions: true }), "dep2", { timeoutMs: 300_000 });
    expect(owner.send.mock.calls[0][1] as string).not.toContain("NET_RAW");
    // an explicit false is not an opt-in
    const off = make();
    await off.svc.deploy(app(), spec({ allowPrivilegedDockerOptions: false }), "dep3", { timeoutMs: 300_000 });
    expect(off.send.mock.calls[0][1] as string).toContain("--cap-drop NET_RAW");
  });

  it("GIT: builds+pushes on the build target first, then deploys the pushed ref on the manager", async () => {
    const send = jest.fn(async (serverId: string, _cmd: string, _cap: string) =>
      serverId === "build1"
        ? { exitCode: 0, output: "built" }
        : { exitCode: 0, output: "TUGRA_ROLLOUT: converged" },
    );
    const { svc } = make({ sendImpl: send });
    await svc.deploy(
      app({ source: "GIT", buildServerId: "build1" }),
      spec({ source: "GIT", registryPush: { auth: { user: "u", token: "t" }, tag: "reg/tugra_abc:dep1" } }),
      "dep1",
      { timeoutMs: 300_000 },
    );
    expect(send.mock.calls[0][0]).toBe("build1"); // build first
    expect(send.mock.calls[0][2]).toBe("deploy");
    expect(send.mock.calls[1][0]).toBe("mgr"); // then service on manager
    expect(send.mock.calls[1][2]).toBe("swarm");
    expect(send.mock.calls[1][1]).toContain("'reg/tugra_abc:dep1'"); // the pushed ref
  });

  it("GIT without a registry is rejected (a swarm needs an all-nodes-pullable image)", async () => {
    const { svc } = make();
    await expect(svc.deploy(app({ source: "GIT" }), spec({ source: "GIT" }), "dep1", { timeoutMs: 1000 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("propagates a build failure", async () => {
    const send = jest.fn(async (_serverId: string, _cmd: string, _cap: string) => ({ exitCode: 1, output: "boom" }));
    const { svc } = make({ sendImpl: send });
    await expect(
      svc.deploy(app({ source: "GIT" }), spec({ source: "GIT", registryPush: { auth: { user: "u", token: "t" }, tag: "reg/x:1" } }), "dep1", { timeoutMs: 1000 }),
    ).rejects.toThrow(/build failed/);
  });

  it("publishes a routing-mesh port for a domain-less app with a host port", async () => {
    const { svc, send } = make();
    await svc.deploy(app({ hostPort: 8080 }), spec({ containerPort: 80 }), "dep1", { timeoutMs: 1000 });
    expect(send.mock.calls[0][1]).toContain("--publish '8080:80'");
  });

  it("renders spec placement into --constraint/--placement-pref (shared by deploy + rollback)", async () => {
    const { svc, send } = make();
    await svc.deploy(
      app(),
      spec({ placementConstraints: [{ type: "hostname", op: "eq", value: "web-1" }], placementSpreadLabelKey: "zone" }),
      "dep1",
      { timeoutMs: 1000 },
    );
    const script = send.mock.calls[0][1] as string;
    expect(script).toContain("--constraint 'node.hostname==web-1'");
    expect(script).toContain("--placement-pref 'spread=node.labels.zone'");
  });

  it("mounts named volumes for a stateful app, sourced from spec.volumes", async () => {
    const h = make();
    const { svc, send } = h;
    const { prisma } = h;
    (prisma.server.findUnique as unknown as jest.Mock).mockResolvedValue({ status: "ONLINE", swarmNodeId: "n1", clusterId: "c1" });
    await svc.deploy(app({ replicas: 1, constraintServerId: "mgr" }), spec({ volumes: [{ name: "data", path: "/var/lib/data" }] }), "dep1", { timeoutMs: 1000 });
    const script = String(send.mock.calls.find((c) => String(c[1]).includes("docker service create"))?.[1]);
    expect(script).toContain("--mount 'type=volume,source=");
    expect(script).toContain("destination=/var/lib/data'");
  });

  it("domain app: ensures the swarm proxy and attaches Traefik SERVICE labels (no host publish)", async () => {
    const { svc, send, swarmProxy } = make();
    await svc.deploy(
      app({ hostPort: 8080 }),
      spec({ domain: "app.example.com", containerPort: 80, certType: "le-http" }),
      "dep1",
      { timeoutMs: 1000 },
    );
    expect((swarmProxy as unknown as { ensure: jest.Mock }).ensure).toHaveBeenCalledWith("c1");
    const script = send.mock.calls[0][1] as string;
    expect(script).toContain("--label 'traefik.enable=true'");
    expect(script).not.toContain("--publish"); // a routed app goes through Traefik over the overlay, not a host port
  });
});

describe("SwarmDeployService.rollbackTo", () => {
  it("updates the service to a prior ref on the manager WITHOUT rebuilding (single dispatch)", async () => {
    const { svc, send } = make();
    const r = await svc.rollbackTo(app({ source: "GIT" }), spec({ source: "GIT" }), "reg/tugra_abc:old", { user: "u", token: "t" }, {});
    expect(send).toHaveBeenCalledTimes(1); // no build step — just the service update
    const [serverId, script, cap] = send.mock.calls[0];
    expect(serverId).toBe("mgr");
    expect(cap).toBe("swarm");
    expect(script).toContain("'reg/tugra_abc:old'");
    expect(r.exitCode).toBe(0);
  });
});

describe("effectivePollSec", () => {
  it("scales with replica count (a flat timeout would falsely FAIL big rollouts)", () => {
    expect(effectivePollSec(1, null)).toBeLessThan(effectivePollSec(5, null));
    expect(effectivePollSec(3, "curl -f x")).toBeGreaterThan(effectivePollSec(3, null)); // health widens the monitor
    expect(effectivePollSec(1000, null)).toBeLessThanOrEqual(900); // capped
  });
});

describe("SwarmDeployService.resolveTaskExec", () => {
  function setup(o: { ps?: string; container?: string; members?: unknown[] } = {}) {
    const cluster = { swarmStatus: "ACTIVE", swarmManagerId: "mgr" };
    const send = jest.fn(async (_serverId: string, cmd: string, _cap: string) => {
      if (cmd.includes("docker service ps")) {
        return { exitCode: 0, output: o.ps ?? '{"Node":"host-mgr","CurrentState":"Running 2 seconds ago","Name":"tugra_abc.1"}' };
      }
      if (cmd.includes("docker ps --filter label=com.docker.swarm.service.name")) {
        return { exitCode: 0, output: o.container ?? "tugra_abc.1.xyz\n" };
      }
      return { exitCode: 0, output: "" };
    });
    const prisma = {
      cluster: { findUnique: jest.fn().mockResolvedValue(cluster) },
      server: {
        findUnique: jest.fn().mockResolvedValue({ status: "ONLINE" }),
        findMany: jest.fn().mockResolvedValue(o.members ?? [{ id: "mgr", hostname: "host-mgr", status: "ONLINE", capabilities: ["terminal", "deploy"] }]),
      },
    } as unknown as PrismaService;
    const svc = new SwarmDeployService(prisma, { sendCommand: send, supportsOp: () => false, agentSupports: () => false, isOnline: jest.fn().mockReturnValue(true) } as unknown as AgentWsServer, { ensure: jest.fn() } as unknown as import("./swarm-proxy.service").SwarmProxyService);
    return { svc, send };
  }

  it("picks a running replica on a terminal-capable ONLINE node (prefers the manager) + its container", async () => {
    const { svc } = setup();
    expect(await svc.resolveTaskExec(app())).toEqual({ serverId: "mgr", container: "tugra_abc.1.xyz" });
  });

  it("errors when no node running a replica has the terminal capability granted", async () => {
    const { svc } = setup({ members: [{ id: "mgr", hostname: "host-mgr", status: "ONLINE", capabilities: ["deploy"] }] });
    await expect(svc.resolveTaskExec(app())).rejects.toBeInstanceOf(BadRequestException);
  });

  it("errors when there is no running replica", async () => {
    const { svc } = setup({ ps: '{"Node":"host-mgr","CurrentState":"Failed 2 seconds ago","Name":"tugra_abc.1"}' });
    await expect(svc.resolveTaskExec(app())).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("SwarmDeployService lifecycle", () => {
  it("scale / remove / status / logs dispatch the right script to the manager under swarm cap", async () => {
    const { svc, send } = make();
    await svc.scale(app(), 0);
    // scale() now polls to convergence (like restart()): dispatch to the manager under the swarm cap, with a
    // sized WS timeout, and a script that both scales and polls.
    expect(send.mock.calls[0][0]).toBe("mgr");
    expect(send.mock.calls[0][1]).toContain("docker service scale --detach 'tugra_abc'=0");
    expect(send.mock.calls[0][1]).toContain("TUGRA_ROLLOUT");
    expect(send.mock.calls[0][2]).toBe("swarm");
    expect(typeof send.mock.calls[0][3]).toBe("number");
    await svc.remove(app());
    expect(send.mock.calls[1][1]).toContain("docker service rm 'tugra_abc' 2>/dev/null || true");
    expect(send.mock.calls[1][1]).toContain("tugra-appenv-tugra_abc"); // also prunes env secrets
    await svc.status(app());
    expect(send.mock.calls[2][1]).toContain("docker service ps 'tugra_abc'");
    await svc.logs(app(), 50);
    expect(send.mock.calls[3][1]).toBe("docker service logs --timestamps --tail 50 'tugra_abc'");
  });
});

describe("SwarmDeployService env secrets", () => {
  it("appEnvConfigHash is order-independent and content-sensitive", () => {
    expect(appEnvConfigHash({ FOO: "a", BAR: "b" })).toBe(appEnvConfigHash({ BAR: "b", FOO: "a" }));
    expect(appEnvConfigHash({ FOO: "a" })).not.toBe(appEnvConfigHash({ FOO: "b" }));
  });

  it("no env → a single deploy call (no image-inspect round trip)", async () => {
    const { svc, send } = make();
    await svc.deploy(app(), spec({ env: {} }), "dep1", { timeoutMs: 1000 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("env + shell → inspect then deploy; env rides a secret, raw value never in the script", async () => {
    const send = jest.fn(async (_s: string, cmd: string) =>
      cmd.includes("TUGRA_ENTRYPOINT")
        ? { exitCode: 0, output: 'TUGRA_ENTRYPOINT=null\nTUGRA_CMD=["node","server.js"]\nTUGRA_HAS_SHELL=yes' }
        : { exitCode: 0, output: "TUGRA_ROLLOUT: converged" },
    );
    const { svc } = make({ sendImpl: send });
    await svc.deploy(app(), spec({ env: { FOO: "bar" } }), "dep1", { timeoutMs: 1000 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][1]).toContain("docker pull -q"); // inspect first
    const deployScript = send.mock.calls[1][1] as string;
    expect(deployScript).toContain("--secret source="); // env via secret
    expect(deployScript).not.toContain("FOO=bar"); // never plaintext
  });

  it("env + NO shell (distroless) → falls back to plaintext env, never breaks the app", async () => {
    const send = jest.fn(async (_s: string, cmd: string) =>
      cmd.includes("TUGRA_ENTRYPOINT")
        ? { exitCode: 0, output: "TUGRA_ENTRYPOINT=null\nTUGRA_CMD=null\nTUGRA_HAS_SHELL=no" }
        : { exitCode: 0, output: "TUGRA_ROLLOUT: converged" },
    );
    const { svc } = make({ sendImpl: send });
    await svc.deploy(app(), spec({ env: { FOO: "bar" } }), "dep1", { timeoutMs: 1000 });
    const deployScript = send.mock.calls[1][1] as string;
    expect(deployScript).not.toContain("--secret source=");
    expect(deployScript).toContain("--env 'FOO'"); // classic plaintext path — distroless app still runs
  });

  it("inspect failure aborts the deploy with a clear error (deploy script never dispatched)", async () => {
    const send = jest.fn(async (_s: string, cmd: string) =>
      cmd.includes("TUGRA_ENTRYPOINT") ? { exitCode: 1, output: "pull denied" } : { exitCode: 0, output: "TUGRA_ROLLOUT: converged" },
    );
    const { svc } = make({ sendImpl: send });
    await expect(svc.deploy(app(), spec({ env: { FOO: "bar" } }), "dep1", { timeoutMs: 1000 })).rejects.toThrow(/pull\/inspect|protect/i);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("SwarmDeployService — multiline env variables", () => {
  const mlSpec = () => spec({ env: { A: "1", PEM_KEY: "RAWPEM\nBODY\n" }, envMeta: { PEM_KEY: { multiline: true } } });
  const sendWith = (inspectOut: string) =>
    jest.fn(async (_s: string, cmd: string) => (cmd.includes("TUGRA_ENTRYPOINT") ? { exitCode: 0, output: inspectOut } : { exitCode: 0, output: "TUGRA_ROLLOUT: converged" }));
  const IMG = 'TUGRA_ENTRYPOINT=null\nTUGRA_CMD=["node","server.js"]\nTUGRA_HAS_SHELL=yes';

  it("appEnvConfigHash: identical without b64Keys, changes on a multiline toggle", () => {
    const env = { A: "1", PEM_KEY: "x" };
    expect(appEnvConfigHash(env, undefined)).toBe(appEnvConfigHash(env));
    expect(appEnvConfigHash(env, new Set())).toBe(appEnvConfigHash(env));
    expect(appEnvConfigHash(env, new Set(["PEM_KEY"]))).not.toBe(appEnvConfigHash(env));
  });

  it("shell + base64 image: probes base64, mints a secret with a KEY:b64= line, ML wrapper, never the raw value or plaintext", async () => {
    const send = sendWith(IMG + "\nTUGRA_HAS_BASE64=yes");
    const { svc } = make({ sendImpl: send });
    await svc.deploy(app(), mlSpec(), "dep1", { timeoutMs: 1000 });
    expect(send.mock.calls[0][1]).toContain("command -v base64");
    const script = send.mock.calls[1][1] as string;
    expect(script).toContain("base64 -d; printf x"); // the ML wrapper
    expect(script).not.toContain("RAWPEM");
    expect(script).not.toContain("--env-add");
    const b64 = (script.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d \| docker secret create/) ?? [])[1];
    const body = Buffer.from(b64, "base64").toString();
    expect(body).toBe(`A=1\nPEM_KEY:b64=${Buffer.from("RAWPEM\nBODY\n").toString("base64")}`);
  });

  it("image WITHOUT base64, or without a shell: throws a clear error and NEVER emits plaintext env", async () => {
    for (const out of [IMG + "\nTUGRA_HAS_BASE64=no", "TUGRA_ENTRYPOINT=null\nTUGRA_CMD=null\nTUGRA_HAS_SHELL=no\nTUGRA_HAS_BASE64=no"]) {
      const send = sendWith(out);
      const { svc } = make({ sendImpl: send });
      await expect(svc.deploy(app(), mlSpec(), "dep1", { timeoutMs: 1000 })).rejects.toThrow(/multiline variables \(PEM_KEY\) need a shell and base64 in the image; ghcr\.io\/org\/app:1 lacks them/);
      expect(send).toHaveBeenCalledTimes(1); // the deploy script was never dispatched
    }
  });

  it("an unflagged env keeps the classic path and never probes base64", async () => {
    const send = sendWith(IMG);
    const { svc } = make({ sendImpl: send });
    await svc.deploy(app(), spec({ env: { FOO: "bar" } }), "dep1", { timeoutMs: 1000 });
    expect(send.mock.calls[0][1]).not.toContain("base64");
    expect(send.mock.calls[1][1]).not.toContain("base64 -d; printf x");
  });

  it("the script-size preflight applies to the swarm deploy when multiline variables are used (and only then)", async () => {
    const big = "y".repeat(100 * 1024); // plain env of this size base64s past the bash -c argument limit
    const send = sendWith(IMG + "\nTUGRA_HAS_BASE64=yes");
    const { svc } = make({ sendImpl: send });
    await expect(svc.deploy(app(), spec({ env: { BIG: big, PEM_KEY: "a\nb" }, envMeta: { PEM_KEY: { multiline: true } } }), "dep1", { timeoutMs: 1000 })).rejects.toThrow(/deploy script is \d+ bytes; limit 122880/);
    expect(send).toHaveBeenCalledTimes(1); // only the inspect ran; the oversize deploy script was never dispatched
    const send2 = sendWith(IMG);
    const { svc: svc2 } = make({ sendImpl: send2 });
    await svc2.deploy(app(), spec({ env: { BIG: big } }), "dep1", { timeoutMs: 1000 }); // unflagged: today's behaviour
    expect(send2).toHaveBeenCalledTimes(2);
  });

  it("a key ending in :b64 is refused when multiline variables are used", async () => {
    const { svc } = make({ sendImpl: sendWith(IMG + "\nTUGRA_HAS_BASE64=yes") });
    await expect(svc.deploy(app(), spec({ env: { "x:b64": "1", PEM: "a\nb" }, envMeta: { PEM: { multiline: true } } }), "dep1", { timeoutMs: 1000 })).rejects.toThrow(/:b64/);
  });

  it("literal and buildTime do not change the secret (inert on swarm)", async () => {
    const hashOf = async (meta: AppSpec["envMeta"]) => {
      const send = sendWith(IMG);
      const { svc } = make({ sendImpl: send });
      await svc.deploy(app(), spec({ env: { FOO: "bar" }, envMeta: meta }), "dep1", { timeoutMs: 1000 });
      return (send.mock.calls[1][1] as string).match(/tugra\.app\.envhash='([0-9a-f]+)'/)![1];
    };
    expect(await hashOf({ FOO: { literal: true } })).toBe(await hashOf(undefined));
    expect(await hashOf({ FOO: { buildTime: true } })).toBe(await hashOf(undefined));
  });
});

describe("SwarmDeployService custom container labels (D5)", () => {
  it("passes custom labels + the scrub flag from the spec into the service script", async () => {
    const { svc, send } = make();
    await svc.deploy(app(), spec({ customLabels: { team: "core" }, customLabelsScrub: true }), "dep1", { timeoutMs: 300_000 });
    const script = send.mock.calls[0][1] as string;
    expect(script).toContain("--container-label 'team=core'");
    expect(script).toContain("--container-label-add 'team=core'");
    expect(script).toContain("TUGRA_CL_KEEP=' traefik.enable team '");
  });

  it("scrub-only (labels reset) emits the removal block without any add flags", async () => {
    const { svc, send } = make();
    await svc.deploy(app(), spec({ customLabels: null, customLabelsScrub: true }), "dep1", { timeoutMs: 300_000 });
    const script = send.mock.calls[0][1] as string;
    expect(script).toContain("--container-label-rm");
    expect(script.match(/--container-label-add \S+/g)).toEqual(["--container-label-add traefik.enable=false"]);
  });

  it("emits no label machinery when there are no labels and no scrub", async () => {
    const { svc, send } = make();
    await svc.deploy(app(), spec(), "dep1", { timeoutMs: 300_000 });
    expect((send.mock.calls[0][1] as string).replace(/--container-label(-add)? traefik\.enable=false/g, "")).not.toContain("container-label");
  });

  it("rollbackTo carries them too", async () => {
    const { svc, send } = make();
    await svc.rollbackTo(app(), spec({ customLabels: { team: "core" } }), "ghcr.io/org/app:0", null);
    expect(send.mock.calls[0][1] as string).toContain("--container-label-add 'team=core'");
  });
});


describe("SwarmDeployService.liveManager", () => {
  it("returns the manager only when it resolves AND its agent socket is up (a DB ONLINE status can be stale after a hub restart)", async () => {
    expect(await make().svc.liveManager("c1")).toBe("mgr");
    expect(await make({ online: () => false }).svc.liveManager("c1")).toBeNull();
  });
  it("never throws: an unformed swarm / offline manager is null", async () => {
    expect(await make({ swarmStatus: "NONE" }).svc.liveManager("c1")).toBeNull();
    expect(await make({ managerStatus: "OFFLINE" }).svc.liveManager("c1")).toBeNull();
  });
  it("uses a failover manager when the primary is offline", async () => {
    expect(await make({ managerStatus: "OFFLINE", backupManagerId: "mgr2" }).svc.liveManager("c1")).toBe("mgr2");
  });
  it("fails over to a connected backup when the primary is DB-ONLINE but has no socket (hub restarted while the primary is down)", async () => {
    const m = make({ managerStatus: "ONLINE", backupManagerId: "mgr2", backupStatus: "OFFLINE", online: (id) => id === "mgr2" });
    expect(await m.svc.liveManager("c1")).toBe("mgr2");
  });
  it("is null when the primary is DB-ONLINE and nobody has a socket", async () => {
    expect(await make({ managerStatus: "ONLINE", backupManagerId: "mgr2", online: () => false }).svc.liveManager("c1")).toBeNull();
  });
});

describe("SwarmDeployService.deploy — durable (hub-restart-surviving) mode", () => {
  function hooks() {
    const calls: string[] = [];
    return {
      calls,
      durable: {
        prepare: jest.fn(async () => void calls.push("prepare")),
        beforeDispatch: jest.fn(async (i: { managerId: string; reqId: string; timeoutMs: number; buildLog: string }) => void calls.push(`dispatch:${i.managerId}:${i.reqId}:${i.buildLog}`)),
      },
    };
  }

  it("journaling manager: prepare runs BEFORE any build/inspect, then the ONE mutating command is sent durable (reqId dep-<id>) with beforeSend persisting the dispatch BEFORE the frame leaves", async () => {
    const h = hooks();
    const order = h.calls;
    const send = jest.fn(async (_id: string, cmd: string, _cap: string, _t: number, _chunk?: unknown, _start?: unknown, opts?: { reqId?: string; durable?: boolean; beforeSend?: (r: string) => Promise<void> }) => {
      order.push(opts ? "send:durable" : cmd.includes("docker build") ? "send:build" : "send:other");
      if (opts?.beforeSend) await opts.beforeSend(opts.reqId!);
      return { exitCode: 0, output: "TUGRA_SVC_DIGEST=ghcr.io/org/app@sha256:" + "d".repeat(64) };
    });
    const { svc } = make({ sendImpl: send as unknown as jest.Mock, journal: true });
    await svc.deploy(app(), spec(), "dep1", { timeoutMs: 300_000, durable: h.durable });
    expect(order[0]).toBe("prepare");
    const sendIdx = order.indexOf("send:durable");
    expect(order[sendIdx + 1]).toMatch(/^dispatch:mgr:dep-dep1:/); // hook ran inside the send, before the frame
    const opts = send.mock.calls.at(-1)![6]!;
    expect(opts).toMatchObject({ reqId: "dep-dep1", durable: true });
    expect(h.durable.beforeDispatch).toHaveBeenCalledWith(expect.objectContaining({ managerId: "mgr", reqId: "dep-dep1", timeoutMs: expect.any(Number) }));
    // the hook receives the SAME timeout the command is sent with (deadline computed from it)
    expect(h.durable.beforeDispatch.mock.calls[0][0].timeoutMs).toBe(send.mock.calls.at(-1)![3]);
  });

  it("only the final service command is durable — the read-only image inspect (env present) stays a plain command", async () => {
    const h = hooks();
    const send = jest.fn(async (_id: string, cmd: string, _cap: string, _t: number, _c?: unknown, _s?: unknown, opts?: { beforeSend?: (r: string) => Promise<void>; reqId?: string }) => {
      await opts?.beforeSend?.(opts.reqId!);
      return { exitCode: 0, output: cmd.includes("inspect") ? '{"Entrypoint":["/app"],"Cmd":null}\nTUGRA_HAS_SHELL=1' : "TUGRA_SVC_DIGEST=x@sha256:1" };
    });
    const { svc } = make({ sendImpl: send as unknown as jest.Mock, journal: true });
    await svc.deploy(app(), spec({ env: { A: "1" } }), "dep1", { timeoutMs: 300_000, durable: h.durable });
    const durableCalls = send.mock.calls.filter((c) => c[6]);
    expect(durableCalls).toHaveLength(1);
    expect(h.durable.prepare).toHaveBeenCalledTimes(1);
    expect(h.durable.beforeDispatch).toHaveBeenCalledTimes(1);
  });

  it("OLD agent (no cmd_journal_v1): hooks are never called and the legacy 5-argument call shape is unchanged", async () => {
    const h = hooks();
    const { svc, send } = make({ journal: false });
    await svc.deploy(app(), spec(), "dep1", { timeoutMs: 300_000, durable: h.durable });
    expect(h.durable.prepare).not.toHaveBeenCalled();
    expect(h.durable.beforeDispatch).not.toHaveBeenCalled();
    expect(send.mock.calls.at(-1)).toHaveLength(7); // the legacy 5 arguments + the sensitive flag
    expect(send.mock.calls.at(-1)![6]).toEqual({ sensitive: true });
  });

  it("no hooks supplied (rollback / other callers): the legacy call shape regardless of the agent", async () => {
    const { svc, send } = make({ journal: true });
    await svc.deploy(app(), spec(), "dep1", { timeoutMs: 300_000 });
    expect(send.mock.calls.at(-1)).toHaveLength(7); // the legacy 5 arguments + the sensitive flag
    expect(send.mock.calls.at(-1)![6]).toEqual({ sensitive: true });
  });

  it("a beforeDispatch failure (lost lease) aborts before the command is sent", async () => {
    const h = hooks();
    h.durable.beforeDispatch.mockRejectedValue(new Error("deploy lease lost before dispatch"));
    const send = jest.fn(async (_id: string, _cmd: string, _cap: string, _t: number, _c?: unknown, _s?: unknown, opts?: { beforeSend?: (r: string) => Promise<void>; reqId?: string }) => {
      await opts?.beforeSend?.(opts.reqId!); // the gateway awaits this before writing the frame
      throw new Error("frame must not be written");
    });
    const { svc } = make({ sendImpl: send as unknown as jest.Mock, journal: true });
    await expect(svc.deploy(app(), spec(), "dep1", { timeoutMs: 300_000, durable: h.durable })).rejects.toThrow("lease lost");
  });
});
