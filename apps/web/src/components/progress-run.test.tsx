import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import { bulkOpAsJob, ProgressRun, useFleetJob } from "./progress-run";
import type { FleetJob } from "../lib/types";

afterEach(cleanup);

describe("ProgressRun", () => {
  it("shows a staged run in its order with canary and group headings, and why it stopped", () => {
    const job: FleetJob = {
      id: "j", kind: "patch-apply", createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), total: 3, done: 2, failed: 0, skipped: [],
      stages: [["a"], ["b"], ["c"]], haltedReason: "b: 3 of 5 containers running",
      items: [
        { serverId: "a", state: "done", stage: 0 },
        { serverId: "b", state: "done", stage: 1 },
        { serverId: "c", state: "halted", stage: 2 },
      ],
    };
    render(<I18nProvider><ProgressRun job={job} nameOf={(id) => `srv-${id}`} resultOf={() => null} /></I18nProvider>);
    expect(screen.getByText("Canary")).toBeTruthy();
    expect(screen.getByText("Group 1")).toBeTruthy();
    expect(screen.getByTestId("progress-halted").textContent).toContain("3 of 5 containers running");
    expect(screen.getByText("Not started (the run stopped)")).toBeTruthy();
  });

  it("a result the hub left out reads as not shown, never as failed", () => {
    const now = new Date().toISOString();
    const fleet: FleetJob = {
      id: "j", kind: "patch-apply", createdAt: now, finishedAt: now, total: 2, done: 2, failed: 0, skipped: [],
      items: [{ serverId: "a", state: "done", result: {} }, { serverId: "b", state: "done", withheld: true }],
    };
    const bulk = bulkOpAsJob({ id: "o", command: "env", tasks: [
      { id: "1", serverId: "a", status: "DONE", exitCode: 0, output: "x", finishedAt: now },
      { id: "2", serverId: "b", status: "DONE", exitCode: 0, output: null, finishedAt: now, withheld: true },
    ] }, now);
    for (const job of [fleet, bulk]) {
      const { unmount } = render(<I18nProvider><ProgressRun job={job} nameOf={(id) => `srv-${id}`} resultOf={(it) => (it.serverId === "a" ? { text: "Updated", tone: "ok" } : { text: "Failed", tone: "bad" })} /></I18nProvider>);
      expect(screen.getByText("Updated")).toBeTruthy();
      expect(screen.getByText(/^Result not shown/)).toBeTruthy();
      expect(screen.queryByText("Failed")).toBeNull();
      unmount();
    }
  });
});

describe("bulkOpAsJob", () => {
  it("ends a finished run at its last task's end, not at the moment it is read", () => {
    const job = bulkOpAsJob(
      { id: "o", command: "uptime", tasks: [
        { id: "1", serverId: "a", status: "DONE", exitCode: 0, output: null, finishedAt: "2026-01-01T00:00:05.000Z" },
        { id: "2", serverId: "b", status: "FAILED", exitCode: 1, output: null, finishedAt: "2026-01-01T00:00:09.000Z" },
      ] },
      "2026-01-01T00:00:00.000Z",
    );
    expect(job.finishedAt).toBe("2026-01-01T00:00:09.000Z");
  });
});

describe("useFleetJob", () => {
  const KEY = "tugra.fleetJob.t";
  const job: FleetJob = { id: "j1", kind: "t", createdAt: new Date().toISOString(), total: 1, done: 0, failed: 0, skipped: [], items: [{ serverId: "a", state: "running" }] };
  const follow = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
    return renderHook(() => useFleetJob("t"), { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });
  };
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.setItem(KEY, "j1");
  });

  it("keeps a run it cannot read for a while: a hub that restarts is not a run that is gone", async () => {
    const get = vi.spyOn(api, "getFleetJob").mockRejectedValue(Object.assign(new Error("bad gateway"), { status: 502 }));
    follow();
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(window.localStorage.getItem(KEY)).toBe("j1");
  });

  it("forgets a run the hub does not know", async () => {
    vi.spyOn(api, "getFleetJob").mockRejectedValue(Object.assign(new Error("job not found"), { status: 404 }));
    follow();
    await waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull());
  });

  it("brings the summary of a finished run back for a day, not longer", async () => {
    const get = vi.spyOn(api, "getFleetJob").mockResolvedValue({ ...job, finishedAt: new Date(Date.now() - 3600_000).toISOString() } as never);
    const recent = follow();
    await waitFor(() => expect(recent.result.current.job?.id).toBe("j1"));
    recent.unmount();
    get.mockResolvedValue({ ...job, finishedAt: new Date(Date.now() - 25 * 3600_000).toISOString() } as never);
    const old = follow();
    await waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull());
    expect(old.result.current.job).toBeNull();
  });

  it("works without a query client above it", () => {
    window.localStorage.clear();
    expect(renderHook(() => useFleetJob("t")).result.current.job).toBeNull();
  });
});
