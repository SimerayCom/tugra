import { unwrapHostScript } from "../common/host-exec";
import { InPlaceWorldService } from "./inplace-world.service";

function make() {
  const prisma = {
    server: { findUnique: jest.fn(), update: jest.fn(async () => ({})) },
    bulkOperation: { findUnique: jest.fn(async () => ({ id: "op1" })) },
    bulkTask: { findMany: jest.fn() },
    application: { findMany: jest.fn(), findUnique: jest.fn() },
    database: { findMany: jest.fn(), findUnique: jest.fn() },
    migrationHeldSetting: { findFirst: jest.fn(async () => null) },
    appServiceDomain: { findMany: jest.fn(async () => [{ hostname: "svc.example.com" }]) },
    coolifyTakeover: { count: jest.fn(async () => 0) },
    migrationRun: { count: jest.fn(async () => 0) },
    migrationRunServerLock: { count: jest.fn(async () => 0) },
    deployment: { create: jest.fn(async () => ({ id: "dep1" })), update: jest.fn(async () => ({})), deleteMany: jest.fn(async () => ({ count: 1 })), findUnique: jest.fn() },
  };
  const agentWs = { sendCommand: jest.fn(async () => ({ exitCode: 0, output: "ok" })) };
  const apps = { rollback: jest.fn(), deploy: jest.fn(), stop: jest.fn(), setSource: jest.fn(async () => ({ warnings: [] })), setComposeFile: jest.fn(async () => undefined) };
  const proxyOps = { start: jest.fn(), status: jest.fn(async () => ({ status: "running" })) };
  const databases = { provision: jest.fn(async () => ({ status: "RUNNING" })), stop: jest.fn(async () => undefined), setImage: jest.fn(async () => ({ changed: true })) };
  const crypto = { decrypt: jest.fn((s: string) => s) };
  const w = new InPlaceWorldService(prisma as never, agentWs as never, apps as never, proxyOps as never, databases as never, crypto as never);
  return { w, prisma, agentWs, apps, proxyOps, databases, crypto };
}

describe("InPlaceWorldService", () => {
  it("opApps keeps only the apps of this team that sit on this server, so another team's op contributes nothing", async () => {
    const { w, prisma } = make();
    prisma.bulkTask.findMany.mockResolvedValue([
      { itemRef: "app:s:u1", resourceId: "a1", result: { containerPrefix: "pre" } },
      { itemRef: "app:s:u2", resourceId: "a2", result: null },
    ]);
    prisma.application.findMany.mockResolvedValue([{ id: "a1" }]);
    expect(await w.opApps("op1", "team1", "srv1")).toEqual([{ appId: "a1", itemRef: "app:s:u1", containerPrefix: "pre" }]);
    expect(prisma.application.findMany).toHaveBeenCalledWith({ where: { id: { in: ["a1", "a2"] }, teamId: "team1", serverId: "srv1" }, select: { id: true } });
  });
  it("a takeover left behind by the team the server came from does not keep it busy", async () => {
    const { w, prisma } = make();
    prisma.server.findUnique.mockResolvedValue({ teamId: "t2" });
    await w.serverBusy("s");
    expect(prisma.coolifyTakeover.count).toHaveBeenCalledWith({ where: expect.objectContaining({ serverId: "s", teamId: "t2" }) });
  });
  describe("carryBackfill", () => {
    const withImporter = (pending: number, result?: { state: string; carried: number; blocked: Array<{ name: string }>; failed: string[] }) => {
      const m = make();
      const importer = { carryPending: jest.fn(async () => pending), backfillCarry: jest.fn(async () => result) };
      const w = new InPlaceWorldService(m.prisma as never, m.agentWs as never, m.apps as never, m.proxyOps as never, m.databases as never, m.crypto as never, importer as never);
      return { ...m, w, importer };
    };
    it("an import that is up to date needs no run row, no session and no source", async () => {
      const { w, importer, prisma } = withImporter(0);
      expect(await w.carryBackfill("u1", "run1", "op1")).toEqual({ state: "current", carried: 0, apps: [] });
      expect(importer.backfillCarry).not.toHaveBeenCalled();
      expect(prisma.migrationRun).not.toHaveProperty("findUnique");
    });
    it("a stale import is carried through the run's session, and the apps that failed or are blocked are named once", async () => {
      const { w, importer, prisma } = withImporter(2, { state: "blocked", carried: 1, blocked: [{ name: "shop-web" }], failed: ["shop-web", "blog"] });
      (prisma.migrationRun as unknown as { findUnique: jest.Mock }).findUnique = jest.fn(async () => ({ sessionId: "s-1" }));
      expect(await w.carryBackfill("u1", "run1", "op1")).toEqual({ state: "blocked", carried: 1, apps: ["shop-web", "blog"] });
      expect(importer.backfillCarry).toHaveBeenCalledWith("u1", { opId: "op1", sessionId: "s-1" });
    });
    it("a world without the importer carries nothing", async () => {
      const { w } = make();
      expect(await w.carryBackfill("u1", "run1", "op1")).toMatchObject({ state: "current" });
      expect(await w.carryPending("op1")).toBe(0);
    });
  });
  it("a database backup the move carried and holds until the switch counts as on: the switch turns it on with Coolify's schedule", async () => {
    const { w, prisma } = make();
    prisma.database.findUnique.mockResolvedValue({ backupEnabled: false, backupCron: "0 3 * * *" });
    expect(await w.databaseBackupOn("db1")).toBe(false);
    prisma.migrationHeldSetting.findFirst.mockResolvedValueOnce({ id: "h1" } as never);
    expect(await w.databaseBackupOn("db1")).toBe(true);
    expect(prisma.migrationHeldSetting.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: { kind: "backup", targetId: "db1", enabled: true, releasedAt: null } }));
    prisma.database.findUnique.mockResolvedValue({ backupEnabled: true, backupCron: "0 3 * * *" });
    expect(await w.databaseBackupOn("db1")).toBe(true);
  });

  it("opApps is null for an unknown op", async () => {
    const { w, prisma } = make();
    prisma.bulkOperation.findUnique.mockResolvedValueOnce(null as never);
    expect(await w.opApps("nope", "t", "s")).toBeNull();
  });
  it("app reads the hosts it serves (domain, extra domains, compose service hosts) and its declared volumes and mounts", async () => {
    const { w, prisma } = make();
    prisma.application.findUnique.mockResolvedValue({ id: "a1", teamId: "t", serverId: "s", name: "web", domain: "a.example.com", extraDomains: ["b.example.com"], volumes: [{ name: "data", path: "/data" }, { bad: 1 }], hostMounts: [{ hostPath: "/srv", containerPath: "/m" }], gitBranch: "main" });
    expect(await w.app("a1")).toEqual({ id: "a1", teamId: "t", serverId: "s", name: "web", hosts: ["a.example.com", "b.example.com", "svc.example.com"], volumes: [{ name: "data", path: "/data" }], hostMounts: [{ hostPath: "/srv", containerPath: "/m", readOnly: true }], gitBranch: "main" });
  });
  describe("pinExact: the record keeps the exact image the Coolify container runs", () => {
    const D1 = `sha256:${"1".repeat(64)}`;
    it("an IMAGE app takes repo:tag@digest of the image the container runs; a host that reported nothing changes nothing", async () => {
      const { w, prisma, apps } = make();
      prisma.application.findUnique.mockResolvedValue({ source: "IMAGE", image: "ghcr.io/x/web:latest" });
      expect(await w.pinExact("u1", { kind: "app", id: "a1", image: "ghcr.io/x/web:latest", repoDigests: [`ghcr.io/x/web@${D1}`] })).toBe("pinned");
      expect(apps.setSource).toHaveBeenCalledWith("u1", "a1", { image: `ghcr.io/x/web:latest@${D1}` });
      expect(await w.pinExact("u1", { kind: "app", id: "a1", image: "ghcr.io/x/web:latest" })).toBe("unknown");
      expect(apps.setSource).toHaveBeenCalledTimes(1);
    });
    it("a database that was never started takes the tag the source container runs, pinned to its digest; a started one never changes", async () => {
      const { w, prisma, databases } = make();
      prisma.database.findUnique.mockResolvedValueOnce({ image: "postgres:16", status: "NEW" });
      expect(await w.pinExact("u1", { kind: "database", id: "d1", image: "postgres:16-alpine", repoDigests: [`postgres@${D1}`] })).toBe("pinned");
      expect(databases.setImage).toHaveBeenCalledWith("u1", "d1", `postgres:16-alpine@${D1}`);
      prisma.database.findUnique.mockResolvedValueOnce({ image: "postgres:16", status: "STOPPED" });
      expect(await w.pinExact("u1", { kind: "database", id: "d1", image: "postgres:16-alpine", repoDigests: [`postgres@${D1}`] })).toBe("refused"); // started: the record cannot take it, and the caller must not start it
      expect(databases.setImage).toHaveBeenCalledTimes(1);
    });
    it("a record already on the image answers same; a record of another repository answers refused and is never overwritten", async () => {
      const { w, prisma, apps } = make();
      prisma.application.findUnique.mockResolvedValue({ source: "IMAGE", image: `ghcr.io/x/web:latest@${D1}` });
      expect(await w.pinExact("u1", { kind: "app", id: "a1", image: "ghcr.io/x/web:latest", repoDigests: [`ghcr.io/x/web@${D1}`] })).toBe("same");
      prisma.application.findUnique.mockResolvedValue({ source: "IMAGE", image: "ghcr.io/other/web:latest" });
      expect(await w.pinExact("u1", { kind: "app", id: "a1", image: "ghcr.io/x/web:latest", repoDigests: [`ghcr.io/x/web@${D1}`] })).toBe("refused");
      prisma.application.findUnique.mockResolvedValue({ source: "COMPOSE", composeFile: "services:\n  db:\n    image: mariadb:11\n" });
      expect(await w.pinExact("u1", { kind: "service", id: "s1", members: [{ service: "db", image: "postgres:16", repoDigests: [`postgres@${D1}`] }] })).toBe("refused");
      expect(apps.setSource).not.toHaveBeenCalled();
      expect(apps.setComposeFile).not.toHaveBeenCalled();
    });
    it("a stack's stored compose gets each member's exact image; a member with no digest keeps what it has", async () => {
      const { w, prisma, apps } = make();
      prisma.application.findUnique.mockResolvedValue({ source: "COMPOSE", composeFile: "services:\n  db:\n    image: postgres:16\n  web:\n    image: nginx:1.27\n" });
      expect(await w.pinExact("u1", { kind: "service", id: "s1", members: [{ service: "db", image: "postgres:16", repoDigests: [`postgres@${D1}`] }, { service: "web", image: "nginx:1.27" }] })).toBe("pinned");
      const written = (apps.setComposeFile.mock.calls[0] as unknown as [string, string, string])[2];
      expect(written).toContain(`image: postgres:16@${D1}`);
      expect(written).toContain("image: nginx:1.27\n");
    });
  });
  describe("pinExact with a local tag: the record is written with Tugra's own name for the image the container runs", () => {
    const local = `localhost/tugra-exact/app-a1:${"5".repeat(12)}`;
    it("an app: the tag replaces the image name the record holds, whatever digests the host reported (the tag names the very image)", async () => {
      const { w, prisma, apps } = make();
      prisma.application.findUnique.mockResolvedValue({ source: "IMAGE", image: "getmeili/meilisearch:latest" });
      expect(await w.pinExact("u1", { kind: "app", id: "a1", image: "getmeili/meilisearch:latest", repoDigests: [`getmeili/meilisearch@${`sha256:${"1".repeat(64)}`}`], local })).toBe("pinned");
      expect(apps.setSource).toHaveBeenCalledWith("u1", "a1", { image: local });
    });
    it("a database and a stack's members take theirs the same way; a member without one keeps its registry pin", async () => {
      const { w, prisma, databases, apps } = make();
      prisma.database.findUnique.mockResolvedValueOnce({ image: "postgres:18-alpine", status: "NEW" });
      expect(await w.pinExact("u1", { kind: "database", id: "d1", image: "postgres:18-alpine", local: `localhost/tugra-exact/database-d1:${"5".repeat(12)}` })).toBe("pinned");
      expect(databases.setImage).toHaveBeenCalledWith("u1", "d1", `localhost/tugra-exact/database-d1:${"5".repeat(12)}`);
      prisma.application.findUnique.mockResolvedValue({ source: "COMPOSE", composeFile: "services:\n  s:\n    image: getmeili/meilisearch:latest\n  db:\n    image: postgres:16\n" });
      const sl = `localhost/tugra-exact/service-s1:${"5".repeat(12)}`;
      expect(await w.pinExact("u1", { kind: "service", id: "s1", members: [{ service: "s", image: "getmeili/meilisearch:latest", local: sl }, { service: "db", image: "postgres:16", repoDigests: [`postgres@${"sha256:" + "1".repeat(64)}`] }] })).toBe("pinned");
      const written = (apps.setComposeFile.mock.calls[0] as unknown as [string, string, string])[2];
      expect(written).toContain(`image: ${sl}`);
      expect(written).toContain("image: postgres:16@sha256:");
    });
  });
  describe("appNetworks / setAppNetworks: an app that talks to a service joins its network", () => {
    const row = (over: Record<string, unknown> = {}) => ({ networks: ["mine"], source: "IMAGE", clusterId: null, isPreview: false, dockerOptions: null, ...over });
    it("a docker-run app takes networks; a compose app, a swarm app, a preview and one with a raw --network do not", async () => {
      const { w, prisma } = make();
      prisma.application.findUnique.mockResolvedValue(row());
      expect(await w.appNetworks("a1")).toEqual({ networks: ["mine"], settable: true });
      for (const over of [{ source: "COMPOSE" }, { clusterId: "c1" }, { isPreview: true }, { dockerOptions: "--network=other" }, { dockerOptions: "--memory 1g --net host" }]) {
        prisma.application.findUnique.mockResolvedValue(row(over));
        expect(await w.appNetworks("a1")).toMatchObject({ settable: false });
      }
      prisma.application.findUnique.mockResolvedValue(null as never);
      expect(await w.appNetworks("gone")).toBeNull();
    });
    it("the write goes through the app's own network setter (its checks and its audit)", async () => {
      const { w, apps } = make();
      (apps as unknown as { setNetworks: jest.Mock }).setNetworks = jest.fn(async () => undefined);
      await w.setAppNetworks("u1", "a1", ["mine", "svcnet"]);
      expect((apps as unknown as { setNetworks: jest.Mock }).setNetworks).toHaveBeenCalledWith("u1", "a1", { networks: ["mine", "svcnet"] });
    });
  });
  describe("appDbNetwork / setAppDbNetwork: an app that reaches a database by name joins the database network", () => {
    const row = (over: Record<string, unknown> = {}) => ({ dbNetwork: false, source: "GIT", clusterId: null, isPreview: false, dockerOptions: null, ...over });
    it("reads the flag; a compose app, a swarm app, a preview and one with a raw --network cannot take it", async () => {
      const { w, prisma } = make();
      prisma.application.findUnique.mockResolvedValue(row({ dbNetwork: true }));
      expect(await w.appDbNetwork("a1")).toEqual({ on: true, settable: true });
      for (const over of [{ source: "COMPOSE" }, { clusterId: "c1" }, { isPreview: true }, { dockerOptions: "--network=other" }]) {
        prisma.application.findUnique.mockResolvedValue(row(over));
        expect(await w.appDbNetwork("a1")).toMatchObject({ on: false, settable: false });
      }
      prisma.application.findUnique.mockResolvedValue(null as never);
      expect(await w.appDbNetwork("gone")).toBeNull();
    });
    it("the write goes through the app's own setter (its checks and its audit)", async () => {
      const { w, apps } = make();
      (apps as unknown as { setDbNetwork: jest.Mock }).setDbNetwork = jest.fn(async () => undefined);
      await w.setAppDbNetwork("u1", "a1", true);
      expect((apps as unknown as { setDbNetwork: jest.Mock }).setDbNetwork).toHaveBeenCalledWith("u1", "a1", true);
    });
  });
  it("runs scripts through the agent's deploy capability and nothing else", async () => {
    const { w, agentWs } = make();
    await w.exec("srv1", "echo hi", 5000);
    expect(agentWs.sendCommand).toHaveBeenCalledWith("srv1", "echo hi", "deploy", 5000);
  });
  it("the host-context flags wrap the script (host network / host namespaces)", async () => {
    const { w, agentWs } = make();
    await w.exec("srv1", "echo hi", 5000, { hostNetwork: true });
    await w.exec("srv1", "echo hi", 5000, { hostNamespaces: true });
    const [net, ns] = agentWs.sendCommand.mock.calls.map((c: unknown[]) => String(c[1]));
    expect(net).toContain("--network host");
    expect(ns).toContain("nsenter -t 1 -m");
    expect(unwrapHostScript(net)).toBe("echo hi");
    expect(unwrapHostScript(ns)).toBe("echo hi");
  });
  it("a server is busy while a takeover or a guided run holds it", async () => {
    const { w, prisma } = make();
    expect(await w.serverBusy("s")).toBe(false);
    prisma.coolifyTakeover.count.mockResolvedValueOnce(1);
    expect(await w.serverBusy("s")).toBe(true);
    prisma.migrationRun.count.mockResolvedValueOnce(1);
    expect(await w.serverBusy("s")).toBe(true);
  });
  it("a server is busy while another open run locks it as the source host of a copy (its freeze stops Coolify's writers there)", async () => {
    const { w, prisma } = make();
    prisma.migrationRunServerLock.count.mockResolvedValueOnce(1);
    expect(await w.serverBusy("s", "run1")).toBe(true);
    expect(prisma.migrationRunServerLock.count).toHaveBeenCalledWith({ where: { serverId: "s", run: { targetServerId: { not: "s" }, id: { not: "run1" } } } });
  });
  it("the guided run that carries the takeover is not 'another' holder of the server, in either table (rows with no run still count)", async () => {
    const { w, prisma } = make();
    await w.serverBusy("s", "run1");
    expect(prisma.migrationRun.count).toHaveBeenLastCalledWith({ where: expect.objectContaining({ targetServerId: "s", id: { not: "run1" } }) });
    expect(prisma.coolifyTakeover.count).toHaveBeenLastCalledWith({ where: expect.objectContaining({ serverId: "s", OR: [{ runId: null }, { runId: { not: "run1" } }] }) });
    await w.serverBusy("s");
    expect(prisma.migrationRun.count).toHaveBeenLastCalledWith({ where: expect.not.objectContaining({ id: expect.anything() }) });
  });
  it("the adopted deployment is a successful row with the tag the rollback path runs, and only takeover rows can be dropped", async () => {
    const { w, prisma } = make();
    expect(await w.createAdoptDeployment("app1", "abc1234")).toBe("dep1");
    expect(prisma.deployment.create).toHaveBeenCalledWith({ data: expect.objectContaining({ appId: "app1", status: "SUCCESS", trigger: "takeover", commitSha: "abc1234" }) });
    expect(prisma.deployment.update).toHaveBeenCalledWith({ where: { id: "dep1" }, data: { imageTag: "tugra_app1:dep1" } });
    await w.dropAdoptDeployment("dep1");
    expect(prisma.deployment.deleteMany).toHaveBeenCalledWith({ where: { id: "dep1", trigger: "takeover" } });
  });
  it("runAdopted is ok only when the rollback succeeded", async () => {
    const { w, apps } = make();
    apps.rollback.mockResolvedValueOnce({ status: "SUCCESS" } as never).mockResolvedValueOnce({ status: "FAILED" } as never).mockResolvedValueOnce(null as never);
    expect(await w.runAdopted("u", "app1", "dep1")).toEqual({ ok: true });
    expect(await w.runAdopted("u", "app1", "dep1")).toEqual({ ok: false });
    expect(await w.runAdopted("u", "app1", "dep1")).toEqual({ ok: false });
    expect(apps.rollback).toHaveBeenCalledWith("u", "app1", "dep1");
  });
  it("deployState maps the row and treats an unknown status as failed", async () => {
    const { w, prisma } = make();
    prisma.deployment.findUnique.mockResolvedValueOnce({ status: "SUCCESS" } as never).mockResolvedValueOnce({ status: "CANCELLED" } as never).mockResolvedValueOnce(null as never);
    expect(await w.deployState("d")).toBe("SUCCESS");
    expect(await w.deployState("d")).toBe("FAILED");
    expect(await w.deployState("d")).toBe("unknown");
  });

  it("opDatabases keeps only the databases of this team that sit on this server", async () => {
    const { w, prisma } = make();
    prisma.bulkTask.findMany.mockResolvedValue([
      { itemRef: "database:s:u1", resourceId: "d1" },
      { itemRef: "database:s:u2", resourceId: "d2" },
    ]);
    prisma.database.findMany.mockResolvedValue([{ id: "d1" }]);
    expect(await w.opDatabases("op1", "team1", "srv1")).toEqual([{ databaseId: "d1", itemRef: "database:s:u1" }]);
    expect(prisma.database.findMany).toHaveBeenCalledWith({ where: { id: { in: ["d1", "d2"] }, teamId: "team1", serverId: "srv1" }, select: { id: true } });
    expect(prisma.bulkTask.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ kind: "database", resourceType: "database", status: "DONE" }) }));
  });
  it("database reads the engine, the image Tugra runs it on, the data mount and the declared extra volumes", async () => {
    const { w, prisma } = make();
    prisma.database.findUnique.mockResolvedValue({ id: "d1", teamId: "t", serverId: "s", name: "main", engine: "POSTGRES", version: "16", image: null, pgParentMount: false, volumes: [{ name: "ext", path: "/ext" }, { bad: 1 }] });
    expect(await w.database("d1")).toEqual({ id: "d1", teamId: "t", serverId: "s", name: "main", engine: "POSTGRES", image: "postgres:16", dataMount: "/var/lib/postgresql/data", volumes: [{ name: "ext", path: "/ext" }], hostPort: null });
  });
  it("a database is started and stopped through the database service, and only a RUNNING provision is ok", async () => {
    const { w, databases, prisma, agentWs } = make();
    prisma.database.findUnique.mockResolvedValue({ serverId: "srv1" });
    agentWs.sendCommand.mockResolvedValue({ exitCode: 0, output: "false\n" });
    expect(await w.runDatabase("u", "d1")).toEqual({ ok: true });
    databases.provision.mockResolvedValueOnce({ status: "FAILED" });
    expect(await w.runDatabase("u", "d1")).toEqual({ ok: false });
    await w.stopDatabase("u", "d1");
    // the same grace Coolify's containers get at the switch (a large database flushes instead of being killed into crash recovery)
    expect(databases.stop).toHaveBeenCalledWith("u", "d1", { graceSec: 120 });
  });
  it("stopping Tugra's database is proven: a container that still runs (the service swallows a failed stop) fails it, so the give-back never goes on", async () => {
    const { w, prisma, agentWs } = make();
    prisma.database.findUnique.mockResolvedValue({ serverId: "srv1" });
    agentWs.sendCommand.mockResolvedValueOnce({ exitCode: 0, output: "absent" });
    await expect(w.stopDatabase("u", "d1")).resolves.toBeUndefined();
    agentWs.sendCommand.mockResolvedValueOnce({ exitCode: 0, output: "true" });
    await expect(w.stopDatabase("u", "d1")).rejects.toThrow("database still running");
    agentWs.sendCommand.mockResolvedValueOnce({ exitCode: 0, output: "" });
    await expect(w.stopDatabase("u", "d1")).rejects.toThrow("database still running");
    expect(agentWs.sendCommand).toHaveBeenLastCalledWith("srv1", expect.stringContaining("tugra_db_d1"), "deploy", expect.any(Number));
  });
  it("appMentions searches the decrypted environment for the names and returns nothing of it; an unreadable environment is null", async () => {
    const { w, prisma, crypto } = make();
    prisma.application.findUnique.mockResolvedValue({ env: null, envEnc: "enc" });
    crypto.decrypt.mockReturnValue(JSON.stringify({ DATABASE_URL: "postgres://u:pw-canary@tugra_db_d1:5432/x", OTHER: "x" }));
    expect(await w.appMentions("a1", ["tugra_db_d1"])).toBe(true);
    expect(await w.appMentions("a1", ["tugra_db_d9"])).toBe(false);
    crypto.decrypt.mockImplementation(() => {
      throw new Error("bad key");
    });
    expect(await w.appMentions("a1", ["tugra_db_d1"])).toBeNull();
    prisma.application.findUnique.mockResolvedValue(null);
    expect(await w.appMentions("a1", ["x"])).toBeNull();
  });

  it("opServices keeps only the compose services of this team that sit on this server, from the op's service tasks", async () => {
    const { w, prisma } = make();
    prisma.bulkTask.findMany.mockResolvedValue([
      { itemRef: "service:s:u1", resourceId: "a1" },
      { itemRef: "service:s:u2", resourceId: "a2" },
      { itemRef: "service:s:u3", resourceId: null },
    ]);
    prisma.application.findMany.mockResolvedValue([{ id: "a1" }]);
    expect(await w.opServices("op1", "team1", "srv1")).toEqual([{ appId: "a1", itemRef: "service:s:u1" }]);
    expect(prisma.bulkTask.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ kind: "service", resourceType: "application", status: "DONE" }) }));
    expect(prisma.application.findMany).toHaveBeenCalledWith({ where: { id: { in: ["a1", "a2"] }, teamId: "team1", serverId: "srv1" }, select: { id: true } });
    prisma.bulkOperation.findUnique.mockResolvedValueOnce(null as never);
    expect(await w.opServices("nope", "t", "s")).toBeNull();
  });
  it("opApps and opServices never mix: apps are the op's app tasks, services its service tasks", async () => {
    const { w, prisma } = make();
    prisma.bulkTask.findMany.mockResolvedValue([]);
    prisma.application.findMany.mockResolvedValue([]);
    await w.opApps("op1", "t", "s");
    await w.opServices("op1", "t", "s");
    const kinds = prisma.bulkTask.findMany.mock.calls.map((c) => (c[0] as { where: { kind: string } }).where.kind);
    expect(kinds).toEqual(["app", "service"]);
  });
  it("service reads the compose project, the stored compose, its volumes, its network attachments, and whether the takeover can drive it", async () => {
    const { w, prisma } = make();
    prisma.application.findUnique
      .mockResolvedValueOnce({ id: "a1", teamId: "t", serverId: "s", name: "blog", domain: null, extraDomains: [], volumes: [], hostMounts: [] } as never)
      .mockResolvedValueOnce({
        source: "COMPOSE",
        composeFile: "services:\n  web:\n    image: x\n    volumes:\n      - data:/d\nvolumes:\n  data: {}\n",
        composePath: null,
        gitUrl: null,
        composeAdopt: null,
        clusterId: null,
        composeNetworks: [{ network: "n", service: "web", aliases: ["w", 3] }, { bad: 1 }],
      } as never);
    expect(await w.service("a1")).toEqual({
      id: "a1",
      teamId: "t",
      serverId: "s",
      name: "blog",
      hosts: ["svc.example.com"],
      volumes: [],
      hostMounts: [],
      project: "tugra_a1",
      composeFile: expect.stringContaining("services:"),
      composeVolumes: [{ key: "data", dockerName: "tugra_a1_data", external: false }],
      networks: [{ network: "n", service: "web", aliases: ["w"] }],
      usable: true,
      source: undefined,
      serviceDomains: [{ hostname: "svc.example.com" }],
    });
  });
  it("a git compose, an adopted project, a clustered app and a non-compose app are not usable", async () => {
    const { w, prisma } = make();
    const base = { id: "a1", teamId: "t", serverId: "s", name: "blog", domain: null, extraDomains: [], volumes: [], hostMounts: [] };
    const compose = { source: "COMPOSE", composeFile: "services:\n  web:\n    image: x\n", composePath: null, gitUrl: null, composeAdopt: null, clusterId: null, composeNetworks: null };
    for (const over of [{ composePath: "docker-compose.yml" }, { gitUrl: "https://x/y.git" }, { composeAdopt: { v: 1 } }, { clusterId: "c1" }, { source: "IMAGE" }, { composeFile: null }]) {
      prisma.application.findUnique.mockResolvedValueOnce(base as never).mockResolvedValueOnce({ ...compose, ...over } as never);
      expect((await w.service("a1"))!.usable).toBe(false);
    }
    prisma.application.findUnique.mockResolvedValueOnce(null as never);
    expect(await w.service("ghost")).toBeNull();
  });
  it("the adopted compose deployment is a successful row that carries the stored compose file, so the rollback path can run the stack", async () => {
    const { w, prisma } = make();
    prisma.application.findUnique.mockResolvedValueOnce({ composeFile: "services:\n  web:\n    image: x\n" } as never);
    expect(await w.createAdoptComposeDeployment("a1")).toBe("dep1");
    expect(prisma.deployment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ appId: "a1", status: "SUCCESS", trigger: "takeover", configSnapshot: { snapV: 2, source: "COMPOSE", composeFile: "services:\n  web:\n    image: x\n" } }),
    });
    prisma.application.findUnique.mockResolvedValueOnce({ composeFile: null } as never);
    await expect(w.createAdoptComposeDeployment("a1")).rejects.toThrow("no stored compose file");
  });
  it("network attachments go through the apps service, which re-checks the owner's rights", async () => {
    const { w, apps } = make();
    (apps as unknown as { setComposeNetworks: jest.Mock }).setComposeNetworks = jest.fn(async () => undefined);
    await w.setComposeNetworks("u", "a1", [{ network: "n", service: "web", aliases: [] }]);
    expect((apps as unknown as { setComposeNetworks: jest.Mock }).setComposeNetworks).toHaveBeenCalledWith("u", "a1", [{ network: "n", service: "web", aliases: [] }]);
  });
});
