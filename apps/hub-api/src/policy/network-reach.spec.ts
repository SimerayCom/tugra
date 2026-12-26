import { NotFoundException } from "@nestjs/common";
import type { CryptoService } from "../crypto/crypto.service";
import type { PrismaService } from "../prisma/prisma.service";
import { appNetworks, hostsIn, managedIds } from "./network-reach";
import { NetworkReachService } from "./network-reach.service";

const APP1 = "cmx5w3h5m2x4iry0122pbzhr1";
const APP2 = "cmx5w3h5m2x4iry0122pbzhr2";
const APP3 = "cmx5w3h5m2x4iry0122pbzhr3";
const DB1 = "cmx5w3h5m2x4iry0122pbzhd1";
const DB2 = "cmx5w3h5m2x4iry0122pbzhd2";

describe("what a setting names", () => {
  it("managed container names: an app, a service of a stack, a database; not a longer word around one", () => {
    expect(managedIds(`http://tugra_${APP1}:3000 tugra_${APP2}-web-1 postgres://u:p@tugra_db_${DB1}:5432/x`)).toEqual([APP1, APP2, DB1]);
    expect(managedIds(`mytugra_${APP1} tugra_dbv_${DB1}_data tugra_short`)).toEqual([]);
  });
  it("hosts: of every address in the value, or the value itself when it is a host", () => {
    expect(hostsIn("postgres://user:p%40ss@Main-DB:5432/app?x=1")).toEqual(["main-db"]);
    expect(hostsIn("mongodb://u:p@m1:27017,m2:27017/db")).toEqual(["m1", "m2"]);
    expect(hostsIn("cache:6379")).toEqual(["cache"]);
    expect(hostsIn("k1:9092, k2:9092")).toEqual(["k1", "k2"]);
    expect(hostsIn("a sentence about cache")).toEqual([]);
  });
});

describe("the networks a deploy gives an app", () => {
  const row = { id: APP1, source: "IMAGE", domain: null, dbNetwork: false, dockerOptions: null, networks: [], composeNetworks: null };
  it("follows the deploy's own plan", () => {
    expect(appNetworks(row, false)).toEqual(["tugra-apps"]);
    expect(appNetworks({ ...row, domain: "a.example.com", dbNetwork: true, networks: ["own"] }, false)).toEqual(["tugra-proxy", "tugra-net", "own"]);
    expect(appNetworks({ ...row, dockerOptions: "--network host" }, false)).toEqual(["host"]);
    expect(appNetworks({ ...row, dockerOptions: "--network none" }, false)).toEqual([]);
  });
  it("a stack: the proxy's when a service is routed, the databases' when it is linked, and the ones it names", () => {
    const stack = { ...row, source: "COMPOSE" };
    expect(appNetworks(stack, false)).toEqual([]);
    expect(appNetworks({ ...stack, dbNetwork: true, composeNetworks: [{ network: "shared", service: "web", aliases: ["api"] }] }, true)).toEqual(["tugra-proxy", "tugra-net", "shared"]);
  });
});

describe("NetworkReachService", () => {
  const app = (id: string, projectId: string, over: Record<string, unknown> = {}) => ({
    id, name: `app-${id.slice(-1)}`, teamId: "t1", environmentId: `env-${projectId}`, source: "IMAGE", domain: null, dbNetwork: false, dockerOptions: null,
    networks: [], networkAliases: [], containerAlias: null, composeNetworks: null, composeFile: null, composeAdopt: null, gitUrl: null, composePath: null,
    envEnc: null, isPreview: false, parentAppId: null, environment: { projectId }, serviceDomains: [], databaseLinks: [], ...over,
  });
  const database = (id: string, projectId: string) => ({ id, name: `db-${id.slice(-1)}`, teamId: "t1", networkAliases: [], environment: { projectId } });
  function make(apps: unknown[], databases: unknown[] = [], shared: { key: string; valueEnc: string }[] = []) {
    const writes = jest.fn();
    const none = { findMany: jest.fn().mockResolvedValue([]) };
    const prisma = {
      server: { findUnique: jest.fn().mockImplementation(({ where }: { where: { id: string } }) => Promise.resolve(where.id === "s1" ? { id: "s1" } : null)) },
      application: { findMany: jest.fn().mockResolvedValue(apps), count: jest.fn().mockResolvedValue(1), update: writes, create: writes },
      database: { findMany: jest.fn().mockResolvedValue(databases) },
      sharedVariable: { findMany: jest.fn().mockResolvedValue(shared) },
      projectVariable: none,
      environmentVariable: none,
      hubNetwork: { create: writes, upsert: writes, createMany: writes },
    } as unknown as PrismaService;
    const crypto = {
      decrypt: (s: string) => {
        if (s === "broken") throw new Error("bad key");
        return s;
      },
    } as unknown as CryptoService;
    return { svc: new NetworkReachService(prisma, crypto), writes };
  }

  it("counts what an app of another project can be reached by, and names only what the settings point at", async () => {
    const { svc, writes } = make([
      app(APP1, "p1", { envEnc: JSON.stringify({ API: `http://tugra_${APP2}:3000`, SECRET: "s3cret-value" }) }),
      app(APP2, "p2"),
      app(APP3, "p1"),
    ]);
    const r = await svc.analyze("s1");
    const [a1, a2, a3] = r.apps;
    expect(a1).toMatchObject({ projectId: "p1", networks: ["tugra-apps"], others: { apps: 1, databases: 0 } });
    expect(a1.uses).toEqual([{ kind: "app", id: APP2, name: "app-2", vars: ["API"], linked: false, inCompose: false }]);
    expect(a2).toMatchObject({ others: { apps: 2, databases: 0 }, uses: [] });
    expect(a3.uses).toEqual([]);
    expect(r.summary).toEqual({ apps: 3, reachOthers: 3, useOthers: 1, swarmSkipped: 1 });
    expect(JSON.stringify(r)).not.toContain("s3cret-value");
    expect(writes).not.toHaveBeenCalled();
  });

  it("a linked database of another project, one named in an inherited variable, and the project's own are told apart", async () => {
    const { svc } = make(
      [app(APP1, "p1", { dbNetwork: true, databaseLinks: [{ databaseId: DB2 }] })],
      [database(DB1, "p1"), database(DB2, "p2")],
      [{ key: "DATABASE_URL", valueEnc: `postgres://u:p@tugra_db_${DB2}:5432/x` }],
    );
    const [a] = (await svc.analyze("s1")).apps;
    expect(a.others).toEqual({ apps: 0, databases: 1 });
    expect(a.uses).toEqual([{ kind: "database", id: DB2, name: "db-2", vars: ["DATABASE_URL"], linked: true, inCompose: false }]);
  });

  it("an alias counts where it is used as a host; an app on no common network is not reached", async () => {
    const { svc } = make([
      app(APP1, "p1", { source: "COMPOSE", dbNetwork: true, composeFile: "services:\n  web:\n    environment:\n      A: http://billing:80/x\n" }),
      app(APP2, "p2", { dbNetwork: true, containerAlias: "billing" }),
      app(APP3, "p3", { containerAlias: "billing" }),
    ]);
    const [a] = (await svc.analyze("s1")).apps;
    expect(a.others).toEqual({ apps: 1, databases: 0 });
    expect(a.uses).toEqual([{ kind: "app", id: APP2, name: "app-2", vars: [], linked: false, inCompose: true }]);
  });

  it("the app's own variable wins over an inherited one of the same name", async () => {
    const { svc } = make([app(APP1, "p1", { envEnc: JSON.stringify({ API: "http://localhost" }) }), app(APP2, "p2")], [], [{ key: "API", valueEnc: `http://tugra_${APP2}` }]);
    expect((await svc.analyze("s1")).apps[0].uses).toEqual([]);
  });

  it("says what it could not read, and refuses an unknown or missing server", async () => {
    const { svc } = make([
      app(APP1, "p1", { envEnc: "broken" }),
      app(APP2, "p2", { source: "COMPOSE", domain: "a.example.com", gitUrl: "https://example.com/x.git", composePath: "docker-compose.yml" }),
      app(APP3, "p3", { dockerOptions: "--network host" }),
    ]);
    const r = await svc.analyze("s1");
    expect(r.apps[0].notes).toEqual([]); // it shares no network with another project: its variables were not needed
    expect(r.apps[1].notes).toHaveLength(1);
    expect(r.apps[2]).toMatchObject({ networks: ["host"], others: { apps: 0, databases: 0 } });
    const two = make([app(APP1, "p1", { envEnc: "broken" }), app(APP2, "p2")]);
    expect((await two.svc.analyze("s1")).apps[0].notes).toHaveLength(1);
    await expect(svc.analyze("other")).rejects.toThrow(NotFoundException);
    await expect(svc.analyze(undefined as unknown as string)).rejects.toThrow(NotFoundException);
  });
});
