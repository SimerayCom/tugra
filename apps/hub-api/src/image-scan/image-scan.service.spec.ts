import { ConflictException, ForbiddenException } from "@nestjs/common";
import { gzipSync } from "node:zlib";
import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { ImageScanService } from "./image-scan.service";
import type { Advisory } from "./osv";

const IMAGE = `sha256:${"cd".repeat(32)}`;
const frame = (os: string, list: string, kind = "dpkg") =>
  ["TUGRA_PKGS v1", `image ${IMAGE}`, `kind ${kind}`, `os ${Buffer.from(os).toString("base64")}`, `list ${gzipSync(list).toString("base64")}`, "TUGRA_PKGS_END", ""].join("\n");
const DEBIAN = frame('ID=debian\nVERSION_ID="12"\n', "libssl3\t3.0.14-1\topenssl \n");

type Row = Record<string, unknown> & { id: string; applicationId: string; container: string };

function world(opts: { enabled?: boolean; output?: string; known?: boolean; send?: () => Promise<{ exitCode: number; output: string }>; access?: Record<string, unknown> } = {}) {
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
    server: { findMany: async () => [{ id: "s1" }] },
    containerState: { findMany: async ({ distinct }: any) => (distinct ? [{ serverId: "s1" }] : states) },
    application: { findMany: async () => apps, findUnique: async ({ where }: any) => apps.find((a) => a.id === where.id) ?? null },
    environment: { findUnique: async () => null, findMany: async () => [{ id: "e1", name: "production", project: { id: "p1", name: "Shop" } }] },
    imageScan: {
      findMany: async ({ where, select }: any) => scans.filter((r) => matches(r, where)).map((r) => (select?.application ? { ...r, application: apps.find((a) => a.id === r.applicationId) } : { ...r })),
      findUnique: async ({ where }: any) => scans.find((r) => r.id === where.id) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const k = where.applicationId_container;
        const r = scans.find((x) => x.applicationId === k.applicationId && x.container === k.container);
        if (r) Object.assign(r, update);
        else scans.push({ id: `scan${scans.length + 1}`, ...create });
      },
      updateMany: async ({ where, data }: any) => scans.filter((r) => matches(r, where)).forEach((r) => Object.assign(r, data)),
      deleteMany: async ({ where }: any) => {
        for (let i = scans.length - 1; i >= 0; i--) if (matches(scans[i]!, where)) scans.splice(i, 1);
      },
    },
    $transaction: async (ops: unknown[]) => Promise.all(ops),
  };
  const agentWs = { isOnline: () => true, supportsOp: () => false, agentSupports: () => false, sendCommand: jest.fn(opts.send ?? (async () => ({ exitCode: 0, output: opts.output ?? DEBIAN }))) };
  const adv: Advisory = { id: "CVE-2025-1", severity: "critical", score: 9.8, estimated: false, ranges: [["0", "3.0.15-1"]] };
  const feeds = {
    refresh: jest.fn(async () => false),
    coverage: jest.fn(async (): Promise<{ at: Date; known: boolean } | null> => ({ at: new Date("2026-12-24T00:00:00Z"), known: opts.known ?? true })),
    lookup: jest.fn(async () => new Map([["openssl", [adv]]])),
  };
  const access = {
    requireResourceAccess: jest.fn(async () => undefined),
    requirePermission: jest.fn(async () => undefined),
    membershipPermissions: async () => new Set(["apps:deploy"]),
    accessByTeam: async () => new Map([["t1", { role: "OWNER", teamRoleId: null, restrictedAccess: false, accessedProjects: [], accessedResources: [], ...opts.access }]]),
  };
  const audit = { log: jest.fn(async () => undefined) };
  const svc = new ImageScanService(prisma as never, access as never, audit as never, agentWs as never, feeds as never);
  return { svc, scans, states, agentWs, feeds, access };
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
    expect(w.agentWs.sendCommand).toHaveBeenCalledTimes(1);
    expect(w.feeds.refresh).toHaveBeenCalledWith("Debian", ["Debian:12"]);
    const view = await w.svc.appView("u", "app1");
    expect(view.images).toMatchObject([{ container: "tugra_app1", distro: "debian", release: "12", status: "ok", critical: 1, fixable: 1, findings: [{ id: "CVE-2025-1", pkg: "openssl", fixed: "3.0.15-1" }] }]);
  });

  it("reads again after a deploy replaced the container, and forgets one that is gone", async () => {
    const w = world();
    await w.svc.runPass();
    w.states[0]!.containerId = "c2";
    await w.svc.runPass();
    expect(w.agentWs.sendCommand).toHaveBeenCalledTimes(2);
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
    expect(w.agentWs.sendCommand).toHaveBeenCalledTimes(2);
    expect(w.scans).toHaveLength(0);
    expect(w.feeds.refresh).not.toHaveBeenCalled();
  });

  it("deletes what it collected when it is turned off", async () => {
    const w = world();
    await w.svc.runPass();
    expect(w.scans).toHaveLength(1);
    await w.svc.setEnabled("owner", false);
    expect(w.scans).toHaveLength(0);
  });
});
