import { CLOUDFLARE_RANGES_TAG } from "@tugra/shared";
import { OriginLockRefreshService } from "./origin-lock-refresh.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { TickSchedulerService } from "../scheduler/tick-scheduler.service";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";

type Row = { id: string; name: string; serverId: string; ipAllowlist: string[]; originLockRanges: string | null; servingDeploymentId: string | null; clusterId: string | null };

/** The rows answer the two queries the service makes (the stale apps; all locked apps for a server's files) by their where clause. */
function build(rows: Row[], send: jest.Mock = jest.fn().mockResolvedValue({ exitCode: 0, output: "" })) {
  const stale = (r: Row) => r.clusterId === null && r.ipAllowlist.includes("cloudflare") && r.originLockRanges !== null && r.originLockRanges !== CLOUDFLARE_RANGES_TAG;
  const findMany = jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
    "AND" in where ? rows.filter((r) => stale(r) && r.servingDeploymentId !== null) : rows.filter((r) => r.clusterId === null && r.ipAllowlist.includes("cloudflare")),
  );
  const updateMany = jest.fn(async ({ where, data }: { where: { serverId: string }; data: { originLockRanges: string } }) => {
    const hit = rows.filter((r) => r.serverId === where.serverId && stale(r));
    for (const r of hit) r.originLockRanges = data.originLockRanges;
    return { count: hit.length };
  });
  const svc = new OriginLockRefreshService(
    { application: { findMany, updateMany } } as unknown as PrismaService,
    { register: jest.fn() } as unknown as TickSchedulerService,
    { sendCommand: send } as unknown as AgentWsServer,
  );
  return { svc, send, rows };
}
const row = (over: Partial<Row>): Row => ({ id: "a", name: "A", serverId: "s1", ipAllowlist: ["cloudflare"], originLockRanges: CLOUDFLARE_RANGES_TAG, servingDeploymentId: "d1", clusterId: null, ...over });

describe("OriginLockRefreshService.runOnce (rewrites the proxy's files, never restarts)", () => {
  it("does nothing while every locked app admits the current ranges", async () => {
    const t = build([row({})]);
    await expect(t.svc.runOnce()).resolves.toEqual({ stale: 0, refreshed: 0, failedServers: 0 });
    expect(t.send).not.toHaveBeenCalled();
  });

  it("writes each affected server's files once (only the files: no container, no proxy touched) and records the current ranges", async () => {
    const t = build([
      row({ id: "a", serverId: "s1", originLockRanges: "00000000" }),
      row({ id: "b", serverId: "s1", originLockRanges: "00000000", ipAllowlist: ["cloudflare", "203.0.113.7"] }),
      row({ id: "c", serverId: "s2", originLockRanges: "00000000" }),
      row({ id: "d", serverId: "s3" }), // current already: its server is not contacted
    ]);
    await expect(t.svc.runOnce()).resolves.toEqual({ stale: 3, refreshed: 3, failedServers: 0 });
    expect(t.send.mock.calls.map((c) => c[0]).sort()).toEqual(["s1", "s2"]);
    const s1 = t.send.mock.calls.find((c) => c[0] === "s1")![1] as string;
    expect(s1).toContain("/etc/tugra/proxy-dynamic/tugra-cloudflare.yml");
    expect(s1).toContain("/etc/tugra/proxy-dynamic/tugra-origin-b.yml");
    expect(s1.match(/docker \S+/g)).toEqual(["docker ps"]); // containers are listed (which files are still named), never touched
    expect(t.send.mock.calls.find((c) => c[0] === "s2")![1]).not.toContain("tugra-origin-b.yml\n"); // b's file is s1's business only
    expect(t.rows.every((r) => r.originLockRanges === CLOUDFLARE_RANGES_TAG)).toBe(true);
    await expect(t.svc.runOnce()).resolves.toEqual({ stale: 0, refreshed: 0, failedServers: 0 });
  });

  it("a server that cannot be reached keeps its record stale (the panel shows it) and is tried again on the next pass", async () => {
    const send = jest.fn().mockRejectedValueOnce(new Error("agent offline")).mockResolvedValueOnce({ exitCode: 1, output: "disk full" }).mockResolvedValue({ exitCode: 0, output: "" });
    const t = build([row({ originLockRanges: "00000000" })], send);
    await expect(t.svc.runOnce()).resolves.toEqual({ stale: 1, refreshed: 0, failedServers: 1 });
    await expect(t.svc.runOnce()).resolves.toEqual({ stale: 1, refreshed: 0, failedServers: 1 });
    expect(t.rows[0].originLockRanges).toBe("00000000");
    await expect(t.svc.runOnce()).resolves.toEqual({ stale: 1, refreshed: 1, failedServers: 0 });
    expect(t.rows[0].originLockRanges).toBe(CLOUDFLARE_RANGES_TAG);
  });

  it("an app deployed without the lock (no recorded ranges) is not something a file can fix: left for its deploy", async () => {
    const t = build([row({ originLockRanges: null })]);
    await expect(t.svc.runOnce()).resolves.toEqual({ stale: 0, refreshed: 0, failedServers: 0 });
    expect(t.send).not.toHaveBeenCalled();
  });
});
