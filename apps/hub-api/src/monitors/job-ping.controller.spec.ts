import { JobPingController } from "./job-ping.controller";
import type { JobPingService } from "./job-ping.service";

describe("JobPingController", () => {
  const ping = jest.fn().mockResolvedValue(undefined);
  const controller = new JobPingController({ ping } as unknown as JobPingService);
  beforeEach(() => ping.mockClear());

  it("a call that says the job is down is a failure, as it was in Uptime Kuma; any other is a good run", async () => {
    await controller.ping("tok", undefined, "down");
    await controller.pingWithOutput("tok", { body: { text: "disk full" } }, "1200", "DOWN");
    await controller.ping("tok", undefined, "up");
    await controller.ping("tok");
    expect(ping.mock.calls).toEqual([
      ["tok", true, null, 0],
      ["tok", true, { text: "disk full", cut: false }, 1200],
      ["tok", false, null, 0],
      ["tok", false, null, 0],
    ]);
  });

  it("a repeated status parameter is no reason to fail the ping", async () => {
    await controller.ping("tok", undefined, ["down", "up"] as unknown as string);
    expect(ping).toHaveBeenCalledWith("tok", false, null, 0);
  });
});
