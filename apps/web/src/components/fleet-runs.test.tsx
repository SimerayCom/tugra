import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import { FleetRuns } from "./fleet-runs";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <FleetRuns />
      </I18nProvider>
    </QueryClientProvider>,
  );

describe("FleetRuns", () => {
  it("lists the caller's runs and opens one into its live view", async () => {
    const summary = { id: "j1", kind: "patch-apply", createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), total: 1, done: 1, failed: 0 };
    vi.spyOn(api, "listFleetJobs").mockResolvedValue([summary]);
    vi.spyOn(api, "getFleetJob").mockResolvedValue({ ...summary, skipped: [], items: [{ serverId: "s1", state: "done" }] });
    vi.spyOn(api, "listServers").mockResolvedValue([{ id: "s1", name: "edge-a" }] as never);
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Show run: Install OS updates" }));
    expect(await screen.findByText("edge-a")).toBeTruthy();
    expect(api.getFleetJob).toHaveBeenCalledWith("j1");
  });
});
