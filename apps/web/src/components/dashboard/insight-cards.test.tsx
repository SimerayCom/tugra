import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../i18n/provider";
import { api } from "../../lib/api";
import { CertsCard, DeploysCard, UpdatesCard } from "./insight-cards";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const row = (id: string, appName: string, status: string) => ({ id, appId: `a-${id}`, appName, status, createdAt: "2026-12-01T10:00:00Z", durationMs: null });

describe("DeploysCard", () => {
  it("shows a moving icon on a running or queued deployment only", async () => {
    vi.spyOn(api, "getDashboardInsights").mockResolvedValue({ deploys: [row("1", "building", "RUNNING"), row("2", "waiting", "QUEUED"), row("3", "done", "SUCCESS")] } as never);
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><DeploysCard teamId={null} /></I18nProvider></QueryClientProvider>);
    await screen.findByText("building");
    expect(screen.getAllByTestId("activity-spinner")).toHaveLength(2);
  });
});

describe("UpdatesCard", () => {
  const server = (id: string, name: string) => ({ id, name, status: "ONLINE", agentVersion: "1.0.0" }) as never;
  const show = () =>
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider><UpdatesCard servers={[server("s1", "alpha"), server("s2", "beta")]} /></I18nProvider>
      </QueryClientProvider>,
    );
  const job = (over: object) => ({ id: "j1", kind: "patch-check", createdAt: new Date().toISOString(), total: 2, done: 1, failed: 0, skipped: [], items: [{ serverId: "s1", state: "done", result: { serverId: "s1", online: true, updates: { count: 3 } } }, { serverId: "s2", state: "running" }], ...over }) as never;

  it("follows the check of the operating system updates server by server", async () => {
    localStorage.clear();
    vi.spyOn(api, "getInstanceVersion").mockResolvedValue({ current: "1.0.0" } as never);
    vi.spyOn(api, "startCheckUpdatesJob").mockResolvedValue(job({}));
    vi.spyOn(api, "getFleetJob").mockResolvedValue(job({}));
    show();
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect(await screen.findByText("1 of 2 done")).toBeTruthy();
    expect(screen.getByText("beta")).toBeTruthy();
    expect(api.startCheckUpdatesJob).toHaveBeenCalledWith(["s1", "s2"]);
  });

  it("reads the result of the last check from the finished run", async () => {
    localStorage.setItem("tugra.fleetJob.patch-check:dashboard", "j1");
    vi.spyOn(api, "getInstanceVersion").mockResolvedValue({ current: "1.0.0" } as never);
    vi.spyOn(api, "getFleetJob").mockResolvedValue(job({ done: 2, failed: 1, finishedAt: new Date().toISOString(), items: [{ serverId: "s1", state: "done", result: { serverId: "s1", online: true, updates: { count: 3 } } }, { serverId: "s2", state: "failed", result: { serverId: "s2", online: false } }] }));
    show();
    expect(await screen.findByText("1 server has OS updates waiting")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    localStorage.clear();
  });
});

describe("CertsCard", () => {
  it("opens the check of the domain that has the problem", () => {
    const domain = { id: "d1", appId: "a1", appStatus: "RUNNING", teamId: "t1", name: "shop", domain: "shop.example.com", https: true, url: null, domainRedirect: null, securityHeaders: false, ssl: { state: "error" as const, daysRemaining: null, validTo: null, issuer: null } };
    render(<I18nProvider><CertsCard domains={[domain as never]} /></I18nProvider>);
    expect(screen.getByText("shop.example.com").closest("a")?.getAttribute("href")).toBe("/domains/a1?host=shop.example.com");
  });
});
