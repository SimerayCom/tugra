import { appNetworkNames, authorizeNetworks, NETWORK_NOT_AVAILABLE } from "./network-grants";
import type { PrismaService } from "../prisma/prisma.service";

const app = { id: "a1", serverId: "s1", teamId: "t1", environmentId: "env1" };
function db(over: { grant?: Record<string, unknown> | null; squatter?: boolean; project?: string | null } = {}) {
  const create = jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: "new", ...data }));
  const prisma = {
    hubNetwork: { findUnique: jest.fn().mockResolvedValue(over.grant ?? null), create },
    application: { findFirst: jest.fn().mockResolvedValue(over.squatter ? { id: "x" } : null) },
    environment: { findUnique: jest.fn().mockResolvedValue(over.project === null ? null : { id: "env1", name: "E", project: { id: over.project ?? "p1", name: "P" } }) },
  } as unknown as PrismaService;
  return { prisma, create };
}

describe("network grants: a network name on a server belongs to one team (and project)", () => {
  it("the first app to name a free network claims it for its team and project", async () => {
    const { prisma, create } = db();
    const r = await authorizeNetworks(prisma, app, ["svc-db"], { userId: "u1" });
    expect(create).toHaveBeenCalledWith({ data: { serverId: "s1", name: "svc-db", teamId: "t1", projectId: "p1", legacy: false, createdBy: "u1" } });
    expect(r["svc-db"]).toEqual({ id: "new", legacy: false });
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
    const { prisma, create } = db({ squatter: true });
    await expect(authorizeNetworks(prisma, app, ["svc-db"])).rejects.toThrow(NETWORK_NOT_AVAILABLE);
    expect(create).not.toHaveBeenCalled();
  });

  it("an app outside any project claims at team level", async () => {
    const { prisma, create } = db({ project: null });
    await authorizeNetworks(prisma, { ...app, environmentId: null }, ["svc-db"]);
    expect(create.mock.calls[0][0].data.projectId).toBeNull();
  });

  it("the hub's own networks are never grantable names", () => {
    expect(appNetworkNames({ networks: ["tugra-apps", "mine"], composeNetworks: [{ network: "tugra-net" }, { network: "svc-x" }] })).toEqual(["mine", "svc-x"]);
  });
});
