import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { FleetAlertsPanel, downMonitors } from "./fleet-alerts-panel";
import { api } from "../lib/api";
import type { Monitor } from "../lib/types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const mon = (o: Partial<Monitor>): Monitor => ({ id: "m", name: "m", type: "HTTP", target: "https://x.example.com", status: "UP", enabled: true, teamId: "t1", ...o }) as Monitor;
const show = (teamId: string | null) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <FleetAlertsPanel teamId={teamId} />
      </I18nProvider>
    </QueryClientProvider>,
  );

describe("FleetAlertsPanel", () => {
  it("lists what is down right now, linked to each monitor, in the scoped team only", async () => {
    vi.spyOn(api, "listMonitors").mockResolvedValue([
      mon({ id: "a", name: "shop", status: "DOWN", target: "https://shop.example.com" }),
      mon({ id: "b", name: "api", status: "UP" }),
      mon({ id: "c", name: "paused", status: "DOWN", enabled: false }),
      mon({ id: "d", name: "other team", status: "DOWN", teamId: "t2" }),
    ]);
    show("t1");
    const panel = await screen.findByTestId("fleet-alerts");
    expect(within(panel).getByText("Down now: 1")).toBeTruthy();
    expect(within(panel).getByRole("link", { name: "shop" }).getAttribute("href")).toBe("/monitors/a");
    expect(panel.textContent).not.toContain("other team");
    expect(panel.textContent).not.toContain("paused");
  });

  it("shows nothing when nothing is down; every team counts when the page is not scoped", async () => {
    expect(downMonitors([mon({ status: "UP" }), mon({ status: "PENDING" })], null)).toEqual([]);
    expect(downMonitors([mon({ id: "x", name: "b", status: "DOWN", teamId: "t2" }), mon({ id: "y", name: "a", status: "DOWN" })], null).map((m) => m.name)).toEqual(["a", "b"]);
    vi.spyOn(api, "listMonitors").mockResolvedValue([mon({ status: "UP" })]);
    show(null);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("fleet-alerts")).toBeNull();
  });
});
