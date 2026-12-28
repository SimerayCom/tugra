import { BadRequestException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { PlatformFilePreviewViewSchema, PlatformFileResultSchema } from "./dto";
import { PlatformFileService } from "./platform-file.service";

const FILE = {
  name: "render.yaml",
  text: `
services:
  - type: web
    name: shop
    runtime: node
    startCommand: npm start
    healthCheckPath: /ok
    envVars:
      - { key: TOKEN, value: hunter2 }
      - { key: PEM, value: "a\\nb" }
      - { key: SHARED, generateValue: true }
      - { key: ASK, sync: false }
      - { key: DATABASE_URL, fromDatabase: { name: db, property: connectionString } }
  - type: worker
    name: jobs
    runtime: node
    envVars:
      - { key: SHARED, fromService: { type: web, name: shop, envVarKey: SHARED } }
databases:
  - { name: db, postgresMajorVersion: "16" }
`,
};
const target = { serverId: "s1", environmentId: "e1", files: [FILE] };

function make(o: { apps?: unknown[]; databases?: unknown[]; member?: unknown; projectTeam?: string } = {}) {
  let n = 0;
  const prisma = {
    server: { findUnique: jest.fn().mockResolvedValue({ teamId: "t1" }) },
    environment: { findUnique: jest.fn().mockResolvedValue({ project: { id: "p1", teamId: o.projectTeam ?? "t1" } }) },
    application: { findMany: jest.fn().mockResolvedValue(o.apps ?? []) },
    database: { findMany: jest.fn().mockResolvedValue(o.databases ?? []) },
  };
  const access = {
    membershipAccess: jest.fn().mockResolvedValue(o.member === undefined ? { role: "OWNER" } : o.member),
    requirePermission: jest.fn().mockResolvedValue(undefined),
    requireProjectAccess: jest.fn().mockResolvedValue(undefined),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const ok = () => jest.fn().mockResolvedValue(undefined);
  const apps = {
    create: jest.fn(async (_u: string, dto: { name: string }) => ({ id: `app${++n}`, name: dto.name })),
    setBuild: ok(), setContainerCommand: ok(), setDeployHooks: ok(), setHealthCheck: ok(), setLimits: ok(), setDeploySettings: ok(), setRestartPolicy: ok(), setVolumes: ok(), setWatchPaths: ok(), setAutoDeploy: ok(),
  };
  const databases = { create: jest.fn().mockResolvedValue({ id: "db1" }) };
  const links = { create: ok() };
  const tasks = { create: ok() };
  const svc = new PlatformFileService(prisma as never, access as never, audit as never, apps as never, databases as never, links as never, tasks as never);
  return { prisma, access, audit, apps, databases, links, tasks, svc };
}
const all = { ...target, repository: "https://github.com/acme/shop", apps: ["service:shop", "service:jobs"], databases: ["db:db"] };

describe("the preview", () => {
  it("names variables and holds no value of one; it writes nothing", async () => {
    const w = make({ apps: [{ id: "old", name: "jobs" }] });
    const p = PlatformFilePreviewViewSchema.parse(await w.svc.preview("u1", target));
    expect(p.apps[0]).toMatchObject({ name: "shop", needsRepository: true, exists: false, variables: ["TOKEN", "PEM", "PORT"], generated: ["SHARED"], missing: [{ key: "ASK", reason: "no_value" }], databases: [{ key: "DATABASE_URL", ref: "db:db" }] });
    expect(p.apps[1]).toMatchObject({ name: "jobs", exists: true });
    expect(JSON.stringify(p)).not.toContain("hunter2");
    expect(([w.apps.create, w.databases.create, w.audit.log] as jest.Mock[]).flatMap((f) => f.mock.calls)).toEqual([]);
  });

  it("a file that cannot be read is a 400 with a code and the line", async () => {
    const e = await make().svc.preview("u1", { ...target, files: [{ name: "fly.toml", text: "\napp = hunter2" }] }).catch((x: BadRequestException) => x);
    expect((e as BadRequestException).getResponse()).toMatchObject({ code: "file_broken", file: "fly.toml", line: 2 });
    expect(JSON.stringify((e as BadRequestException).getResponse())).not.toContain("hunter2");
  });
});

describe("who may import", () => {
  it("not a stranger, not without the permission, not into another team's environment or a project out of reach", async () => {
    await expect(make({ member: null }).svc.preview("u1", target)).rejects.toThrow(NotFoundException);
    const denied = make();
    denied.access.requirePermission.mockRejectedValue(new ForbiddenException());
    await expect(denied.svc.apply("u1", all)).rejects.toThrow(ForbiddenException);
    await expect(make({ projectTeam: "t2" }).svc.apply("u1", all)).rejects.toThrow(/environment not found/);
    const out = make();
    out.access.requireProjectAccess.mockRejectedValue(new ForbiddenException());
    await expect(out.svc.apply("u1", all)).rejects.toThrow(ForbiddenException);
    expect(out.apps.create).not.toHaveBeenCalled();
  });

  it("databases ask for their own permission before anything is made", async () => {
    const w = make();
    w.access.requirePermission.mockImplementation(async (_u: string, _t: string, p: string) => {
      if (p === "databases") throw new ForbiddenException();
    });
    await expect(w.svc.apply("u1", all)).rejects.toThrow(ForbiddenException);
    expect(w.apps.create).not.toHaveBeenCalled();
  });
});

describe("applying", () => {
  it("creates databases, then apps with their settings, links them, deploys nothing and writes it down", async () => {
    const w = make();
    const r = PlatformFileResultSchema.parse(await w.svc.apply("u1", all));
    expect(r.databases).toEqual([{ ref: "db:db", name: "db", status: "created", id: "db1" }]);
    expect(r.apps.map((a) => [a.name, a.status, a.missing, a.problems])).toEqual([["shop", "created", [{ key: "ASK", reason: "no_value" }], []], ["jobs", "created", [], []]]);
    const [shop, jobs] = w.apps.create.mock.calls.map((c) => c[1] as unknown as { env: Record<string, string>; envFlags?: object; deploy: boolean; gitUrl: string });
    expect(shop).toMatchObject({ serverId: "s1", environmentId: "e1", gitUrl: "https://github.com/acme/shop", deploy: false, env: { TOKEN: "hunter2", PEM: "a\nb" }, envFlags: { PEM: { multiline: true } } });
    expect(shop.env.SHARED).toMatch(/^[\w-]{43}$/);
    expect(jobs.env.SHARED).toBe(shop.env.SHARED);
    expect(w.links.create).toHaveBeenCalledWith("u1", "app1", { databaseId: "db1", envVar: "DATABASE_URL" });
    expect(w.apps.setHealthCheck).toHaveBeenCalledWith("u1", "app1", expect.objectContaining({ path: "/ok" }));
    expect(w.audit.log).toHaveBeenCalledWith({ actor: "u1", action: "import.platform_file", target: "t1", meta: { format: "render", apps: 2, databases: 1 } });
  });

  it("asks for the repository before the first app is made", async () => {
    const w = make();
    await expect(w.svc.apply("u1", { ...all, repository: undefined })).rejects.toMatchObject({ response: { code: "repository_needed" } });
    await expect(w.svc.apply("u1", { ...all, apps: [], databases: [] })).rejects.toMatchObject({ response: { code: "nothing_chosen" } });
    expect(w.databases.create).not.toHaveBeenCalled();
  });

  it("takes the repository of each app, and the common one for the rest", async () => {
    const w = make();
    const repositories = { "service:shop": { url: "https://user:hunter2@github.com/acme/web", branch: "live" } };
    const p = await w.svc.preview("u1", { ...target, repositories });
    expect(p.apps.map((a) => [a.repository, a.branch, a.needsRepository])).toEqual([["https://github.com/acme/web", "live", false], [null, null, true]]);
    expect(JSON.stringify(p)).not.toContain("hunter2");
    await expect(w.svc.apply("u1", { ...all, repository: undefined, repositories })).rejects.toMatchObject({ response: { code: "repository_needed" } });
    expect(w.databases.create).not.toHaveBeenCalled();
    await w.svc.apply("u1", { ...all, branch: "main", repositories });
    expect(w.apps.create.mock.calls.map((c) => c[1])).toEqual([
      expect.objectContaining({ gitUrl: repositories["service:shop"].url, gitBranch: "live" }),
      expect.objectContaining({ gitUrl: "https://github.com/acme/shop", gitBranch: "main" }),
    ]);
    const unnamed = await w.svc.preview("u1", { ...target, branch: "develop", repositories: { "service:shop": { url: "https://github.com/acme/web" } } });
    expect(unnamed.apps[0].branch).toBe("develop"); // a repository of its own without a branch: the common one still counts
  });

  it("a refused setting is reported and the others still go in; an unexpected error is not quoted", async () => {
    const w = make();
    w.apps.setBuild.mockRejectedValue(new BadRequestException("no such build"));
    w.links.create.mockRejectedValue(new Error("password=hunter2"));
    const r = await w.svc.apply("u1", all);
    expect(r.apps[0].problems).toEqual([{ field: "build", error: "no such build" }, { field: "DATABASE_URL", error: "internal error" }]);
    expect(w.apps.setHealthCheck).toHaveBeenCalled();
  });

  it("run again it goes on: what exists is left alone, and a value it shares is asked for instead of made anew", async () => {
    const w = make({ apps: [{ id: "old", name: "shop" }], databases: [{ id: "db0", name: "db", engine: "POSTGRES" }] });
    const r = await w.svc.apply("u1", all);
    expect(r.apps.map((a) => [a.status, a.id, a.missing])).toEqual([["exists", "old", []], ["created", "app1", [{ key: "SHARED", reason: "generated_elsewhere" }]]]);
    expect(r.databases[0]).toMatchObject({ status: "exists", id: "db0" });
    expect(w.apps.create).toHaveBeenCalledTimes(1);
    expect(w.databases.create).not.toHaveBeenCalled();
  });

  it("an app whose database was not chosen names the variable as missing; one that fails does not stop the rest", async () => {
    const w = make();
    w.apps.create.mockRejectedValueOnce(new BadRequestException("this name is taken"));
    const r = await w.svc.apply("u1", { ...all, databases: [] });
    expect(r.apps.map((a) => [a.status, a.error])).toEqual([["failed", "this name is taken"], ["created", undefined]]);
    const again = await make().svc.apply("u1", { ...all, databases: [] });
    expect(again.apps[0].missing).toContainEqual({ key: "DATABASE_URL", reason: "service_reference" });
  });
});
