import type { PrismaService } from "../prisma/prisma.service";
import { assertOwnNames, namesTakenOn, VOLUME_NOT_AVAILABLE } from "./foreign-names";
import { NETWORK_NOT_AVAILABLE } from "./network-grants";

const app = { serverId: "s1", teamId: "t1", environmentId: "e1", dockerOptions: null as string | null };
const none = { dockerOptions: null, networks: [], composeNetworks: null, composeKeptVolumes: [], composeAdopt: null, composeAdoptPrev: null };
const adopted = { services: [{ name: "db", image: "x", ports: [], volumes: [{ name: "shop_pg", target: "/d" }] }] };

function db(others: Record<string, unknown>[], grants: { name: string; teamId: string; projectId: string | null }[] = [], owner = false) {
  const findMany = jest.fn().mockResolvedValue(others.map((o) => ({ ...none, environment: { projectId: "p2" }, ...o })));
  const prisma = {
    user: { findUnique: jest.fn().mockResolvedValue({ isInstanceOwner: owner }) },
    application: { findMany },
    environment: { findUnique: jest.fn().mockResolvedValue({ id: "e1", name: "p", projectId: "p1", project: { id: "p1", name: "P" } }) },
    hubNetwork: { findMany: jest.fn(async (q: { where: { name: { in: string[] } } }) => grants.filter((g) => q.where.name.in.includes(g.name))) },
  } as unknown as PrismaService;
  return { prisma, findMany };
}
const save = (d: { prisma: PrismaService }, options: string, before: string | null = null) => assertOwnNames(d.prisma, "u1", { ...app, dockerOptions: before }, options);

describe("names of another project in Docker options", () => {
  it("a volume another project's app uses is refused however it is written", async () => {
    const d = db([{ dockerOptions: "-v shop_data:/data" }]);
    for (const o of ["-v shop_data:/x", "--volume=shop_data:/x:ro", "-vshop_data:/x", "--mount type=volume,src=shop_data,dst=/x", "--mount type=image,type=volume,src=shop_data,dst=/x"]) await expect(save(d, o)).rejects.toThrow(VOLUME_NOT_AVAILABLE);
    expect(d.findMany.mock.calls[0][0].where).toEqual({ serverId: "s1" });
    // a name the own project uses already is not new to it
    await expect(save(db([{ dockerOptions: "-v shop_data:/data" }, { dockerOptions: "-v shop_data:/d", environment: { projectId: "p1" } }]), "-v shop_data:/x")).resolves.toBeUndefined();
  });
  it("so is one a taken-over stack kept", async () => {
    for (const o of [{ composeKeptVolumes: ["shop_pg"] }, { composeAdopt: adopted }, { composeAdoptPrev: adopted }]) await expect(save(db([o]), "-v shop_pg:/x")).rejects.toThrow(VOLUME_NOT_AVAILABLE);
  });
  it("a network another project was granted, or uses, is refused; the own project's is not", async () => {
    const other = db([], [{ name: "svc-shop", teamId: "t1", projectId: "p2" }]);
    for (const o of ["--network svc-shop", "--net=svc-shop", "--network name=svc-shop,alias=web"]) await expect(save(other, o)).rejects.toThrow(NETWORK_NOT_AVAILABLE);
    await expect(save(db([], [{ name: "svc-shop", teamId: "t2", projectId: null }]), "--network svc-shop")).rejects.toThrow(NETWORK_NOT_AVAILABLE);
    await expect(save(db([{ networks: ["svc-shop"] }]), "--network svc-shop")).rejects.toThrow(NETWORK_NOT_AVAILABLE);
    await expect(save(db([{ dockerOptions: "--network shop" }]), "--network shop")).rejects.toThrow(NETWORK_NOT_AVAILABLE);
    // asking for the name in the network setting does not make it the own project's; an app of it that uses it in its options does
    const mine = { environment: { projectId: "p1" } };
    await expect(save(db([{ dockerOptions: "--network shop" }, { ...mine, networks: ["shop"] }], [{ name: "shop", teamId: "t1", projectId: "p1" }]), "--network shop")).rejects.toThrow(NETWORK_NOT_AVAILABLE);
    await expect(save(db([{ dockerOptions: "--network shop" }, { ...mine, dockerOptions: "--network shop" }]), "--network shop")).resolves.toBeUndefined();
    for (const n of ["bridge", "none"]) await expect(save(db([{ dockerOptions: `--network ${n}` }]), `--network ${n}`)).resolves.toBeUndefined();
    for (const projectId of ["p1", null]) await expect(save(db([], [{ name: "svc-shop", teamId: "t1", projectId }]), "--network svc-shop")).resolves.toBeUndefined();
  });
  it("what the app already names, names nobody uses, folders and other options are saved as before", async () => {
    const d = db([{ dockerOptions: "-v shop_data:/data --network shop", networks: ["shop"] }]);
    await expect(save(d, "-v shop_data:/x --network shop --memory 1g", "-v shop_data:/x --network shop")).resolves.toBeUndefined();
    expect(d.findMany).not.toHaveBeenCalled();
    for (const o of ["-v mine:/x", "-v /srv/shop_data:/x", "--network mine", "--dns 1.1.1.1"]) await expect(save(d, o)).resolves.toBeUndefined();
  });
  it("an app that comes to the server is asked for all its names", async () => {
    const d = db([{ dockerOptions: "-v shop_data:/data --network shop" }]);
    for (const o of ["-v shop_data:/x", "--network shop"]) expect([o, await namesTakenOn(d.prisma, app, o)]).toEqual([o, true]);
    for (const o of ["-v mine:/x --network mine", "--dns 1.1.1.1", null]) expect([o, await namesTakenOn(d.prisma, app, o)]).toEqual([o, false]);
  });
  it("the instance owner may name them", async () => {
    await expect(save(db([{ dockerOptions: "-v shop_data:/data" }], [], true), "-v shop_data:/x")).resolves.toBeUndefined();
  });
});
