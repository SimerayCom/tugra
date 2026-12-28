import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import type { Monitor, MonitorPoint } from "../lib/types";

vi.mock("next/navigation", () => ({ useParams: () => ({ id: "m1" }) }));

import MonitorDetailPage from "../app/(app)/monitors/[id]/page";
import { takesPoints } from "./monitor-points";

const point = (over: Partial<MonitorPoint>): MonitorPoint => ({ serverId: "s1", name: "fra-1", state: "up", reason: null, ms: 20, msg: "HTTP 200", checkedAt: null, ...over });
const monitor = (over: Partial<Monitor> = {}) =>
  ({ id: "m1", name: "Shop", type: "HTTP", target: "https://shop.example.com", status: "UP", canWrite: true, teamId: "t1", intervalSec: 30, retries: 0, timeoutMs: 10000, enabled: true, channelIds: [], points: [], ...over }) as unknown as Monitor;
const server = (id: string, name: string, capabilities: string[], teamId = "t1") => ({ id, name, capabilities, teamId });

beforeEach(() => {
  vi.spyOn(api, "getHeartbeats").mockResolvedValue([]);
  vi.spyOn(api, "getUptime").mockResolvedValue({ percent: 100, total: 1 });
  vi.spyOn(api, "listChannels").mockResolvedValue([]);
  vi.spyOn(api, "listServers").mockResolvedValue([server("s1", "fra-1", ["probe"]), server("s2", "hel-1", ["deploy"]), server("s3", "elsewhere", ["probe"], "t2")] as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const show = (m: Monitor) => {
  vi.spyOn(api, "getMonitor").mockResolvedValue(m);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <I18nProvider>
        <MonitorDetailPage />
      </I18nProvider>
    </QueryClientProvider>,
  );
};

describe("a monitor that is also checked from servers", () => {
  it("offers the team's servers that have the permission, and sends the choice", async () => {
    const update = vi.spyOn(api, "updateMonitor").mockResolvedValue(monitor());
    show(monitor());
    const box = await screen.findByRole("checkbox", { name: "fra-1" });
    expect(screen.getByRole("checkbox", { name: "hel-1" })).toBeDisabled();
    expect(screen.getByRole("link", { name: "Open server" })).toHaveAttribute("href", "/servers/s2");
    expect(screen.queryByText("elsewhere")).toBeNull();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith("m1", expect.objectContaining({ probeServerIds: ["s1"] })));
  });

  it("shows no choice to a member who may not see the servers", async () => {
    show(monitor({ points: null }));
    await screen.findByRole("button", { name: "Save" });
    expect(api.listServers).not.toHaveBeenCalled();
    expect(screen.queryByRole("checkbox", { name: "fra-1" })).toBeNull();
  });

  it("saving something else says nothing about the servers", async () => {
    const update = vi.spyOn(api, "updateMonitor").mockResolvedValue(monitor());
    show(monitor({ points: [point({})] }));
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0]![1]).not.toHaveProperty("probeServerIds");
  });

  it("shows what each saw; one that could not look is not shown as down", async () => {
    show(monitor({ points: [point({}), point({ serverId: "s2", name: "hel-1", state: "unknown", reason: "offline", msg: null })] }));
    expect(await screen.findByText("Not known")).toBeInTheDocument();
    expect(screen.getByText("the server is offline")).toBeInTheDocument();
    expect(screen.queryByText("Down")).toBeNull();
  });

  it("says in the panel's language why the hub refused them", async () => {
    vi.spyOn(api, "updateMonitor").mockRejectedValue(new ApiError(400, "raw", "points_target"));
    show(monitor());
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Servers check only public addresses/)).toBeInTheDocument();
  });

  it("does not offer them where they cannot help, or where the hub does not know them", async () => {
    expect(takesPoints(monitor({ type: "PING" }))).toBe(false);
    expect(takesPoints(monitor({ hasRequestOptions: true }))).toBe(false);
    expect(takesPoints(monitor({ method: "POST" }))).toBe(false);
    show(monitor({ points: undefined }));
    await screen.findByRole("button", { name: "Save" });
    expect(screen.queryByText("Also check from your servers")).toBeNull();
  });
});
