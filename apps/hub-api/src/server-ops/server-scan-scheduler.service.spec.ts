import { ServerScanSchedulerService } from "./server-scan-scheduler.service";
import type { ServerScanService } from "./server-scan.service";

describe("ServerScanSchedulerService", () => {
  it("each pass refreshes the stale scans; a slow pass is never stacked; a failing one is logged, not thrown", async () => {
    let release!: () => void;
    const refreshStale = jest.fn(() => new Promise<void>((r) => (release = r)));
    const s = new ServerScanSchedulerService({ refreshStale } as unknown as ServerScanService);
    const first = s.tick();
    await s.tick(); // still running: skipped
    expect(refreshStale).toHaveBeenCalledTimes(1);
    release();
    await first;
    refreshStale.mockRejectedValueOnce(new Error("db down"));
    await expect(s.tick()).resolves.toBeUndefined();
    expect(refreshStale).toHaveBeenCalledTimes(2);
  });
});
