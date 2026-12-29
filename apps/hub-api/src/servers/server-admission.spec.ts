import { ForbiddenException, Global, HttpException, Module } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { CryptoService } from "../crypto/crypto.service";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { SERVER_ADMISSION, type ServerAdmission } from "./server-admission";
import { ServerTeamTransferService } from "./server-team-transfer.service";
import { ServersService } from "./servers.service";

/** Whoever provides SERVER_ADMISSION is asked on every way a team can get a server; without one nothing changes. */
describe("asking before a server is added", () => {
  const create = jest.fn(({ data }: { data: object }) => Promise.resolve({ id: "s1", createdAt: new Date(), tags: [], ...data }));
  const requirePermission = jest.fn();
  const beforeAdd = jest.fn<Promise<void>, [Parameters<ServerAdmission["beforeAdd"]>[0]]>();
  const update = jest.fn().mockResolvedValue({ count: 1 });

  const none = { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), deleteMany: jest.fn().mockResolvedValue({ count: 0 }) };
  const db: Record<string, unknown> = {
    server: { create, updateMany: update, findUnique: jest.fn().mockResolvedValue({ id: "s1", name: "web", teamId: "teamA", clusterId: null }) },
    team: { findUnique: jest.fn(({ where }: { where: { id: string } }) => Promise.resolve({ id: where.id, name: where.id })) },
    user: { findUnique: jest.fn().mockResolvedValue({ isInstanceOwner: false }) },
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  const prisma = new Proxy(db, { get: (t, k) => (k in t ? t[k as string] : k === "then" ? undefined : none) });

  async function hub(admission?: ServerAdmission) {
    @Global()
    @Module({ providers: admission ? [{ provide: SERVER_ADMISSION, useValue: admission }] : [], exports: admission ? [SERVER_ADMISSION] : [] })
    class Extra {}
    const mod = await Test.createTestingModule({
      imports: [Extra],
      providers: [
        ServersService,
        ServerTeamTransferService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: { log: jest.fn().mockResolvedValue(undefined) } },
        { provide: NotificationsService, useValue: {} },
        { provide: CryptoService, useValue: {} },
        { provide: TeamAccessService, useValue: { requirePermission } },
      ],
    })
      .overrideProvider(ModuleRef)
      .useValue({ get: () => ({ createForServer: jest.fn().mockResolvedValue(undefined) }) })
      .compile();
    return { servers: mod.get(ServersService), transfers: mod.get(ServerTeamTransferService) };
  }
  const ways = (h: Awaited<ReturnType<typeof hub>>): [string, () => Promise<unknown>, object][] => [
    ["enroll", () => h.servers.createServer("u1", "web", "teamB"), { userId: "u1", teamId: "teamB", count: 1, source: "enroll" }],
    ["provider", () => h.servers.createServer("u1", "web", "teamB", undefined, { provider: "hetzner", cloudCredentialId: "c1" }), { userId: "u1", teamId: "teamB", count: 1, source: "provider" }],
    ["bulk", () => h.servers.createServersBulk("u1", ["a", " a ", "b", ""], "teamB"), { userId: "u1", teamId: "teamB", count: 2, source: "enroll" }],
    ["transfer", () => h.transfers.transfer("u1", "s1", "teamB"), { userId: "u1", teamId: "teamB", count: 1, source: "transfer" }],
  ];
  const written = () => create.mock.calls.length + update.mock.calls.length;

  beforeEach(() => {
    for (const f of [create, update]) f.mockClear();
    beforeAdd.mockReset().mockResolvedValue(undefined);
    requirePermission.mockReset().mockResolvedValue(undefined);
  });

  it("adds servers as before when nobody asks to be asked", async () => {
    for (const [way, run] of ways(await hub())) {
      const before = written();
      await run();
      expect([way, written() > before]).toEqual([way, true]);
    }
  });

  it("asks once per request, for the team that gets the servers, before anything is written", async () => {
    for (const [way, run, asked] of ways(await hub({ beforeAdd }))) {
      beforeAdd.mockReset().mockImplementation(async () => expect([way, written()]).toEqual([way, before]));
      const before = written();
      await run();
      expect([way, beforeAdd.mock.calls]).toEqual([way, [[asked]]]);
      expect([way, written() > before]).toEqual([way, true]);
    }
  });

  it("passes a refusal on unchanged and writes nothing", async () => {
    const refusal = new HttpException({ code: "insufficient_credit", message: "not enough credit" }, 402);
    beforeAdd.mockRejectedValue(refusal);
    for (const [, run] of ways(await hub({ beforeAdd }))) await expect(run()).rejects.toBe(refusal);
    expect(written()).toBe(0);
  });

  it("refuses with 503 when the answer could not be had, without its details", async () => {
    beforeAdd.mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.9:4100"));
    for (const [, run] of ways(await hub({ beforeAdd }))) {
      const e = await run().then(() => null, (x: HttpException) => x);
      expect(e?.getStatus()).toBe(503);
      expect(JSON.stringify(e?.getResponse())).not.toContain("10.0.0.9");
    }
    expect(written()).toBe(0);
  });

  it("does not ask for somebody who may not add servers there", async () => {
    requirePermission.mockRejectedValue(new ForbiddenException());
    for (const [, run] of ways(await hub({ beforeAdd }))) await expect(run()).rejects.toBeInstanceOf(ForbiddenException);
    expect(beforeAdd).not.toHaveBeenCalled();
  });
});
