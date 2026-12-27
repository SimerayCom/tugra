import type { PrismaService } from "../prisma/prisma.service";
import { ApplicationsService } from "./applications.service";
import { projectNetworkOf, projectNetworksOn } from "./project-network";

const app = { serverId: "s1", teamId: "t1", environmentId: "env1", source: "IMAGE", clusterId: null, dockerOptions: null };

function db(projectId: string | null = "p1") {
  const upsert = jest.fn().mockResolvedValue({ id: "g1" });
  const prisma = {
    hubNetwork: { upsert },
    environment: { findUnique: jest.fn().mockResolvedValue(projectId ? { name: "E", project: { id: projectId, name: "P" } } : null) },
  } as unknown as PrismaService;
  return { prisma, upsert };
}

describe("the network of a project", () => {
  const before = process.env.PROJECT_NETWORKS;
  beforeEach(() => {
    process.env.PROJECT_NETWORKS = "on";
  });
  afterAll(() => {
    if (before === undefined) delete process.env.PROJECT_NETWORKS;
    else process.env.PROJECT_NETWORKS = before;
  });

  it("is off by default: nothing is read or written", async () => {
    delete process.env.PROJECT_NETWORKS;
    const { prisma, upsert } = db();
    expect(projectNetworksOn({})).toBe(false);
    expect(projectNetworksOn({ PROJECT_NETWORKS: "off" })).toBe(false);
    expect(await projectNetworkOf(prisma, app)).toBeNull();
    expect(upsert).not.toHaveBeenCalled();
    expect(prisma.environment.findUnique).not.toHaveBeenCalled();
  });

  it("is one per project and server, and stays the project's when the project is now another team's", async () => {
    const { prisma, upsert } = db();
    expect(await projectNetworkOf(prisma, app)).toEqual({ name: "tugra-scope-p1", grant: { id: "g1", legacy: false } });
    await projectNetworkOf(prisma, { ...app, teamId: "t2" });
    expect(upsert).toHaveBeenLastCalledWith({
      where: { serverId_name: { serverId: "s1", name: "tugra-scope-p1" } },
      create: { serverId: "s1", name: "tugra-scope-p1", teamId: "t2", projectId: "p1", legacy: false },
      update: { teamId: "t2" },
    });
  });

  it("reaches the deploy next to the networks the app names itself", async () => {
    const { prisma } = db();
    const own = { id: "g2", teamId: "t1", projectId: "p1", legacy: false };
    Object.assign(prisma.hubNetwork, { findUnique: jest.fn().mockResolvedValue(own) });
    Object.assign(prisma, { $transaction: (fn: (tx: unknown) => unknown) => fn(prisma) });
    const attach = (row: object, spec: object) =>
      (ApplicationsService.prototype as unknown as { attachNetworkGrants(this: { prisma: PrismaService }, a: object, s: object): Promise<void> }).attachNetworkGrants.call({ prisma }, { ...app, ...row }, spec);
    const both: Record<string, unknown> = {};
    await attach({ id: "a1", networks: ["own"] }, both);
    expect(both).toEqual({ projectNetwork: "tugra-scope-p1", networkGrants: { "tugra-scope-p1": { id: "g1", legacy: false }, own: { id: "g2", legacy: false } } });
    const alone: Record<string, unknown> = {};
    await attach({ id: "a1", networks: [] }, alone);
    expect(alone).toEqual({ projectNetwork: "tugra-scope-p1", networkGrants: { "tugra-scope-p1": { id: "g1", legacy: false } } });
    delete process.env.PROJECT_NETWORKS;
    const off: Record<string, unknown> = {};
    await attach({ id: "a1", networks: [] }, off);
    expect(off).toEqual({});
  });

  it("a preview keeps to its own networks: no project network, and no record of one", async () => {
    const { prisma, upsert } = db();
    expect(await projectNetworkOf(prisma, { ...app, isPreview: true })).toBeNull();
    expect(upsert).not.toHaveBeenCalled();
    expect(await projectNetworkOf(prisma, { ...app, isPreview: false })).not.toBeNull();
  });

  it("does not cover compose, swarm or an app with its own --network", async () => {
    const { prisma, upsert } = db();
    for (const other of [{ source: "COMPOSE" }, { clusterId: "c1" }, { dockerOptions: "--network host" }]) {
      expect(await projectNetworkOf(prisma, { ...app, ...other })).toBeNull();
    }
    expect(await projectNetworkOf(db(null).prisma, app)).toBeNull();
    expect(upsert).not.toHaveBeenCalled();
  });
});
