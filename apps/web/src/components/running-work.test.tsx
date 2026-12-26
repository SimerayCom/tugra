import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import type { FleetJobSummary } from "../lib/types";
import { RunningWork } from "./running-work";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const run = (over: Partial<FleetJobSummary>): FleetJobSummary => ({ id: "j1", kind: "server-scan", createdAt: "2026-01-01T00:00:00.000Z", total: 5, done: 2, failed: 0, ...over });
const show = (jobs: FleetJobSummary[]) => {
  const list = vi.spyOn(api, "listFleetJobs").mockResolvedValue(jobs);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <RunningWork />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return list;
};

describe("RunningWork", () => {
  it("names what still runs, how far it is and where to follow it", async () => {
    show([run({ failed: 1 }), run({ id: "j2", kind: "cleanup" }), run({ id: "j3", finishedAt: "2026-01-01T00:01:00.000Z" })]);
    expect(await screen.findByText("Scan servers")).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("2");
    expect(screen.getByText("and 1 more")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open" }).getAttribute("href")).toBe("/audit#runs");
  });

  it("shows nothing when every run has ended", async () => {
    const list = show([run({ finishedAt: "2026-01-01T00:01:00.000Z" })]);
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(screen.queryByTestId("running-work")).toBeNull();
  });
});
