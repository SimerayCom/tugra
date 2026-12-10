import { adoptedNetworkProof } from "./adopted-networks";
import type { PrismaService } from "../prisma/prisma.service";

// The hub half of the adopted-network rule: a network Coolify made is tied to an app ONLY by Tugra's own takeover/import record of a
// resource of the SAME team and project, and the allowed members are only that project's apps and databases on that server.
const NET = "t4kkwgcwwc840g0ocskgo00c";
const S = "srv1";
const T = "team1";
const ids = {
  api: "cmx5w3h5m2x4iry0122pbzhrs",
  gotenberg: "cmx5w3hso2x7jry01y1lfucs8",
  otherProjectApp: "cmx7y3bjs2lfiv801sstwsuc4",
  otherTeamApp: "cmx0gu5w10qopf017m6qx5i5x",
  db: "cmx5w045v2tftry01inn45iz0",
  otherDb: "cmx5w045n2tfrry01skjbu3t3",
};
interface World {
  takeovers: Array<{ id: string; serverId: string; items: unknown }>;
  tasks: Array<{ opId: string; serverId: string; itemRef: string | null; resourceType: string | null; resourceId: string | null }>;
  apps: Array<{ id: string; serverId: string; teamId: string; environmentId: string }>;
  dbs: Array<{ id: string; serverId: string; teamId: string; environmentId: string | null }>;
}
const envs: Record<string, string> = { envA: "projA", envB: "projB" };
function prisma(w: World): PrismaService {
  return {
    environment: { findUnique: async ({ where }: { where: { id: string } }) => (envs[where.id] ? { name: "production", project: { id: envs[where.id], name: envs[where.id] } } : null) },
    application: {
      findUnique: async ({ where }: { where: { id: string } }) => w.apps.find((a) => a.id === where.id) ?? null,
      findMany: async ({ where }: { where: { serverId: string; teamId: string } }) => w.apps.filter((a) => a.serverId === where.serverId && a.teamId === where.teamId),
    },
    database: { findMany: async ({ where }: { where: { serverId: string; teamId: string } }) => w.dbs.filter((d) => d.serverId === where.serverId && d.teamId === where.teamId) },
    coolifyTakeover: { findMany: async ({ where }: { where: { serverId: string } }) => w.takeovers.filter((t) => t.serverId === where.serverId) },
    bulkTask: {
      findMany: async ({ where }: { where: { serverId: string; itemRef: { contains: string }; resourceType: string } }) =>
        w.tasks.filter((t) => t.serverId === where.serverId && (t.itemRef ?? "").includes(where.itemRef.contains) && t.resourceType === where.resourceType),
    },
  } as unknown as PrismaService;
}
const api = { id: ids.api, serverId: S, teamId: T, environmentId: "envA" };
const base = (): World => ({
  takeovers: [{ id: "tk1", serverId: S, items: [{ itemRef: `service:x:${NET}`, appId: ids.gotenberg }, { itemRef: "app:x:qocw4k8gko0k8g04kc8048ok", appId: ids.api }] }],
  tasks: [],
  apps: [
    { id: ids.api, serverId: S, teamId: T, environmentId: "envA" },
    { id: ids.gotenberg, serverId: S, teamId: T, environmentId: "envA" },
    { id: ids.otherProjectApp, serverId: S, teamId: T, environmentId: "envB" },
    { id: ids.otherTeamApp, serverId: S, teamId: "team2", environmentId: "envA" },
  ],
  dbs: [
    { id: ids.db, serverId: S, teamId: T, environmentId: "envA" },
    { id: ids.otherDb, serverId: S, teamId: T, environmentId: "envB" },
  ],
});

describe("adoptedNetworkProof: Tugra's own record ties a Coolify network to a project", () => {
  it("a takeover item of THIS project that is that Coolify resource: proof, members only this project's apps and databases", async () => {
    const p = await adoptedNetworkProof(prisma(base()), api, NET);
    expect(p?.record).toBe(`takeover tk1 item service:x:${NET}`);
    expect(p?.members).toEqual(
      expect.arrayContaining([`tugra_${ids.api}`, `tugra_${ids.gotenberg}`, `tugra_${ids.gotenberg}-*`, `tugra_${ids.gotenberg}__*`, `tugra_db_${ids.db}`]),
    );
    expect(p?.members.join(" ")).not.toContain(ids.otherProjectApp);
    expect(p?.members.join(" ")).not.toContain(ids.otherTeamApp);
    expect(p?.members.join(" ")).not.toContain(ids.otherDb);
  });

  it("the resource became an app of ANOTHER project, or of another team, or lives on another server: no proof", async () => {
    for (const appId of [ids.otherProjectApp, ids.otherTeamApp]) {
      const w = base();
      w.takeovers[0].items = [{ itemRef: `service:x:${NET}`, appId }];
      expect(await adoptedNetworkProof(prisma(w), api, NET)).toBeNull();
    }
    const elsewhere = base();
    elsewhere.takeovers[0].serverId = "srv2";
    expect(await adoptedNetworkProof(prisma(elsewhere), api, NET)).toBeNull();
  });

  it("nothing in Tugra recorded that Coolify resource: no proof (a container being on the network is never enough)", async () => {
    const w = base();
    w.takeovers = [];
    expect(await adoptedNetworkProof(prisma(w), api, NET)).toBeNull();
    // a record whose id only CONTAINS the name (not the Coolify id segment) does not count
    w.takeovers = [{ id: "tk2", serverId: S, items: [{ itemRef: `service:x:${NET}extra`, appId: ids.gotenberg }] }];
    expect(await adoptedNetworkProof(prisma(w), api, NET)).toBeNull();
  });

  it("an import task that created an app of this project from that Coolify resource is a record too", async () => {
    const w = base();
    w.takeovers = [];
    w.tasks = [{ opId: "op1", serverId: S, itemRef: `service:x:${NET}`, resourceType: "application", resourceId: ids.gotenberg }];
    expect((await adoptedNetworkProof(prisma(w), api, NET))?.record).toBe(`import op1 item service:x:${NET}`);
    w.tasks[0].resourceId = ids.otherProjectApp;
    expect(await adoptedNetworkProof(prisma(w), api, NET)).toBeNull();
  });

  it("a name that is not a Coolify id (a Tugra or hand-made network) never gets a proof", async () => {
    for (const n of ["svc-declareall-gotenberg", "my-net", "tugra-net", `${NET}-x`]) expect(await adoptedNetworkProof(prisma(base()), api, n)).toBeNull();
  });
});
