import { ConflictException, ForbiddenException } from "@nestjs/common";
import { gzipSync } from "node:zlib";
import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { ImageScanService } from "./image-scan.service";
import type { Advisory } from "./osv";

const IMAGE = `sha256:${"cd".repeat(32)}`;
const frame = (os: string, list: string, kind = "dpkg") =>
  ["TUGRA_PKGS v1", `image ${IMAGE}`, `kind ${kind}`, `os ${Buffer.from(os).toString("base64")}`, `list ${gzipSync(list).toString("base64")}`, "TUGRA_PKGS_END", ""].join("\n");
const libs = (...lines: string[]) => ["TUGRA_LIBS v1", `list ${gzipSync(lines.join("\n")).toString("base64")}`, "TUGRA_LIBS_END", ""].join("\n");
const isLibs = (script: string) => script.includes("TUGRA_LIBS");
const DEBIAN = frame('ID=debian\nVERSION_ID="12"\n', "libssl3\t3.0.14-1\topenssl \n");

type Row = Record<string, unknown> & { id: string; applicationId: string; container: string };

function world(opts: { enabled?: boolean; output?: string; libs?: string; known?: boolean; send?: () => Promise<{ exitCode: number; output: string }>; access?: Record<string, unknown> } = {}) {
  let enabled = opts.enabled ?? true;
  const scans: Row[] = [];
  const states = [{ serverId: "s1", containerName: "tugra_app1", containerId: "c1", composeProject: "", status: "running" }];
  const apps = [{ id: "app1", name: "shop", teamId: "t1", serverId: "s1", environmentId: "e1", clusterId: null, source: "IMAGE", composeAdopt: null }];
  const matches = (r: Row, w: Record<string, any> = {}): boolean =>
    Object.entries(w).every(([k, v]) => {
      if (k === "application") return true;
      if (v && typeof v === "object" && "in" in v) return (v.in as unknown[]).includes(r[k]);
      return r[k] === v;
    });
  const prisma = {
    imageScanSettings: { findUnique: async () => ({ enabled }), upsert: async ({ update }: any) => void (enabled = update.enabled) },
    vulnFeed: { findMany: async () => [], deleteMany: async () => ({}) },
    vulnAdvisory: { deleteMany: async () => ({}) },
    vulnHarmfulNames: { deleteMany: async () => ({}) },
    server: { findMany: async () => [{ id: "s1" }] },
    containerState: { findMany: async ({ distinct }: any) => (distinct ? [{ serverId: "s1" }] : states) },
    application: { findMany: async () => apps, findUnique: async ({ where }: any) => apps.find((a) => a.id === where.id) ?? null },
    environment: { findUnique: async () => null, findMany: async () => [{ id: "e1", name: "production", project: { id: "p1", name: "Shop" } }] },
    imageScan: {
      findMany: async ({ where, select }: any) => scans.filter((r) => matches(r, where)).map((r) => (select?.application ? { ...r, application: apps.find((a) => a.id === r.applicationId) } : { ...r })),
      findUnique: async ({ where }: any) => {
        const k = where.applicationId_container;
        return scans.find((r) => (k ? r.applicationId === k.applicationId && r.container === k.container : r.id === where.id)) ?? null;
      },
      upsert: async ({ where, create, update }: any) => {
        const k = where.applicationId_container;
        const r = scans.find((x) => x.applicationId === k.applicationId && x.container === k.container);
        if (r) Object.assign(r, update);
        else scans.push({ id: `scan${scans.length + 1}`, libStatus: null, libContainerId: null, libReadAt: null, libMatchedAt: null, libPackages: [], libCount: 0, libCounts: {}, libFindings: [], libUpdates: [], ...create });
      },
      updateMany: async ({ where, data }: any) => scans.filter((r) => matches(r, where)).forEach((r) => Object.assign(r, data)),
      deleteMany: async ({ where }: any) => {
        for (let i = scans.length - 1; i >= 0; i--) if (matches(scans[i]!, where)) scans.splice(i, 1);
      },
    },
    $transaction: async (ops: unknown[]) => Promise.all(ops),
  };
  const answer = opts.send ?? (async () => ({ exitCode: 0, output: opts.output ?? DEBIAN }));
  const agentWs = {
    isOnline: () => true,
    supportsOp: () => false,
    agentSupports: () => false,
    sendCommand: jest.fn(async (_server: string, script: string) => (isLibs(script) ? { exitCode: opts.libs === "failed" ? 8 : opts.libs === "too many" ? 10 : 0, output: opts.libs ?? libs() } : answer())),
  };
  /** How often the system packages (or the libraries) of a container were read. */
  const reads = (kind: "os" | "libs") => agentWs.sendCommand.mock.calls.filter((c) => isLibs(c[1]) === (kind === "libs")).length;
  const adv: Advisory = { id: "CVE-2025-1", severity: "critical", score: 9.8, estimated: false, ranges: [["0", "3.0.15-1"]] };
  const lodash: Advisory = { id: "CVE-2021-23337", severity: "high", score: 7.2, estimated: false, ranges: [["0", "4.17.21"]] };
  const feeds = {
    due: jest.fn(async (): Promise<{ etag: string | null } | null> => ({ etag: null })),
    refresh: jest.fn(async () => false),
    alone: jest.fn(async (_feed: string, run: () => Promise<unknown>) => run()),
    coverage: jest.fn(async (): Promise<{ at: Date; known: boolean } | null> => ({ at: new Date(Date.now() - 3_600_000), known: opts.known ?? true })),
    harmfulNames: jest.fn(async (): Promise<ReadonlySet<string> | null> => new Set<string>()),
    lookup: jest.fn(async (eco: string) => new Map<string, Advisory[]>(eco === "npm" ? [["lodash", [lodash]]] : [["openssl", [adv]]])),
  };
  const access = {
    requireResourceAccess: jest.fn(async () => undefined),
    requirePermission: jest.fn(async () => undefined),
    membershipPermissions: async () => new Set(["apps:deploy"]),
    accessByTeam: async () => new Map([["t1", { role: "OWNER", teamRoleId: null, restrictedAccess: false, accessedProjects: [], accessedResources: [], ...opts.access }]]),
  };
  const audit = { log: jest.fn(async () => undefined) };
  const svc = new ImageScanService(prisma as never, access as never, audit as never, agentWs as never, feeds as never);
  return { svc, scans, states, agentWs, feeds, access, reads };
}

describe("ImageScanService", () => {
  it("does nothing at all while the owner has not turned it on", async () => {
    const w = world({ enabled: false });
    await w.svc.runPass();
    expect(w.agentWs.sendCommand).not.toHaveBeenCalled();
    expect(w.feeds.refresh).not.toHaveBeenCalled();
    expect(await w.svc.appView("u", "app1")).toEqual({ enabled: false, canScan: false, images: [] });
    await expect(w.svc.scanApp("u", "app1")).rejects.toBeInstanceOf(ConflictException);
  });

  it("reads a running container once, matches it, and does not read it again on the next pass", async () => {
    const w = world();
    await w.svc.runPass();
    await w.svc.runPass();
    expect([w.reads("os"), w.reads("libs")]).toEqual([1, 1]);
    expect(w.feeds.refresh).toHaveBeenCalledWith("Debian", ["Debian:12"]);
    const view = await w.svc.appView("u", "app1");
    expect(view.images).toMatchObject([{ container: "tugra_app1", distro: "debian", release: "12", status: "ok", critical: 1, fixable: 1, findings: [{ id: "CVE-2025-1", pkg: "openssl", fixed: "3.0.15-1" }] }]);
  });

  it("reads again after a deploy replaced the container, and forgets one that is gone", async () => {
    const w = world();
    await w.svc.runPass();
    w.states[0]!.containerId = "c2";
    await w.svc.runPass();
    expect([w.reads("os"), w.reads("libs")]).toEqual([2, 2]);
    w.states.length = 0;
    await w.svc.runPass();
    expect(w.scans).toHaveLength(0);
  });

  it("never shows as clean what it could not judge", async () => {
    const status = async (w: ReturnType<typeof world>) => {
      await w.svc.runPass();
      return (await w.svc.appView("u", "app1")).images.map((i) => i.status);
    };
    expect(await status(world({ output: "cut off" }))).toEqual(["failed"]);
    expect(await status(world({ output: frame("ID=ubuntu\nVERSION_ID=24.04\n", "bash\t5.2-1\t\n") }))).toEqual(["uncovered"]);
    expect(await status(world({ output: frame("", "", "none") }))).toEqual(["empty"]);
    expect(await status(world({ known: false }))).toEqual(["uncovered"]);
    const waiting = world();
    waiting.feeds.coverage.mockResolvedValue(null);
    expect(await status(waiting)).toEqual(["pending"]);
  });

  it("keeps the last result when the server cannot be asked", async () => {
    let offline = false;
    const w = world({ send: async () => { if (offline) throw new AgentOfflineException(); return { exitCode: 0, output: DEBIAN }; } });
    await w.svc.runPass();
    offline = true;
    w.states[0]!.containerId = "c2";
    await w.svc.runPass();
    expect((await w.svc.appView("u", "app1")).images[0]).toMatchObject({ status: "ok", critical: 1 });
  });

  it("shows an app only to who may open it, and scans only with the deploy permission", async () => {
    const w = world();
    await w.svc.runPass();
    w.access.requireResourceAccess.mockRejectedValue(new ForbiddenException());
    await expect(w.svc.appView("u", "app1")).rejects.toBeInstanceOf(ForbiddenException);
    const v = world();
    v.access.requirePermission.mockRejectedValue(new ForbiddenException());
    await expect(v.svc.scanApp("u", "app1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(v.agentWs.sendCommand).not.toHaveBeenCalled();
    const limited = world({ access: { role: "VIEWER", restrictedAccess: true, accessedProjects: ["other"] } });
    await limited.svc.runPass();
    expect((await limited.svc.summary("u")).apps).toEqual([]);
    const granted = world({ access: { role: "VIEWER", restrictedAccess: true, accessedProjects: ["p1"] } });
    await granted.svc.runPass();
    expect((await granted.svc.summary("u")).apps).toMatchObject([{ appId: "app1", critical: 1, status: "ok" }]);
  });

  it("keeps nothing of a scan that was still running when it was turned off", async () => {
    let off: () => Promise<unknown> = async () => undefined;
    const w = world({ send: async () => { await off(); return { exitCode: 0, output: DEBIAN }; } });
    off = () => w.svc.setEnabled("owner", false);
    await expect(w.svc.scanApp("u", "app1")).rejects.toBeInstanceOf(ConflictException);
    expect(w.scans).toHaveLength(0);
    expect(w.feeds.refresh).not.toHaveBeenCalled();

    await w.svc.setEnabled("owner", true);
    await w.svc.runPass();
    expect([w.reads("os"), w.reads("libs")]).toEqual([2, 0]);
    expect(w.scans).toHaveLength(0);
    expect(w.feeds.refresh).not.toHaveBeenCalled();
  });

  it("checks the npm packages too, says what to update them to, and counts them for the app", async () => {
    const w = world({ libs: libs("npm\tlodash\t4.17.20\t/app\tA", "npm\tother\t1.0.0\t/app\tA") });
    await w.svc.runPass();
    expect(w.feeds.refresh).toHaveBeenCalledWith("npm", ["npm"], expect.any(Date), new Set(["lodash", "other"]));
    expect(w.feeds.refresh).not.toHaveBeenCalledWith("PyPI", expect.anything(), expect.anything(), expect.anything());
    const [image] = (await w.svc.appView("u", "app1")).images;
    expect(image).toMatchObject({ critical: 1, high: 0, newerRelease: "13" });
    expect(image!.libraries).toMatchObject({ status: "ok", count: 2, high: 1, fixable: 1, findings: [{ id: "CVE-2021-23337", pkg: "lodash", kind: "npm", root: "/app" }], updates: [{ pkg: "lodash", from: "4.17.20", to: "4.17.21" }] });
    expect((await w.svc.summary("u")).apps).toMatchObject([{ critical: 1, high: 1, fixable: 2, status: "ok" }]);
  });

  it("does not show the libraries of the container before this one, nor a failed read as clean", async () => {
    const w = world({ libs: libs("npm\tlodash\t4.17.20\t/app\tA") });
    await w.svc.runPass();
    w.scans[0]!.containerId = "c2"; // its system packages were read again, its libraries not yet
    expect((await w.svc.appView("u", "app1")).images[0]!.libraries).toMatchObject({ status: "pending", count: 0, high: 0, findings: [] });
    expect((await w.svc.summary("u")).apps[0]).toMatchObject({ status: "pending", high: 0 });
    const broken = world({ libs: "failed" });
    await broken.svc.runPass();
    expect((await broken.svc.appView("u", "app1")).images[0]!.libraries.status).toBe("failed");
    expect((await broken.svc.summary("u")).apps[0]!.status).toBe("failed");
  });

  it("says so when an image has more packages than it can read, and does not read its files again every few hours", async () => {
    const w = world({ libs: "too many" });
    await w.svc.runPass();
    expect((await w.svc.appView("u1", "app1")).images[0]!.libraries.status).toBe("too_many");
    expect((await w.svc.summary("u1")).apps[0]!.status).toBe("failed");
    w.scans[0]!.libReadAt = new Date(Date.now() - 24 * 3_600_000);
    await w.svc.runPass();
    expect(w.reads("libs")).toBe(1);
  });

  it("waits for a language's advisories instead of calling its packages clean", async () => {
    const w = world({ libs: libs("npm\tlodash\t4.17.20\t/app\tA") });
    w.feeds.coverage.mockImplementation((async (feed: string) => (feed === "npm" ? null : { at: new Date(), known: true })) as never);
    await w.svc.runPass();
    expect((await w.svc.appView("u", "app1")).images[0]).toMatchObject({ status: "ok", libraries: { status: "pending" } });
  });

  it("a package added after the list was fetched, with a harmful-package record: asked for again and open until it is here, never clean", async () => {
    const w = world({ libs: libs("npm\tspam\t1.0.0\t/app\tA", "npm\tlodash\t4.17.20\t/app\tA") });
    w.feeds.due.mockResolvedValue(null); // the list is from today
    w.feeds.harmfulNames.mockResolvedValue(new Set(["spam"]));
    await w.svc.runPass();
    expect(w.feeds.refresh).toHaveBeenCalledWith("npm", ["npm"], expect.any(Date), new Set(["spam", "lodash"]));
    // what is known of the others is shown
    expect((await w.svc.appView("u", "app1")).images[0]!.libraries).toMatchObject({ status: "pending", matchedAt: null, high: 1, findings: [{ pkg: "lodash" }] });
    expect((await w.svc.summary("u")).apps[0]).toMatchObject({ status: "pending", high: 1 });
    const mal: Advisory = { id: "MAL-2026-1", severity: "critical", score: null, estimated: false, ranges: [["0", null]] };
    w.feeds.lookup.mockImplementation(async (eco: string) => new Map<string, Advisory[]>(eco === "npm" ? [["spam", [mal]]] : []));
    await w.svc.runPass();
    expect((await w.svc.appView("u", "app1")).images[0]!.libraries).toMatchObject({ status: "ok", critical: 1, findings: [{ id: "MAL-2026-1", pkg: "spam" }] });
  });

  it("says when the list a result is from is days old", async () => {
    const at = (days: number) => async () => ({ at: new Date(Date.now() - days * 24 * 3_600_000), known: true });
    const w = world({ libs: libs("npm\tother\t1.0.0\t/app\tA") });
    await w.svc.runPass();
    expect((await w.svc.appView("u", "app1")).images[0]).toMatchObject({ listStale: false, libraries: { matchedAt: expect.any(String) } });
    for (const old of ["Debian", "npm"]) {
      const o = world({ libs: libs("npm\tother\t1.0.0\t/app\tA") });
      o.feeds.coverage.mockImplementation(((feed: string) => at(feed === old ? 4 : 1)()) as never);
      await o.svc.runPass();
      expect((await o.svc.appView("u", "app1")).images[0]!.listStale).toBe(true);
      expect((await o.svc.summary("u")).apps[0]!.listStale).toBe(true);
    }
  });

  it("deletes what it collected when it is turned off", async () => {
    const w = world();
    await w.svc.runPass();
    expect(w.scans).toHaveLength(1);
    await w.svc.setEnabled("owner", false);
    expect(w.scans).toHaveLength(0);
  });
});
