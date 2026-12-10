import { appNetworkNames, authorizeNetworks, NETWORK_NOT_AVAILABLE } from "./network-grants";
import type { PrismaService } from "../prisma/prisma.service";

const app = { id: "a1", serverId: "s1", teamId: "t1", environmentId: "env1" };
/** An in-memory HubNetwork table with real transaction semantics (a thrown callback rolls every write back). */
function db(over: { grant?: Record<string, unknown> | null; squatter?: boolean; project?: string | null; others?: Record<string, Record<string, unknown>>; sameTeamEnvs?: string[] } = {}) {
  let rows: Record<string, Record<string, unknown>> = { ...(over.others ?? {}) };
  let n = 0;
  const create = jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
    rows[String(data.name)] = { id: `new${++n}`, ...data };
    return Promise.resolve(rows[String(data.name)]);
  });
  const hubNetwork = {
    findUnique: jest.fn().mockImplementation(({ where }: { where: { serverId_name: { name: string } } }) => Promise.resolve(over.grant ?? rows[where.serverId_name.name] ?? null)),
    create,
    // a race-safe claim: a duplicate is skipped instead of failing (a failed INSERT would poison a Postgres transaction)
    createMany: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown>[] }) => {
      for (const d of data) if (!rows[String(d.name)]) rows[String(d.name)] = { id: `new${++n}`, ...d };
      return Promise.resolve({ count: data.length });
    }),
  };
  const prisma = {
    hubNetwork,
    application: {
      findFirst: jest.fn().mockResolvedValue(over.squatter ? { id: "x" } : null),
      // other apps of the SAME team that name the network: their environments ("envP2" is another project)
      findMany: jest.fn().mockResolvedValue((over.sameTeamEnvs ?? []).map((environmentId) => ({ environmentId }))),
    },
    environment: {
      findUnique: jest.fn().mockImplementation(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === "envP2" ? { id: "envP2", name: "E", project: { id: "p2", name: "P2" } } : over.project === null ? null : { id: "env1", name: "E", project: { id: over.project ?? "p1", name: "P" } }),
      ),
    },
    $transaction: jest.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      const snapshot = { ...rows };
      try {
        return await fn(prisma);
      } catch (e) {
        rows = snapshot;
        throw e;
      }
    }),
  } as unknown as PrismaService;
  return { prisma, create, claimed: () => Object.keys(rows).filter((k) => !(over.others ?? {})[k]), tx: (prisma as unknown as { $transaction: jest.Mock }).$transaction };
}

describe("network grants: a network name on a server belongs to one team (and project)", () => {
  it("the first app to name a free network claims it for its team and project", async () => {
    const { prisma, claimed } = db();
    const r = await authorizeNetworks(prisma, app, ["svc-db"], { userId: "u1" });
    expect(claimed()).toEqual(["svc-db"]);
    expect(prisma.hubNetwork.findUnique).toHaveBeenCalled();
    expect(r["svc-db"]).toEqual({ id: "new1", legacy: false });
  });

  it("another team, or another project of the same team, gets the same uniform refusal", async () => {
    for (const grant of [
      { id: "g", teamId: "t2", projectId: null, legacy: false },
      { id: "g", teamId: "t1", projectId: "p2", legacy: false },
    ]) {
      await expect(authorizeNetworks(db({ grant }).prisma, app, ["svc-db"])).rejects.toThrow(NETWORK_NOT_AVAILABLE);
    }
  });

  it("the same project (or a team-level grant) of the same team is authorized", async () => {
    for (const grant of [
      { id: "g1", teamId: "t1", projectId: "p1", legacy: false },
      { id: "g2", teamId: "t1", projectId: null, legacy: true },
    ]) {
      expect((await authorizeNetworks(db({ grant }).prisma, app, ["svc-db"]))["svc-db"]).toEqual({ id: grant.id, legacy: grant.legacy });
    }
  });

  it("a name another team's app already uses (it predates grants) is not claimable by this team", async () => {
    const { prisma, claimed } = db({ squatter: true });
    await expect(authorizeNetworks(prisma, app, ["svc-db"])).rejects.toThrow(NETWORK_NOT_AVAILABLE);
    expect(claimed()).toEqual([]);
  });

  it("a name another PROJECT of the same team also uses is not claimable first by either project (an empty pre-grant network stays nobody's)", async () => {
    const { prisma, claimed } = db({ sameTeamEnvs: ["envP2"] });
    await expect(authorizeNetworks(prisma, app, ["svc-db"], { userId: null, legacy: true })).rejects.toThrow(NETWORK_NOT_AVAILABLE);
    expect(claimed()).toEqual([]);
    // the same project's other app naming it does not stop the claim
    const same = db({ sameTeamEnvs: ["env1"] });
    expect((await authorizeNetworks(same.prisma, app, ["svc-db"], { userId: null, legacy: true }))["svc-db"]).toEqual({ id: "new1", legacy: true });
  });

  it("a LEGACY grant an earlier deploy claimed is not kept when another project of the team also uses the name; a grant made since grants exist is", async () => {
    const legacyGrant = { id: "gL", teamId: "t1", projectId: "p1", legacy: true };
    await expect(authorizeNetworks(db({ grant: legacyGrant, sameTeamEnvs: ["envP2"] }).prisma, app, ["svc-db"])).rejects.toThrow(NETWORK_NOT_AVAILABLE);
    expect((await authorizeNetworks(db({ grant: legacyGrant, sameTeamEnvs: ["env1"] }).prisma, app, ["svc-db"]))["svc-db"]).toEqual({ id: "gL", legacy: true });
    const labelledGrant = { id: "gN", teamId: "t1", projectId: "p1", legacy: false };
    expect((await authorizeNetworks(db({ grant: labelledGrant, sameTeamEnvs: ["envP2"] }).prisma, app, ["svc-db"]))["svc-db"]).toEqual({ id: "gN", legacy: false });
  });

  it("an app outside any project claims at team level", async () => {
    const { prisma } = db({ project: null });
    await authorizeNetworks(prisma, { ...app, environmentId: null }, ["svc-db"]);
    expect(((await prisma.hubNetwork.findUnique({ where: { serverId_name: { serverId: "s1", name: "svc-db" } } })) as { projectId: string | null }).projectId).toBeNull();
  });

  it("the hub's own networks are never grantable names", () => {
    expect(appNetworkNames({ networks: ["tugra-apps", "mine"], composeNetworks: [{ network: "tugra-net" }, { network: "svc-x" }] })).toEqual(["mine", "svc-x"]);
  });
});

describe("a multi-name request claims all names or none (a refused request reserves nothing)", () => {
  it("a free first name is NOT left claimed when a later name belongs to another team", async () => {
    const t = db({ others: { "svc-taken": { id: "g9", serverId: "s1", name: "svc-taken", teamId: "t2", projectId: null, legacy: false } } });
    await expect(authorizeNetworks(t.prisma, app, ["svc-free", "svc-taken"], { userId: "u1" })).rejects.toThrow(NETWORK_NOT_AVAILABLE);
    expect(t.claimed()).toEqual([]);
  });

  it("a request that succeeds claims every name", async () => {
    const t = db();
    await authorizeNetworks(t.prisma, app, ["a-net", "b-net"], { userId: "u1" });
    expect(t.claimed()).toEqual(["a-net", "b-net"]);
  });

  it("names are claimed in sorted, de-duplicated order whatever order they were asked in (two requests can never lock in opposite orders)", async () => {
    const t = db();
    await authorizeNetworks(t.prisma, app, ["svc-b", "svc-a", "svc-b", "svc-c"], { userId: "u1" });
    expect(t.claimed()).toEqual(["svc-a", "svc-b", "svc-c"]);
  });
});
