import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { gzipSync } from "node:zlib";
import type { PrismaService } from "../prisma/prisma.service";
import type { AuditService } from "../audit/audit.service";
import type { TeamAccessService } from "../common/team-access.service";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { VolumeOpsService } from "./volume-ops.service";

const APP = "capp0000000000000000000a";
const DB = "cdb00000000000000000000b";
const GONE = "cgone000000000000000000c";
const FOREIGN = "cforeign0000000000000000d";
const root = (v: string) => `/var/lib/docker/volumes/${v}/_data`;
const vol = (n: string, over: Record<string, string> = {}) => ({ n, d: "local", c: "2026-12-01T00:00:00Z", m: root(n), o: "", p: "", s: "", ...over });
const ctr = (u: string, r: boolean, v: string[], b: string[] = v.map(root), p = "") => ({ u: `/${u}`, r, p, v, b });
const listing = (rows: object[]) => `TUGRA_VOLS\n${gzipSync([...rows.map((r) => JSON.stringify(r)), "TUGRA_VOLS_END", ""].join("\n")).toString("base64")}\n`;

const ROWS = [
  vol(`tugra_appv_${APP}_data`),
  vol(`tugra_dbv_${DB}`, { o: root("pgdata-coolify") }),
  vol(`tugra_dbv_${GONE}`),
  vol(`tugra_appv_${FOREIGN}_data`),
  vol("pgdata-coolify"),
  vol("tugra_hub_pg", { p: "tugra" }),
  vol("tugra_restore_rb_r1"),
  vol("blog_media", { p: "blog" }),
  vol("stack_data", { s: "shop" }),
  vol("bound"),
  vol("free"),
  vol("stopped"),
];

function make(over: { role?: string; online?: boolean; output?: string; rmOutput?: string; rmExit?: number; stacks?: object[]; dbs?: object[]; server?: object | null } = {}) {
  const audit = { log: jest.fn() };
  const sendCommand = jest.fn((_s: string, cmd: string) =>
    Promise.resolve(cmd.includes("docker volume rm") ? { exitCode: over.rmExit ?? 0, output: over.rmOutput ?? "TUGRA_VOL_RM removed\n" } : { exitCode: 0, output: over.output ?? listing([...ROWS, ctr("nginx", true, [], ["/srv", `${root("bound")}/x`]), ctr("old", false, ["stopped"])]) }),
  );
  const prisma = {
    server: { findUnique: jest.fn().mockResolvedValue(over.server === undefined ? { id: "s1", teamId: "t1" } : over.server) },
    application: {
      findMany: jest.fn(({ where }: { where: { OR?: unknown } }) =>
        Promise.resolve(where.OR ? (over.stacks ?? []) : [{ id: APP, name: "Shop", teamId: "t1" }, { id: FOREIGN, name: "Secret name", teamId: "t2" }]),
      ),
    },
    database: { findMany: jest.fn().mockResolvedValue(over.dbs ?? [{ id: DB, name: "orders", teamId: "t1" }]) },
    appMove: { findMany: jest.fn().mockResolvedValue([{ appId: "moved" }]) },
  };
  const access = {
    requirePermission: jest.fn().mockResolvedValue(undefined),
    teamRole: jest.fn().mockResolvedValue(over.role ?? "ADMIN"),
    requireRole: jest.fn((_u: string, _t: string, roles: string[]) => (roles.includes(over.role ?? "ADMIN") ? Promise.resolve() : Promise.reject(new ForbiddenException()))),
  };
  const svc = new VolumeOpsService(prisma as unknown as PrismaService, access as unknown as TeamAccessService, audit as unknown as AuditService, { isOnline: () => over.online ?? true, sendCommand, supportsOp: () => false, agentSupports: () => false } as unknown as AgentWsServer);
  const removals = () => sendCommand.mock.calls.filter(([, c]) => c.includes("docker volume rm"));
  return { svc, prisma, access, audit, sendCommand, removals };
}

const adopt = (project: string, volumes: string[] = []) => ({
  v: 1,
  project,
  workingDir: "/srv/stack",
  files: [{ path: "/srv/stack/compose.yml", sha256: "0".repeat(64), bytes: 10 }],
  services: [{ name: "web", image: "nginx", ports: [], volumes: volumes.map((name) => ({ name, target: "/data" })) }],
  adoptedAt: "2026-12-01T00:00:00Z",
});

describe("VolumeOpsService", () => {
  it("says what each volume is, what uses it and why it is kept", async () => {
    const { svc } = make();
    const { canRemove, volumes } = await svc.list("u1", "s1");
    const by = Object.fromEntries(volumes.map((v) => [v.name, v]));
    expect(canRemove).toBe(true);
    expect(volumes.map((v) => v.name)).toEqual([...volumes.map((v) => v.name)].sort((a, b) => a.localeCompare(b)));
    expect(by[`tugra_appv_${APP}_data`]).toMatchObject({ kind: "app", label: "Shop", resourceId: APP, keep: "app" }); // no container: still the app's
    expect(by[`tugra_dbv_${DB}`]).toMatchObject({ kind: "db", label: "orders", resourceId: DB, keep: "db", device: root("pgdata-coolify") });
    expect(by["pgdata-coolify"]).toMatchObject({ kind: "other", keep: "alias", usedBy: [] }); // the database reads its files through the link
    expect(by[`tugra_dbv_${GONE}`]).toMatchObject({ kind: "leftover", keep: null });
    expect(by["tugra_hub_pg"]).toMatchObject({ kind: "system", keep: "system" });
    expect(by["tugra_restore_rb_r1"]).toMatchObject({ kind: "system", keep: "system" });
    expect(by["stack_data"].keep).toBe("stack");
    expect(by["bound"]).toMatchObject({ keep: "used", usedBy: [{ name: "nginx", running: true }] });
    expect(by["stopped"]).toMatchObject({ keep: "used", usedBy: [{ name: "old", running: false }] });
    expect(by["free"]).toMatchObject({ kind: "other", keep: null });
    expect(by["blog_media"]).toMatchObject({ kind: "other", project: "blog", keep: null });
  });

  it("another team's app is recognised but never named", async () => {
    const v = (await make().svc.list("u1", "s1")).volumes.find((x) => x.name.includes(FOREIGN))!;
    expect(v).toMatchObject({ kind: "app", keep: "app" });
    expect(JSON.stringify(v)).not.toContain("Secret name");
    expect(v.resourceId).toBeUndefined();
  });

  it("a stack adopted in place keeps its volumes, under its project, its project before a conversion and its kept names", async () => {
    const base = { id: "capp1111111111111111111a", name: "Blog", teamId: "t1", serverId: "s2", source: "COMPOSE", composeAdopt: null, composeAdoptPrev: null, composeKeptVolumes: [] as string[] };
    for (const s of [{ composeAdopt: adopt("blog") }, { composeAdoptPrev: adopt("blog") }, { composeKeptVolumes: ["blog_media"] }]) {
      const v = (await make({ stacks: [{ ...base, ...s }] }).svc.list("u1", "s1")).volumes.find((x) => x.name === "blog_media")!;
      expect(v).toMatchObject({ kind: "app", label: "Blog", keep: "app" });
    }
    const { svc, prisma } = make();
    await svc.list("u1", "s1");
    expect(JSON.stringify(prisma.application.findMany.mock.calls)).toContain('"moved"'); // also the stacks a move took away from here
  });

  it("a volume named only in an app's Docker options or compose file is that app's, with no container left (adopted, moved away, failed redeploy)", async () => {
    const base = { id: "capp1111111111111111111a", name: "Blog", teamId: "t1", serverId: "s1", source: "IMAGE", composeAdopt: null, composeAdoptPrev: null, composeKeptVolumes: [] };
    for (const s of [{ dockerOptions: "-v free:/data" }, { dockerOptions: "-vfree:/data" }, { dockerOptions: "--mount type=volume,source=free,target=/data" }, { dockerOptions: '--volume="free:/data:ro"' }, { source: "COMPOSE", composeAdopt: adopt("other", ["free"]) }, { source: "COMPOSE", composeFile: "volumes:\n  d:\n    external: true\n    name: free\n" }]) {
      const { svc, removals } = make({ stacks: [{ ...base, ...s }] });
      expect((await svc.list("u1", "s1")).volumes.find((x) => x.name === "free")).toMatchObject({ kind: "app", label: "Blog", keep: "app" });
      await expect(svc.remove("u1", "s1", "free", "free")).rejects.toBeInstanceOf(ConflictException);
      expect(removals()).toHaveLength(0);
    }
    const free = (await make({ stacks: [{ ...base, dockerOptions: "-v free2:/data" }] }).svc.list("u1", "s1")).volumes.find((x) => x.name === "free")!;
    expect(free.keep).toBeNull();
  });

  it("keeps what could be the data of an app or database whose container is away", async () => {
    const adopted = { id: "capp1111111111111111111a", name: "Blog", teamId: "t1", serverId: "s1", source: "COMPOSE", composeAdopt: adopt("shop"), composeAdoptPrev: null, composeKeptVolumes: [] };
    const anon = "a".repeat(64);
    const keeps = async (rows: object[], over: Parameters<typeof make>[0]) => Object.fromEntries((await make({ output: listing([vol("ext"), vol("other_x", { p: "other" }), vol(anon), ...rows]), dbs: [], ...over }).svc.list("u1", "s1")).volumes.map((v) => [v.name, v.keep]));
    expect(await keeps([], { stacks: [adopted] })).toEqual({ ext: "unsure", other_x: null, [anon]: "unsure" }); // the stack's files may name it
    expect(await keeps([ctr("shop-web-1", false, [], [], "shop")], { stacks: [adopted] })).toEqual({ ext: null, other_x: null, [anon]: null });
    expect(await keeps([], { dbs: [{ id: DB }] })).toEqual({ ext: null, other_x: null, [anon]: "unsure" });
    expect(await keeps([ctr(`tugra_db_${DB}`, true, [])], { dbs: [{ id: DB }] })).toEqual({ ext: null, other_x: null, [anon]: null });
  });

  it("keeps a volume a Swarm service mounts, and every one nobody is known for where the server cannot say", async () => {
    const keep = async (rows: object[]) => (await make({ output: listing([vol("a"), vol("b"), ...rows]) }).svc.list("u1", "s1")).volumes.map((v) => v.keep);
    expect(await keep([{ sv: "a" }])).toEqual(["swarm", null]);
    expect(await keep([{ w: 1 }])).toEqual(["swarm", "swarm"]);
  });

  it("removes an unused volume and records it", async () => {
    const { svc, removals, audit } = make();
    await svc.remove("u1", "s1", "free", "free");
    expect(removals()).toHaveLength(1);
    expect(removals()[0][1]).toContain("V='free'");
    expect(audit.log).toHaveBeenCalledWith({ actor: "u1", action: "server.volume.remove", target: "s1", meta: { volume: "free" } });
  });

  it.each([`tugra_appv_${APP}_data`, `tugra_dbv_${DB}`, "pgdata-coolify", "tugra_hub_pg", "tugra_restore_rb_r1", "stack_data", "bound", "stopped"])("never sends a removal for %s", async (name) => {
    const { svc, removals, audit } = make();
    await expect(svc.remove("u1", "s1", name, name)).rejects.toBeInstanceOf(ConflictException);
    expect(removals()).toHaveLength(0);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("wants the team's owner or admin, the name typed, and a volume that is there", async () => {
    const dev = make({ role: "DEVELOPER" });
    expect((await dev.svc.list("u1", "s1")).canRemove).toBe(false);
    await expect(dev.svc.remove("u1", "s1", "free", "free")).rejects.toBeInstanceOf(ForbiddenException);
    const { svc, removals } = make();
    await expect(svc.remove("u1", "s1", "free", "Free")).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.remove("u1", "s1", "nope", "nope")).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.remove("u1", "s1", "a;id", "a;id")).rejects.toBeInstanceOf(BadRequestException);
    expect([...dev.removals(), ...removals()]).toHaveLength(0);
  });

  it.each([
    ["TUGRA_VOL_RM used\n", 0, ConflictException],
    ["TUGRA_VOL_RM unsure\n", 0, ServiceUnavailableException],
    ["TUGRA_VOL_RM failed\n", 0, ServiceUnavailableException],
    ["", 0, ServiceUnavailableException],
    ["TUGRA_VOL_RM removed\n", 1, ServiceUnavailableException],
  ])("does not claim success when the server says %j (exit %d)", async (rmOutput, rmExit, err) => {
    const { svc, audit } = make({ rmOutput, rmExit });
    await expect(svc.remove("u1", "s1", "free", "free")).rejects.toBeInstanceOf(err);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("a list that was cut is an error, not a list with volumes missing", async () => {
    const full = listing(ROWS);
    for (const output of [full.slice(0, 120), "", "TUGRA_VOLS\n", `${full.slice(0, 200)}…(truncated)`]) await expect(make({ output }).svc.list("u1", "s1")).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("answers 404 for an unknown server and 503 with the agent offline, before anything is sent", async () => {
    await expect(make({ server: null }).svc.list("u1", "s1")).rejects.toBeInstanceOf(NotFoundException);
    const off = make({ online: false });
    await expect(off.svc.list("u1", "s1")).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(off.sendCommand).not.toHaveBeenCalled();
  });

  it("measures the volumes once for everyone who asks at about the same time, and asks each for their own access", async () => {
    const { svc, access, sendCommand } = make({ output: "data\t1.5GB\n" });
    const all = await Promise.all([svc.sizes("u1", "s1"), svc.sizes("u2", "s1"), svc.sizes("u1", "s1")]);
    expect(all.map((a) => Object.keys(a.sizes))).toEqual([["data"], ["data"], ["data"]]);
    expect(sendCommand).toHaveBeenCalledTimes(1);
    access.requirePermission.mockRejectedValueOnce(new ForbiddenException());
    await expect(svc.sizes("u3", "s1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });
});
