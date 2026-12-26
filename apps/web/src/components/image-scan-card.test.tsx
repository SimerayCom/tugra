import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import type { AppImageScan, ImageLibraries, ImageScanRow } from "../lib/image-scan";
import { AppImageScanCard, ImageScanFleetCard } from "./image-scan-card";
import { ToastProvider } from "./toast";

const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><ToastProvider>{ui}</ToastProvider></I18nProvider>
    </QueryClientProvider>,
  );
const libraries = (over: Partial<ImageLibraries> = {}): ImageLibraries => ({ status: "empty", count: 0, critical: 0, high: 0, medium: 0, low: 0, unknown: 0, fixable: 0, matchedAt: null, findings: [], updates: [], ...over });
const row = (over: Partial<ImageScanRow> = {}): ImageScanRow => ({
  container: "tugra_a", distro: "debian", release: "12", status: "ok", packageCount: 90, critical: 0, high: 0, medium: 0, low: 0, unknown: 0, fixable: 0, supportEnded: null, newerRelease: null,
  readAt: "2026-12-24T09:00:00Z", matchedAt: "2026-12-24T09:00:00Z", listStale: false, findings: [], libraries: libraries(), ...over,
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

  it("counts the libraries with the system packages and says what to update to what", async () => {
    const update = { kind: "npm" as const, critical: 0, high: 1, root: "/app", tool: false, major: false };
    vi.spyOn(api, "getAppImageScan").mockResolvedValue(
      view([row({ high: 1, fixable: 1, findings: [{ id: "CVE-2025-1001", severity: "high", score: 7, estimated: false, pkg: "zlib", version: "1.2", fixed: "1.3" }], libraries: libraries({
        status: "ok", count: 40, high: 2, critical: 1, fixable: 2,
        findings: [
          { id: "MAL-2025-7", severity: "critical", score: null, estimated: false, pkg: "worm", version: "1.0.0", fixed: null, kind: "npm", root: "/app", tool: false },
          { id: "CVE-2021-23337", severity: "high", score: 7.2, estimated: false, pkg: "lodash", version: "4.17.20", fixed: "4.17.21", kind: "npm", root: "/app", tool: false },
          { id: "GHSA-aaaa-bbbb-cccc", severity: "high", score: 7, estimated: false, pkg: "tar", version: "6.1.0", fixed: "7.0.0", kind: "npm", root: "/usr/local/lib", tool: true },
        ],
        updates: [{ ...update, pkg: "lodash", from: "4.17.20", to: "4.17.21", fixes: 1 }, { ...update, pkg: "tar", from: "6.1.0", to: "7.0.0", fixes: 1, major: true, tool: true }],
      }) })]),
    );
    const rebuild = vi.fn();
    wrap(<AppImageScanCard id="a" onRebuild={rebuild} />);
    expect(await screen.findByText("3 High")).toBeTruthy();
    expect(screen.getByText("4.17.20 → 4.17.21")).toBeTruthy();
    expect(screen.queryByText("6.1.0 → 7.0.0")).toBeNull(); // npm's own copy comes with the base image
    expect(screen.getByText(/1 package belongs to npm or pip/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Deploy with fresh images" }));
    expect(rebuild).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Show 4 issues" }));
    expect(screen.getByText("Harmful package: remove it")).toBeTruthy();
    expect(screen.getByRole("link", { name: "GHSA-aaaa-bbbb-cccc" }).getAttribute("href")).toBe("https://osv.dev/vulnerability/GHSA-aaaa-bbbb-cccc");
  });

  it("does not call an image clean while its libraries are not judged", async () => {
    vi.spyOn(api, "getAppImageScan").mockResolvedValue(view([row({ container: "a", libraries: libraries({ status: "pending" }) }), row({ container: "b", libraries: libraries({ status: "failed" }) })]));
    wrap(<AppImageScanCard id="a" />);
    expect(await screen.findByText("Could not be read")).toBeTruthy();
    expect(screen.queryByText("No known issues")).toBeNull();
  });

  it("says that an image has too many packages to be checked, not that it is clean", async () => {
    vi.spyOn(api, "getAppImageScan").mockResolvedValue(view([row({ libraries: libraries({ status: "too_many" }) })]));
    wrap(<AppImageScanCard id="a" />);
    expect(await screen.findByText(/more npm and Python packages than Tugra can read/)).toBeTruthy();
    expect(screen.queryByText("No known issues")).toBeNull();
  });

  it("an old list: its date is shown, and nothing found in it is not called clean", async () => {
    vi.spyOn(api, "getAppImageScan").mockResolvedValue(view([row({ listStale: true })]));
    wrap(<AppImageScanCard id="a" />);
    expect(await screen.findByText("No issues in an old list")).toBeTruthy();
    expect(screen.getByText(/newer issues are missing here/)).toBeTruthy();
    expect(screen.getByText(/^List of issues from/)).toBeTruthy();
    expect(screen.queryByText("No known issues")).toBeNull();
  });

  it("offers no rebuild to who may not deploy", async () => {
    vi.spyOn(api, "getAppImageScan").mockResolvedValue(view([row({ high: 1, fixable: 1 })]));
    wrap(<AppImageScanCard id="a" />);
    expect(await screen.findByText(/A newer base image brings it/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Deploy with fresh images" })).toBeNull();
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
    const base = { serverId: "s", images: 1, medium: 0, low: 0, unknown: 0, fixable: 0, supportEnded: false, listStale: false, readAt: "2026-12-24T09:00:00Z" };
    vi.spyOn(api, "getImageScanSummary").mockResolvedValue({ enabled: true, apps: [
      { ...base, appId: "1", name: "shop", status: "ok", critical: 2, high: 1 },
      { ...base, appId: "2", name: "blog", status: "ok", critical: 0, high: 0 },
      { ...base, appId: "3", name: "bot", status: "uncovered", critical: 0, high: 0 },
      { ...base, appId: "4", name: "old", status: "ok", critical: 0, high: 0, listStale: true },
    ] });
    wrap(<ImageScanFleetCard teamId={null} />);
    expect((await screen.findByRole("link", { name: "shop" })).getAttribute("href")).toBe("/apps/1");
    expect(screen.getByText("2 Critical")).toBeTruthy();
    expect(screen.queryByText("blog")).toBeNull();
    expect(screen.getByText("2 apps could not be fully checked")).toBeTruthy();
  });
});
