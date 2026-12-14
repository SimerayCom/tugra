import { CLOUDFLARE_RANGES_TAG } from "@tugra/shared";
import { OriginLockRefreshService } from "./origin-lock-refresh.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { TickSchedulerService } from "../scheduler/tick-scheduler.service";

function build(rows: { id: string; name: string }[]) {
  const findMany = jest.fn().mockResolvedValue(rows);
  // the service is given no way to restart an app (only the database read and the scheduler)
  const svc = new OriginLockRefreshService({ application: { findMany } } as unknown as PrismaService, { register: jest.fn() } as unknown as TickSchedulerService);
  return { svc, findMany };
}

describe("OriginLockRefreshService.runOnce (marks, never restarts)", () => {
  it("asks only for single-server apps that are locked, serving, and rendered with other Cloudflare ranges", async () => {
    const t = build([]);
    await t.svc.runOnce();
    expect(t.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ipAllowlist: { has: "cloudflare" },
          clusterId: null,
          servingDeploymentId: { not: null },
          AND: [{ originLockRanges: { not: null } }, { originLockRanges: { not: CLOUDFLARE_RANGES_TAG } }],
        },
      }),
    );
  });

  it("only counts the stale apps (the panel shows each as outdated, the operator applies it); nothing is restarted", async () => {
    await expect(build([{ id: "a", name: "A" }, { id: "b", name: "B" }]).svc.runOnce()).resolves.toEqual({ stale: 2 });
    await expect(build([]).svc.runOnce()).resolves.toEqual({ stale: 0 });
  });
});
