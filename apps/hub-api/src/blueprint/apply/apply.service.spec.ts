import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { stringify } from "yaml";
import { blueprintOf, type ExportInput } from "../export/blueprint";
import { app, database, environment, input, NAMES, project, type Row } from "../export/testing/fixture";
import { ProjectFileService } from "./apply.service";

const ALL = { userId: "u1", scopes: ["*"] };
const plain = (over: Row = {}): Row => ({ source: "IMAGE", image: "nginx:1", serverId: "s1", exposeMode: "none", domainKind: "none", ...over });
const state = (apps: Row[] = [plain()], databases: Row[] = [], more: Row[] = []): ExportInput =>
  input(project({ teamId: "t1", environments: [environment({ applications: apps.map((a, i) => app({ id: `a${i + 1}`, ...a })), databases: databases.map((d, i) => database({ id: `d${i + 1}`, engine: "POSTGRES", version: "16", image: "postgres:16", serverId: "s1", ...d })) }), ...more.map((e) => environment(e))] }), NAMES);

function make(first: ExportInput = state(), runs?: object) {
  let now = first;
  const list = (rows: object[] = []) => ({ findMany: jest.fn(async () => rows) });
  const prisma = { server: list([{ id: "s1", name: "fra-1" }]), cluster: list(), gitSource: list(), registry: list(), backupDestination: list(), secretProvider: list(), testProfile: list() };
  const audit = { log: jest.fn(async (_entry: object) => undefined) };
  const crypto = { hmac: (v: string) => `hmac-of-${v.length}-${[...v].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7)}` };
  const exports = { read: jest.fn(async () => now), readable: <T>(f: () => T) => f() };
  const ok = () => jest.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
  const projects = { addEnvironment: jest.fn(async (_u: string, _p: string, name: string) => ({ environments: [{ id: "e9", name }] })) };
  const apps = { create: jest.fn(async (..._args: unknown[]) => ({ id: "a9" })), remove: ok(), setLimits: ok(), setDescription: ok(), setSource: ok() };
  const databases = { createPinned: jest.fn(async (..._args: unknown[]) => ({ id: "d9" })), remove: ok(), setPort: ok(), setTags: ok() };
  const tasks = { create: ok(), update: ok(), remove: ok() };
  const gates = { imageScanOn: jest.fn(async () => true), set: ok() };
  const links = { create: jest.fn(async (_u: string, _a: string, i: { envVar: string }) => ({ envVar: i.envVar })) };
  const svc = new ProjectFileService(prisma as never, audit as never, crypto as never, exports as never, projects as never, apps as never, databases as never, {} as never, {} as never, gates as never, {} as never, {} as never, tasks as never, links as never, runs as never);
  return { svc, prisma, audit, exports, projects, apps, databases, gates, tasks, links, change: (next: ExportInput) => (now = next) };
}

const fileOf = (from: ExportInput, edit: (f: any) => void = () => undefined): string => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const file = structuredClone(blueprintOf(from));
  edit(file);
  return stringify(file);
};
const webOf = (f: any) => f.environments[0].apps[0]; // eslint-disable-line @typescript-eslint/no-explicit-any
const limits = (f: any) => (webOf(f).limits = { memoryMb: 512 }); // eslint-disable-line @typescript-eslint/no-explicit-any

/** Compares and applies, as the page does. */
async function run(w: ReturnType<typeof make>, file: string, o: { delete?: string[]; user?: typeof ALL } = {}) {
  const { fingerprint } = await w.svc.plan("u1", { projectId: "p1", file });
  return w.svc.apply(o.user ?? ALL, { projectId: "p1", file, fingerprint, delete: o.delete ?? [] });
}

describe("ProjectFileService", () => {
  it("comparing writes nothing", async () => {
    const w = make();
    const plan = await w.svc.plan("u1", { projectId: "p1", file: fileOf(state(), limits) });
    expect(plan).toMatchObject({ changes: true, fileProject: "shop" });
    expect(plan.items.find((i) => i.kind === "app")).not.toHaveProperty("work");
    expect([w.apps.setLimits.mock.calls, w.audit.log.mock.calls]).toEqual([[], []]);
  });

  it("writes what the comparison listed and records how much, not what", async () => {
    const w = make();
    const out = await run(w, fileOf(state(), limits));
    expect(out.items.find((i) => i.kind === "app")).toMatchObject({ status: "changed", id: "a1", written: ["limits.memoryMb"], problems: [] });
    expect([out.complete, out.deleted]).toEqual([true, []]);
    expect(w.apps.setLimits).toHaveBeenCalledWith("u1", "a1", { memoryMb: 512 });
    expect(w.audit.log).toHaveBeenCalledWith({ actor: "u1", action: "project.file.apply", target: "p1", meta: { created: 0, changed: 1, failed: 0, deleted: 0, complete: true } });
  });

  it("scanning is off: the comparison says so, and the approval beside the rule is written", async () => {
    const w = make();
    const file = fileOf(state(), (f) => (webOf(f).deploy = { ...webOf(f).deploy, gate: { approval: true, scan: { from: "high" } } }));
    const on = await w.svc.plan("u1", { projectId: "p1", file });
    expect(on.items.find((i) => i.kind === "app")!.notes).toEqual([]);
    w.gates.imageScanOn.mockResolvedValue(false);
    // turned off after the comparison: what was confirmed is not what would be written
    await expect(w.svc.apply(ALL, { projectId: "p1", file, fingerprint: on.fingerprint, delete: [] })).rejects.toBeInstanceOf(ConflictException);
    expect((await w.svc.plan("u1", { projectId: "p1", file })).items.find((i) => i.kind === "app")).toMatchObject({ action: "change", notes: [{ code: "scan_off", path: "deploy.gate.scan" }] });
    const out = await run(w, file);
    expect(out.items.find((i) => i.kind === "app")).toMatchObject({ status: "changed", written: ["deploy.gate"], problems: [] });
    expect(w.gates.set).toHaveBeenCalledWith("u1", "a1", expect.objectContaining({ approval: true, scan: null }));
  });

  it("the second time there is nothing left to do", async () => {
    const w = make();
    const file = fileOf(state(), limits);
    await run(w, file);
    w.change(state([plain({ memoryMb: 512 })]));
    expect((await w.svc.plan("u1", { projectId: "p1", file })).changes).toBe(false);
    await run(w, file);
    expect(w.apps.setLimits).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when the project changed since the comparison", async () => {
    const w = make();
    const file = fileOf(state(), limits);
    const { fingerprint } = await w.svc.plan("u1", { projectId: "p1", file });
    w.change(state([plain({ cpus: 2 })]));
    await expect(w.svc.apply(ALL, { projectId: "p1", file, fingerprint, delete: [] })).rejects.toMatchObject({ response: { code: "changed_since_plan" } });
    expect(w.apps.setLimits).not.toHaveBeenCalled();
  });

  it("the confirmation is for one file and one server", async () => {
    const w = make();
    const file = fileOf(state(), limits);
    const { fingerprint } = await w.svc.plan("u1", { projectId: "p1", file });
    await expect(w.svc.apply(ALL, { projectId: "p1", file: `${file}\n`, fingerprint, delete: [] })).rejects.toBeInstanceOf(ConflictException);
    await expect(w.svc.apply(ALL, { projectId: "p1", file, fingerprint, delete: [], serverId: "s1" })).rejects.toBeInstanceOf(ConflictException);
  });

  it("does not apply two files to one project at once", async () => {
    const w = make();
    let go = () => {};
    w.apps.setLimits.mockImplementationOnce(() => new Promise<unknown>((resolve) => (go = () => resolve(undefined))));
    const file = fileOf(state(), limits);
    const first = run(w, file);
    while (!w.apps.setLimits.mock.calls.length) await new Promise((r) => setImmediate(r));
    await expect(run(w, file)).rejects.toMatchObject({ response: { code: "already_applying" } });
    go();
    expect((await first).complete).toBe(true);
    await expect(run(w, file)).resolves.toBeDefined(); // and it is free again
  });

  it("a refused setting is reported and the others still go in", async () => {
    const w = make();
    w.apps.setLimits.mockRejectedValueOnce(new BadRequestException("not enough memory"));
    const out = await run(w, fileOf(state(), (f) => {
      limits(f);
      webOf(f).description = "the shop";
    }));
    expect(out.items.find((i) => i.kind === "app")).toMatchObject({ status: "changed", written: ["description"], problems: [{ paths: ["limits.memoryMb"], error: "not enough memory" }] });
    expect(out.complete).toBe(false);
  });

  it("an unexpected error is not passed on", async () => {
    const w = make();
    w.apps.setLimits.mockRejectedValueOnce(new Error("connect 10.0.0.5:5432 with password x"));
    expect(JSON.stringify(await run(w, fileOf(state(), limits)))).not.toContain("10.0.0.5");
  });

  it("makes environment, database and app in that order and links them", async () => {
    const w = make(input(project({ teamId: "t1", environments: [] }), NAMES));
    const from = input(project({ environments: [environment({ applications: [app({ id: "a1", ...plain() })], databases: [database({ id: "d1", engine: "POSTGRES", version: "16", image: "postgres:16", serverId: "s1", hostPort: 5433 })] })] }), { ...NAMES, server: new Map([["s1", "fra-1"]]) });
    // only what these tests have a stand-in for
    const file = fileOf(from, (f) => {
      f.environments[0].apps = [{ name: "web", server: "fra-1", source: { type: "IMAGE", image: "nginx:1" }, domains: { expose: "none" }, databaseLinks: [{ variable: "DATABASE_URL", database: "main" }] }];
      f.environments[0].databases = [{ name: "main", engine: "POSTGRES", server: "fra-1", hostPort: 5433 }];
    });
    const out = await run(w, file);
    expect(out.items.map((i) => [i.kind, i.status])).toEqual([["project", "unchanged"], ["environment", "created"], ["database", "created"], ["app", "created"]]);
    expect(w.databases.createPinned.mock.calls[0]![1]).toMatchObject({ name: "main", environmentId: "e9", serverId: "s1" });
    expect(w.apps.create.mock.calls[0]![1]).toMatchObject({ name: "web", environmentId: "e9", deploy: false });
    expect(w.links.create).toHaveBeenCalledWith("u1", "a9", { databaseId: "d9", envVar: "DATABASE_URL" });
  });

  it("each new part has a progress line of its own", async () => {
    const said: Array<[string, string | null]> = [];
    const asked: Array<{ id: string; name: string }> = [];
    const runs = {
      track: async (of: { items: Array<{ id: string; name: string }> }, work: (r: object) => Promise<unknown>) => {
        asked.push(...of.items);
        return work({ start: () => undefined, end: (id: string, error?: string | null) => said.push([id, error ?? null]) });
      },
    };
    const w = make(state(), runs);
    w.apps.create.mockRejectedValueOnce(new BadRequestException("no room"));
    await run(w, fileOf(state(), (f) => {
      for (const name of ["one", "two"]) f.environments[0].apps.push({ name, server: "fra-1", source: { type: "IMAGE", image: "nginx:1" }, domains: { expose: "none" } });
    }));
    expect(asked.map((i) => i.name)).toEqual(["one", "two"]);
    expect(new Set(asked.map((i) => i.id)).size).toBe(2);
    const lines = asked.map((a) => said.find(([id]) => id === a.id)?.[1] ?? null);
    expect(lines[0]).not.toBeNull();
    expect(lines[1]).toBeNull();
  });

  it("what belongs into an environment that could not be made is not made elsewhere", async () => {
    const w = make();
    w.projects.addEnvironment.mockRejectedValueOnce(new ForbiddenException("missing permission"));
    const out = await run(w, fileOf(state(), (f) => f.environments.push({ name: "staging", apps: [{ name: "web", server: "fra-1", source: { type: "IMAGE", image: "nginx:1" } }] })));
    expect(out.items.filter((i) => i.environment === "staging" || i.name === "staging").map((i) => i.status)).toEqual(["failed", "failed"]);
    expect(w.apps.create).not.toHaveBeenCalled();
  });
});

describe("deleting", () => {
  const now = state([plain({ scheduledTasks: [{ id: "t1", name: "nightly", schedule: "0 3 * * *", command: "x", enabled: true, createdAt: new Date(0) }] }), plain({ name: "old" })], [{}]);
  const smaller = (f: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    f.environments[0].apps = f.environments[0].apps.filter((a: { name: string }) => a.name === "web");
    delete webOf(f).tasks;
    delete f.environments[0].databases;
  };

  it("never happens because something is missing in the file", async () => {
    const w = make(now);
    const out = await run(w, fileOf(now, smaller));
    expect(out).toMatchObject({ complete: true, deleted: [] });
    for (const f of [w.apps.remove, w.databases.remove, w.tasks.remove]) expect(f).not.toHaveBeenCalled();
  });

  it("happens for what is named, and leaves the volumes", async () => {
    const w = make(now);
    const out = await run(w, fileOf(now, smaller), { delete: ["database:d1", "app:a2", "task:t1"] });
    expect(out.deleted.map((d) => [d.ref, d.status])).toEqual([["task:t1", "deleted"], ["app:a2", "deleted"], ["database:d1", "deleted"]]);
    expect(w.tasks.remove).toHaveBeenCalledWith("u1", "a1", "t1");
    expect(w.apps.remove).toHaveBeenCalledWith("u1", "a2", { keepVolumes: true });
    expect(w.databases.remove).toHaveBeenCalledWith("u1", "d1", { keepVolume: true });
  });

  it.each([["something the file has", "app:a1"], ["something of another project", "app:elsewhere"], ["the project itself", "project:p1"]])("is refused for %s", async (_name, ref) => {
    const w = make(now);
    await expect(run(w, fileOf(now, (f) => { smaller(f); limits(f); }), { delete: [ref] })).rejects.toMatchObject({ response: { code: "not_deletable" } });
    expect([w.apps.remove.mock.calls, w.apps.setLimits.mock.calls]).toEqual([[], []]);
  });

  it("does not follow a write that failed", async () => {
    const w = make(now);
    w.apps.setLimits.mockRejectedValueOnce(new BadRequestException("no"));
    const out = await run(w, fileOf(now, (f) => { smaller(f); limits(f); }), { delete: ["app:a2"] });
    expect(out.deleted).toEqual([{ ref: "app:a2", kind: "app", name: "old", status: "skipped" }]);
    expect(w.apps.remove).not.toHaveBeenCalled();
  });

  it("does not follow a replacement that could not be made", async () => {
    const w = make(now);
    const out = await run(w, fileOf(now, (f) => { smaller(f); f.environments[0].apps.push({ name: "new", server: "nowhere", source: { type: "IMAGE", image: "nginx:1" } }); }), { delete: ["app:a2"] });
    expect(out.items.find((i) => i.name === "new")).toMatchObject({ status: "blocked" });
    expect([out.complete, out.deleted[0]!.status]).toEqual([false, "skipped"]);
    expect(w.apps.remove).not.toHaveBeenCalled();
  });

  it("needs a token that may delete", async () => {
    const w = make(now);
    await expect(run(w, fileOf(now, smaller), { delete: ["app:a2"], user: { userId: "u1", scopes: ["write", "deploy", "read:secrets"] } })).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.apps.remove).not.toHaveBeenCalled();
  });
});

describe("who may", () => {
  it("is decided before anything of the request is looked at", async () => {
    const w = make();
    w.exports.read.mockRejectedValue(new ForbiddenException());
    await expect(w.svc.plan("u2", { projectId: "p1", file: "[", serverId: "s1" })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(w.svc.apply({ userId: "u2", scopes: ["*"] }, { projectId: "p1", file: "[", fingerprint: "x".repeat(16), delete: [] })).rejects.toBeInstanceOf(ForbiddenException);
    expect(w.prisma.server.findMany).not.toHaveBeenCalled();
  });

  it("a server of another team reads like one that does not exist", async () => {
    await expect(make().svc.plan("u1", { projectId: "p1", file: "[", serverId: "s2" })).rejects.toMatchObject({ response: { code: "server_not_found" } });
  });

  it("says where a file is broken, without quoting it", async () => {
    await expect(make().svc.plan("u1", { projectId: "p1", file: "version: 1\nx: [secret-9" })).rejects.toMatchObject({ response: { code: "file_broken", message: expect.not.stringContaining("secret-9") } });
  });
});
