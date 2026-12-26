import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import type { ServerView } from "../lib/types";

const stubs = vi.hoisted(() => ({ fns: {} as Record<string, (...a: unknown[]) => unknown> }));
vi.mock("../lib/api", () => ({ api: new Proxy({}, { get: (_t, k: string) => stubs.fns[k] ?? (() => new Promise(() => {})) }) }));

import { DiskMemoryCard } from "./disk-memory-card";

const GB = 1 << 30;
const NOW = Date.UTC(2026, 11, 26, 12);
const row = { totalCount: 1, active: 1, size: "4GB", reclaimable: "1GB" };
const sample = (diskPct: number, o: object = {}) => ({ ts: NOW - 5000, cpu: 1, memUsed: 2 * GB, memTotal: 8 * GB, diskUsed: diskPct * GB, diskTotal: 100 * GB, swapUsed: 0, swapTotal: 0, ...o });
const monitor = (o: object = {}) => ({ id: "m1", serverId: "s1", metric: "DISK", auto: true, warnPct: 80, thresholdPct: 90, channelIds: ["c1"], enabled: true, canWrite: true, teamId: "t1", ...o });
const server = (o: object = {}) => ({ id: "s1", name: "box", teamId: "t1", status: "ONLINE", canWrite: true, canOps: true, cleanupEnabled: true, cleanupVolumes: false, buildMemoryLimitMb: null, ...o }) as unknown as ServerView;

const mount = (o: object = {}) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <DiskMemoryCard server={server(o)} nowMs={NOW} />
      </I18nProvider>
    </QueryClientProvider>,
  );
/** The gold buttons on screen. */
const primaries = () => screen.getAllByRole("button").filter((b) => b.style.background === "var(--c-a)").map((b) => b.textContent);

beforeEach(() => {
  stubs.fns = {
    getMetrics: async () => [sample(50)],
    diskUsage: async () => ({ images: row, containers: row, volumes: row, buildCache: row, logsBytes: 3 * GB }),
    getDashboardInsights: async () => ({ diskForecast: [{ serverId: "s1", growthBytesPerDay: GB, daysToFull: 41.2 }] }),
    listMonitors: async () => [monitor()],
    listChannels: async () => [{ id: "c1", name: "Ops mail", teamId: "t1" }, { id: "c9", name: "Other team", teamId: "t2" }],
    getServerEvents: async () => [],
    cleanupState: async () => ({ askFirst: false, waiting: null }),
  };
});
afterEach(cleanup);

describe("DiskMemoryCard", () => {
  it("shows what is used, what takes it and when it is full; Save is the one main button", async () => {
    mount();
    expect(await screen.findByText("Full in about 41 days at this pace")).toBeInTheDocument();
    expect(screen.getByTestId("disk-level")).toHaveTextContent("Enough room");
    expect(screen.getByText("50.0 GB used, 50.0 GB free")).toBeInTheDocument();
    expect(await screen.findByText("3.0 GB")).toBeInTheDocument(); // logs
    expect(screen.queryByText("Other team")).toBeNull();
    await waitFor(() => expect(screen.getByLabelText("Warn me at (%)")).toHaveValue(80));
    expect(primaries()).toEqual(["Save"]);
  });

  it("past the warning level the cleanup is the main button, and with its list open only the list's own button is", async () => {
    stubs.fns.getMetrics = async () => [sample(84)];
    stubs.fns.cleanupPreview = async () => ({ items: [{ kind: "buildCache", count: null, bytes: GB }], totalBytes: GB, cacheKeepGb: 10, journalKeepMb: 500, preparedAt: new Date(NOW).toISOString() });
    mount();
    expect(await screen.findByTestId("disk-level")).toHaveTextContent("Filling up");
    await waitFor(() => expect(primaries()).toEqual(["Clean up now"]));
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    await screen.findByRole("button", { name: "Remove and free space" });
    await waitFor(() => expect(primaries()).toEqual(["Remove and free space"]));
  });

  it("what is not measured is said, never shown as nothing", async () => {
    stubs.fns.getMetrics = async () => [sample(50, { swapUsed: undefined, swapTotal: undefined })];
    stubs.fns.diskUsage = async () => ({ images: row, containers: row, volumes: row, buildCache: row, logsBytes: null });
    stubs.fns.getDashboardInsights = async () => ({ diskForecast: [{ serverId: "s1", growthBytesPerDay: null, daysToFull: null }] });
    mount();
    expect(await screen.findByText("Not measured")).toBeInTheDocument();
    expect(screen.getByText("Update the agent to see this.")).toBeInTheDocument();
    expect(await screen.findByText("Forecast appears after a few days of readings.")).toBeInTheDocument();
  });

  it("with the agent away it shows the last readings with their time, no level, and asks the server nothing", async () => {
    const usage = vi.fn();
    stubs.fns.diskUsage = usage;
    stubs.fns.getMetrics = async () => [sample(95, { ts: NOW - 3_600_000 })];
    mount({ status: "OFFLINE" });
    expect(await screen.findByText(/^The agent is offline\. These are the last readings, from /)).toBeInTheDocument();
    expect(screen.queryByTestId("disk-level")).toBeNull();
    expect(usage).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Clean up now" })).toBeDisabled();
  });

  it("saves the levels, the channels and the build limit, each where it belongs", async () => {
    const update = vi.fn(async () => ({}));
    const limit = vi.fn(async () => ({ ok: true }));
    Object.assign(stubs.fns, { updateMonitor: update, setServerBuildMemory: limit });
    mount();
    const warn = await screen.findByLabelText("Warn me at (%)");
    await waitFor(() => expect(warn).toBeEnabled());
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.change(warn, { target: { value: "95" } });
    expect(screen.getByText("The warning must come before the critical level.")).toBeInTheDocument();
    expect(save).toBeDisabled();
    fireEvent.change(warn, { target: { value: "70" } });
    fireEvent.click(screen.getByLabelText("Ops mail"));
    expect(screen.getByTestId("nobody-told")).toHaveTextContent("No channel is chosen, so nobody is told.");
    fireEvent.click(save);
    await waitFor(() => expect(update).toHaveBeenCalledWith("m1", { warnPct: 70, thresholdPct: 90, channelIds: [] }));
    expect(limit).not.toHaveBeenCalled();
    fireEvent.change(warn, { target: { value: "80" } });
    fireEvent.click(screen.getByLabelText("Ops mail"));
    fireEvent.change(screen.getByLabelText("Build memory limit"), { target: { value: "fixed" } });
    fireEvent.change(screen.getByLabelText("Limit (GB)"), { target: { value: "2" } });
    fireEvent.click(save);
    await waitFor(() => expect(limit).toHaveBeenCalledWith("s1", 2048));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("saves only what was changed: new levels leave the channels alone", async () => {
    const update = vi.fn(async () => ({}));
    stubs.fns.updateMonitor = update;
    mount();
    const warn = await screen.findByLabelText("Warn me at (%)");
    await waitFor(() => expect(warn).toBeEnabled());
    fireEvent.change(warn, { target: { value: "75" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith("m1", { warnPct: 75, thresholdPct: 90 }));
  });

  it("setting only the build limit starts no monitor nobody asked for", async () => {
    const create = vi.fn(async () => ({}));
    const limit = vi.fn(async () => ({ ok: true }));
    Object.assign(stubs.fns, { listMonitors: async () => [], createMonitor: create, setServerBuildMemory: limit });
    mount();
    await screen.findByText("Nothing watches this server's disk yet. Save to start.");
    fireEvent.change(screen.getByLabelText("Build memory limit"), { target: { value: "fixed" } });
    fireEvent.change(screen.getByLabelText("Limit (GB)"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(limit).toHaveBeenCalledWith("s1", 2048));
    expect(create).not.toHaveBeenCalled();
  });

  it("a server with no disk monitor gets one on save", async () => {
    const create = vi.fn(async () => ({}));
    Object.assign(stubs.fns, { listMonitors: async () => [], createMonitor: create });
    mount();
    expect(await screen.findByText("Nothing watches this server's disk yet. Save to start.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(create).toHaveBeenCalledWith({ name: "box", type: "METRIC", metric: "DISK", serverId: "s1", teamId: "t1", warnPct: 80, thresholdPct: 90, channelIds: [] }));
  });

  it("someone who may only look sees the numbers and no button", async () => {
    stubs.fns.listMonitors = async () => [monitor({ canWrite: false })];
    mount({ canWrite: false, canOps: false });
    expect(await screen.findByText("Your role can view this but not change it. Ask a team owner.")).toBeInTheDocument();
    await screen.findByTestId("disk-level");
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(screen.getByLabelText("Warn me at (%)")).toBeDisabled();
    expect(screen.getByLabelText("Build memory limit")).toBeDisabled();
  });

  it("lists what ran out, with a link to the deploy, and says when the cause is only likely", async () => {
    stubs.fns.getServerEvents = async () => [
      { kind: "deploy", at: new Date(NOW).toISOString(), appId: "a1", appName: "Shop", deploymentId: "d1", shortage: "memory", proven: true },
      { kind: "deploy", at: new Date(NOW).toISOString(), appId: "a1", appName: "Shop", deploymentId: "d2", shortage: "disk", proven: false },
      { kind: "cleanup", at: new Date(NOW).toISOString(), ok: true, reclaimed: "2.1GB" },
    ];
    mount();
    const list = await screen.findByRole("region", { name: "Recent events" });
    expect(within(list).getByRole("link", { name: "Deploy of Shop ran out of memory" })).toHaveAttribute("href", "/apps/a1/deployments/d1");
    expect(within(list).getByRole("link", { name: "Deploy of Shop probably ran out of disk space" })).toBeInTheDocument();
    expect(list).toHaveTextContent("Cleanup freed 2.1GB");
  });
});
