import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import type { EnvIntegrityApp, EnvIntegrityCampaignReport, EnvIntegrityReport } from "@tugra/shared";
import { I18nProvider } from "../../i18n/provider";
import { ToastProvider } from "../toast";
import { api, ApiError } from "../../lib/api";
import { EnvIntegrityFleet, EnvIntegrityPanel } from "./env-integrity";

afterEach(cleanup);
let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.restoreAllMocks();
});

const app = (o: Partial<EnvIntegrityApp> = {}): EnvIntegrityApp => ({ itemRef: "app:s1:api", name: "yeni-api", appId: "a1", state: "differs", keys: [], ...o });
const report = (apps: EnvIntegrityApp[], o: Partial<EnvIntegrityReport> = {}): EnvIntegrityReport => ({
  serverId: "srv1",
  serverName: "edge-box",
  takeoverId: "tk1",
  readAt: "2026-11-30T10:00:00Z",
  apps,
  foreign: apps.reduce((n, a) => n + a.keys.filter((k) => k.class === "foreign").length, 0),
  other: apps.reduce((n, a) => n + a.keys.filter((k) => k.class === "other").length, 0),
  empty: apps.reduce((n, a) => n + a.keys.filter((k) => k.class === "empty").length, 0),
  unreadable: apps.filter((a) => a.state === "unreadable").length,
  ...o,
});
const wrap = (ui: React.ReactNode) => (
  <QueryClientProvider client={qc}>
    <I18nProvider>
      <ToastProvider>{ui}</ToastProvider>
    </I18nProvider>
  </QueryClientProvider>
);

const BAD = app({ keys: [{ name: "DATABASE_URL", class: "foreign" }, { name: "REDIS_URL", class: "foreign" }, { name: "PORT", class: "carried_missing" }] });

describe("EnvIntegrityPanel", () => {
  it("reads nothing until asked, then shows names with a class each, and no value", async () => {
    const read = vi.spyOn(api, "envIntegrityServer").mockResolvedValue(report([BAD, app({ itemRef: "app:s1:ok", name: "web", state: "ok" })]));
    render(wrap(<EnvIntegrityPanel serverId="srv1" />));
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Check environment values" }));
    const row = await screen.findByTestId("env-integrity-app");
    expect(read).toHaveBeenCalledWith("srv1");
    expect(within(row).getByText("DATABASE_URL")).toBeTruthy();
    expect(within(row).getAllByText("Belongs to another project")).toHaveLength(2);
    expect(within(row).getByText("Missing here, carried from Coolify")).toBeTruthy();
    // a clean app is not listed
    expect(screen.getAllByTestId("env-integrity-app")).toHaveLength(1);
    expect(screen.getByTestId("env-integrity-summary").textContent).toMatch(/2 belong to another project/);
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
  });

  it("an app with a foreign key offers Repair; after it the app's own check replaces the row and the counts follow", async () => {
    vi.spyOn(api, "envIntegrityServer").mockResolvedValue(report([BAD]));
    const fix = vi.spyOn(api, "repairEnvInPlace").mockResolvedValue({ itemRef: "app:s1:api", name: "yeni-api", repaired: ["DATABASE_URL", "REDIS_URL"], after: app({ keys: [{ name: "DATABASE_URL", class: "expected" }, { name: "REDIS_URL", class: "expected" }] }) });
    render(wrap(<EnvIntegrityPanel serverId="srv1" />));
    fireEvent.click(screen.getByRole("button", { name: "Check environment values" }));
    fireEvent.click(await screen.findByRole("button", { name: "Repair yeni-api" }));
    await waitFor(() => expect(fix).toHaveBeenCalledWith("tk1", "app:s1:api"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Repair yeni-api" })).toBeNull());
    expect(screen.getAllByText("Points at the app's own Tugra resource")).toHaveLength(2);
    expect(screen.getByTestId("env-integrity-summary").textContent).toMatch(/0 belong to another project/);
  });

  it("an empty value is listed with its own badge and counted in the summary, with no repair to offer", async () => {
    vi.spyOn(api, "envIntegrityServer").mockResolvedValue(report([app({ keys: [{ name: "WEB_AUTH_SHARED_SECRET", class: "empty" }] })]));
    render(wrap(<EnvIntegrityPanel serverId="srv1" />));
    fireEvent.click(screen.getByRole("button", { name: "Check environment values" }));
    const row = await screen.findByTestId("env-integrity-app");
    expect(within(row).getByText("WEB_AUTH_SHARED_SECRET")).toBeTruthy();
    expect(within(row).getByText("Empty value")).toBeTruthy();
    expect(screen.getByTestId("env-integrity-summary").textContent).toMatch(/1 are empty/);
    expect(within(row).queryByRole("button", { name: /Repair/ })).toBeNull();
  });

  it("a repair the hub refuses says why in words, not a code", async () => {
    vi.spyOn(api, "envIntegrityServer").mockResolvedValue(report([BAD]));
    vi.spyOn(api, "repairEnvInPlace").mockRejectedValue(new ApiError(422, "takeover_env_repair_failed", "takeover_env_repair_failed"));
    render(wrap(<EnvIntegrityPanel serverId="srv1" />));
    fireEvent.click(screen.getByRole("button", { name: "Check environment values" }));
    fireEvent.click(await screen.findByRole("button", { name: "Repair yeni-api" }));
    expect(await screen.findByText(/could not be set back to the values of the app's own Coolify container/)).toBeTruthy();
    expect(screen.queryByText("takeover_env_repair_failed")).toBeNull();
  });

  it("an app that could not be read is said so and offers no repair; a server with nothing planned says there is nothing to compare", async () => {
    const read = vi.spyOn(api, "envIntegrityServer");
    read.mockResolvedValueOnce(report([app({ state: "unreadable" })]));
    render(wrap(<EnvIntegrityPanel serverId="srv1" />));
    fireEvent.click(screen.getByRole("button", { name: "Check environment values" }));
    expect(await screen.findByText(/Could not be read\. Check that the app's container runs/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Repair/ })).toBeNull();
    read.mockResolvedValueOnce(report([], { none: true, takeoverId: null }));
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect((await screen.findByTestId("env-integrity-none")).textContent).toMatch(/Nothing is planned on edge-box yet/);
  });
});

describe("EnvIntegrityFleet", () => {
  it("checks every in-place server of the campaign and keeps each server's name with its apps", async () => {
    const r: EnvIntegrityCampaignReport = { campaignId: "c1", servers: [report([BAD]), report([], { serverId: "srv2", serverName: "second-box", takeoverId: "tk2" })], foreign: 2, other: 0, empty: 0, unreadable: 0 };
    const read = vi.spyOn(api, "envIntegrityCampaign").mockResolvedValue(r);
    render(wrap(<EnvIntegrityFleet campaignId="c1" />));
    fireEvent.click(screen.getByRole("button", { name: "Check every server of this campaign" }));
    expect(await screen.findAllByTestId("env-integrity-server")).toHaveLength(2);
    expect(read).toHaveBeenCalledWith("c1");
    expect(screen.getByText("edge-box")).toBeTruthy();
    expect(screen.getByText("second-box")).toBeTruthy();
    expect(screen.getByText("This server has no imported app to compare.")).toBeTruthy();
  });
});
