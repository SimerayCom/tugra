import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import type { FleetJob } from "../lib/types";
import { bulkOpAsJob, ProgressRun } from "./progress-run";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const job = (over: Partial<FleetJob> = {}): FleetJob => ({
  id: "j1", kind: "server-scan", createdAt: new Date().toISOString(), total: 3, done: 0, failed: 0, skipped: [],
  items: [{ serverId: "a", state: "running" }, { serverId: "b", state: "pending" }, { serverId: "c", state: "pending" }],
  ...over,
});
const show = (j: FleetJob) => {
  const qc = new QueryClient();
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ProgressRun job={j} nameOf={(id) => id} resultOf={() => null} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return qc;
};

describe("stopping a run", () => {
  it("asks first and says how many servers are left out, then keeps the answer as the run's state", async () => {
    const stopped = job({ stoppedAt: new Date().toISOString(), haltedReason: "stopped on request" });
    const stop = vi.spyOn(api, "stopFleetJob").mockResolvedValue(stopped);
    const qc = show(job());
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(stop).not.toHaveBeenCalled();
    expect(screen.getByText(/2 servers have not started yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop the run" }));
    await waitFor(() => expect(qc.getQueryData(["fleet-job", "j1"])).toEqual(stopped));
    expect(stop).toHaveBeenCalledWith("j1");
  });

  it("can be thought better of", () => {
    const stop = vi.spyOn(api, "stopFleetJob");
    show(job());
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep it running" }));
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(stop).not.toHaveBeenCalled();
  });

  it("stops a command run through its own address", async () => {
    const stop = vi.spyOn(api, "stopBulk").mockResolvedValue({ opId: "o1", stopped: true });
    show(bulkOpAsJob({ id: "o1", command: "uptime", tasks: [{ id: "1", serverId: "a", status: "PENDING", exitCode: null, output: null }] }, new Date().toISOString()));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop the run" }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith("o1"));
  });

  it("says why it could not be stopped", async () => {
    vi.spyOn(api, "stopFleetJob").mockRejectedValue(new ApiError(403, "insufficient token scope"));
    show(job());
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop the run" }));
    expect((await screen.findByRole("alert")).textContent).toContain("insufficient token scope");
  });

  it("is not offered when nothing waits any more, and a stopped run says so in the panel's own words", () => {
    show(job({ stoppedAt: new Date().toISOString(), haltedReason: "stopped on request", items: [{ serverId: "a", state: "running" }, { serverId: "b", state: "halted" }] }));
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(screen.getByTestId("progress-stopped").textContent).toContain("You stopped this run");
    expect(screen.queryByTestId("progress-halted")).toBeNull();
  });

  it("still shows a problem found after the stop", () => {
    show(job({ stoppedAt: new Date().toISOString(), haltedReason: "a: 3 of 5 containers running", items: [{ serverId: "a", state: "done" }, { serverId: "b", state: "halted" }] }));
    expect(screen.getByTestId("progress-halted").textContent).toContain("3 of 5 containers running");
  });
});
