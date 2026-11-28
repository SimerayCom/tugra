import { ImportExecutorService } from "./import-executor.service";
import type { ImportSource } from "./import-source";
import type { ForeignApp } from "./foreign-fleet";

function make() {
  const prisma = { archivedDeployment: { createMany: jest.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length })) } };
  const svc = new ImportExecutorService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const archive = (source: Partial<ImportSource>) => (svc as unknown as { archiveHistory: (s: unknown, k: string, a: ForeignApp, id: string) => Promise<{ kept: number; failed: boolean }> }).archiveHistory(source, "coolify", { sourceRef: "app-web", name: "web" } as ForeignApp, "tugra-app-1");
  return { prisma, archive };
}

describe("the import keeps the source's deployment history on the new app", () => {
  it("writes one read-only row per source deployment, idempotently", async () => {
    const m = make();
    const out = await m.archive({ fetchDeployHistory: async () => [{ ref: "dep-a", status: "finished", commitSha: "abcdef1", trigger: "webhook", startedAt: new Date("2026-10-01T10:00:00Z") }] });
    expect(out).toEqual({ kept: 1, failed: false });
    expect(m.prisma.archivedDeployment.createMany).toHaveBeenCalledWith({
      data: [{ appId: "tugra-app-1", source: "coolify", sourceRef: "dep-a", status: "finished", commitSha: "abcdef1", commitMessage: null, trigger: "webhook", pullRequest: null, startedAt: new Date("2026-10-01T10:00:00Z"), finishedAt: null }],
      skipDuplicates: true,
    });
  });

  it("a history that cannot be read is a note, never a failed app; a source without one does nothing", async () => {
    const m = make();
    await expect(m.archive({ fetchDeployHistory: async () => Promise.reject(new Error("404")) })).resolves.toEqual({ kept: 0, failed: true });
    await expect(m.archive({})).resolves.toEqual({ kept: 0, failed: false });
    expect(m.prisma.archivedDeployment.createMany).not.toHaveBeenCalled();
  });
});

describe("a moved image app pulls with the team's login for its registry", () => {
  function withRegistries(regs: Array<{ id: string; url: string | null }>) {
    const prisma = { application: { findUnique: jest.fn(async () => ({ teamId: "team-1" })) }, registry: { findMany: jest.fn(async () => regs) } };
    const apps = { usePullRegistry: jest.fn().mockResolvedValue(undefined) };
    const svc = new ImportExecutorService(prisma as never, {} as never, {} as never, {} as never, {} as never, apps as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const link = (app: Partial<ForeignApp>) => (svc as unknown as { linkPullRegistry: (u: string, id: string, a: Partial<ForeignApp>) => Promise<string> }).linkPullRegistry("u1", "tugra-app-1", app);
    return { apps, link };
  }

  it("links the registry whose host the image names; none when the team has no login for it", async () => {
    const m = withRegistries([{ id: "reg-hub", url: null }, { id: "reg-gh", url: "https://ghcr.io" }]);
    await expect(m.link({ kind: "image", image: "ghcr.io/acme/api:1" })).resolves.toBe("set");
    expect(m.apps.usePullRegistry).toHaveBeenCalledWith("u1", "tugra-app-1", "reg-gh");
    await expect(m.link({ kind: "image", image: "registry.example.com/x:1" })).resolves.toBe("none");
    await expect(m.link({ kind: "git" })).resolves.toBe("none");
  });

  it("a login that cannot be set is said on the task, never a failed app", async () => {
    const m = withRegistries([{ id: "reg-gh", url: "ghcr.io" }]);
    m.apps.usePullRegistry.mockRejectedValueOnce(new Error("forbidden"));
    await expect(m.link({ kind: "image", image: "ghcr.io/acme/api:1" })).resolves.toBe("failed");
  });
});
