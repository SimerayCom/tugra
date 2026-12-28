import { ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { ProjectExportService } from "./export.service";
import { app, database, environment, open, project, sealed } from "./testing/fixture";

function make(o: { found?: object | null; deny?: string; member?: boolean; reach?: boolean } = {}) {
  const found = o.found === undefined ? project({ environments: [environment({ applications: [app({ serverId: "s1", gitTokenEnc: sealed("tok-tok-tok") })], databases: [database({ serverId: "s1" })] })] }) : o.found;
  const list = (names: Record<string, string> = {}) => ({ findMany: jest.fn(async (q: { where: { id: { in: string[] } } }) => q.where.id.in.filter((id) => names[id]).map((id) => ({ id, name: names[id] }))) });
  const prisma = {
    project: { findUnique: jest.fn(async (q: { select?: object }) => (q.select ? found && { teamId: "t1" } : found)) },
    server: list({ s1: "fra-1" }),
    cluster: list(),
    gitSource: list(),
    registry: { findMany: jest.fn(async (q: { where: { id: { in: string[] } } }) => q.where.id.in.map((id) => ({ id, name: "ghcr", passwordEnc: sealed("registry-pass-9") }))) },
    backupDestination: list(),
    secretProvider: list(),
    testProfile: { ...list(), count: jest.fn(async () => 0) },
    sharedVariable: { findMany: jest.fn(async () => [{ key: "MAIL_PASSWORD", valueEnc: sealed("mail-pass-word"), writeOnly: false }]) },
  };
  const access = {
    teamRole: jest.fn(async () => (o.member === false ? null : "MEMBER")),
    requireProjectAccess: jest.fn(async () => {
      if (o.reach === false) throw new ForbiddenException();
    }),
    requirePermission: jest.fn(async (_u: string, _t: string, permission: string) => {
      if (permission === o.deny) throw new ForbiddenException();
    }),
  };
  const audit = { log: jest.fn(async (_entry: object) => undefined) };
  const crypto = { decrypt: jest.fn(open) };
  return { svc: new ProjectExportService(prisma as never, access as never, audit as never, crypto as never), prisma, access, audit };
}

describe("ProjectExportService", () => {
  it("answers with the file, names what the ids stand for, and records who took it", async () => {
    const w = make();
    const out = await w.svc.export("u1", "p1");
    expect(out.fileName).toBe("tugra.yaml");
    expect(out.yaml).toContain("server: fra-1");
    expect(out.yaml).not.toContain("tok-tok-tok");
    expect(w.audit.log).toHaveBeenCalledWith({ actor: "u1", action: "project.export", target: "p1" });
    expect(w.prisma.server.findMany.mock.calls[0]![0]).toEqual({ where: { id: { in: ["s1"] } }, select: { id: true, name: true } });
  });

  it("neither reads previews nor the databases of restore tests", async () => {
    const w = make();
    await w.svc.export("u1", "p1");
    const include = (w.prisma.project.findUnique.mock.calls[1]![0] as unknown as { include: { environments: { include: Record<string, { where: object }> } } }).include.environments.include;
    expect([include.applications!.where, include.databases!.where]).toEqual([{ isPreview: false }, { temporary: false }]);
  });

  it.each([
    ["another team", { member: false }],
    ["a project the member may not open", { reach: false }],
    ["no right to configure apps", { deny: "apps:config" }],
    ["no right on databases", { deny: "databases" }],
  ])("refuses, before it reads the project: %s", async (_name, o) => {
    const w = make(o);
    await expect(w.svc.export("u1", "p1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.prisma.project.findUnique).toHaveBeenCalledTimes(1);
    expect(w.audit.log).not.toHaveBeenCalled();
  });

  it("hides the values of the team's variables in the texts of the project", async () => {
    const w = make({ found: project({ environments: [environment({ applications: [app({ containerCommand: "send --with mail-pass-word" })] })] }) });
    expect((await w.svc.export("u1", "p1")).yaml).toContain("send --with <hidden>");
    expect(w.prisma.sharedVariable.findMany).toHaveBeenCalledWith({ where: { teamId: "t1" }, select: { key: true, valueEnc: true, writeOnly: true } });
  });

  it("hides the credentials of what the apps use", async () => {
    const w = make({ found: project({ environments: [environment({ applications: [app({ registryId: "r1", preDeployCommand: "docker login -u bot -p registry-pass-9" })] })] }) });
    expect((await w.svc.export("u1", "p1")).yaml).toContain("docker login -u bot -p <hidden>");
  });

  it("an unknown project is a 404", async () => {
    await expect(make({ found: null }).svc.export("u1", "nope")).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each([
    ["cannot be opened", { gitTokenEnc: "garbage" }],
    ["is no JSON", { envEnc: sealed("not json") }],
    ["holds broken flags", { env: { K: "v" }, envMetaEnc: sealed({ v: 99 }) }],
  ])("exports nothing when a stored secret %s, and does not say which value it was", async (_name, over) => {
    const w = make({ found: project({ environments: [environment({ applications: [app(over)] })] }) });
    const e = await w.svc.export("u1", "p1").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect((e as Error).message).not.toMatch(/garbage|not json/);
    expect(w.audit.log).not.toHaveBeenCalled();
  });
});
