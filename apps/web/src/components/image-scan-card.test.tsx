import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import type { AppImageScan, ImageScanRow } from "../lib/image-scan";
import { AppImageScanCard, ImageScanFleetCard } from "./image-scan-card";
import { ToastProvider } from "./toast";

const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><ToastProvider>{ui}</ToastProvider></I18nProvider>
    </QueryClientProvider>,
  );
const row = (over: Partial<ImageScanRow> = {}): ImageScanRow => ({
  container: "tugra_a", distro: "debian", release: "12", status: "ok", packageCount: 90, critical: 0, high: 0, medium: 0, low: 0, unknown: 0, fixable: 0, supportEnded: null,
  readAt: "2026-12-24T09:00:00Z", matchedAt: "2026-12-24T09:00:00Z", findings: [], ...over,
});
const view = (images: ImageScanRow[], over: Partial<AppImageScan> = {}): AppImageScan => ({ enabled: true, canScan: true, images, ...over });

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("AppImageScanCard", () => {
  it("shows nothing while the scan is off", async () => {
    const get = vi.spyOn(api, "getAppImageScan").mockResolvedValue(view([], { enabled: false }));
    wrap(<AppImageScanCard id="a" />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.queryByText("Known vulnerabilities")).toBeNull();
  });

  it("counts by level, says what is fixable and lists the issues on request", async () => {
    vi.spyOn(api, "getAppImageScan").mockResolvedValue(
      view([row({ critical: 1, high: 1, fixable: 1, findings: [
        { id: "CVE-2025-1000", severity: "critical", score: 9.8, estimated: false, pkg: "openssl", version: "3.0.14-1", fixed: "3.0.15-1" },
        { id: "CVE-2025-1001", severity: "high", score: null, estimated: true, pkg: "zlib", version: "1.2", fixed: null },
      ] })]),
    );
    wrap(<AppImageScanCard id="a" />);
    expect(await screen.findByText("1 Critical")).toBeTruthy();
    expect(screen.getByText(/1 of 2 are fixed/)).toBeTruthy();
    expect(screen.queryByText("CVE-2025-1000")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 2 issues" }));
    expect(screen.getByRole("link", { name: "CVE-2025-1000" }).getAttribute("href")).toBe("https://nvd.nist.gov/vuln/detail/CVE-2025-1000");
    expect(screen.getByText("No fix yet")).toBeTruthy();
    expect(screen.getByText(/High \(estimated\)/)).toBeTruthy();
  });

  it("does not call an image clean that could not be judged", async () => {
    vi.spyOn(api, "getAppImageScan").mockResolvedValue(view([row({ container: "a", status: "uncovered", distro: "ubuntu", release: "24.04" }), row({ container: "b", status: "failed", distro: "" })]));
    wrap(<AppImageScanCard id="a" />);
    expect(await screen.findByText("Not checked")).toBeTruthy();
    expect(screen.getByText("Could not be read")).toBeTruthy();
    expect(screen.queryByText("No known issues")).toBeNull();
  });

  it("offers a new scan only to who may start one", async () => {
    vi.spyOn(api, "getAppImageScan").mockResolvedValue(view([row()], { canScan: false }));
    wrap(<AppImageScanCard id="a" />);
    expect(await screen.findByText("No known issues")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Scan now" })).toBeNull();
  });
});

describe("ImageScanFleetCard", () => {
  it("lists the apps with serious issues and says how many could not be checked", async () => {
    const base = { serverId: "s", images: 1, medium: 0, low: 0, unknown: 0, fixable: 0, supportEnded: false, readAt: "2026-12-24T09:00:00Z" };
    vi.spyOn(api, "getImageScanSummary").mockResolvedValue({ enabled: true, apps: [
      { ...base, appId: "1", name: "shop", status: "ok", critical: 2, high: 1 },
      { ...base, appId: "2", name: "blog", status: "ok", critical: 0, high: 0 },
      { ...base, appId: "3", name: "bot", status: "uncovered", critical: 0, high: 0 },
    ] });
    wrap(<ImageScanFleetCard teamId={null} />);
    expect((await screen.findByRole("link", { name: "shop" })).getAttribute("href")).toBe("/apps/1");
    expect(screen.getByText("2 Critical")).toBeTruthy();
    expect(screen.queryByText("blog")).toBeNull();
    expect(screen.getByText("1 apps could not be fully checked")).toBeTruthy();
  });
});
