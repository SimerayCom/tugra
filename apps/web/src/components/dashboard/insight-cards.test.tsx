import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../i18n/provider";
import { api } from "../../lib/api";
import { CertsCard, DeploysCard } from "./insight-cards";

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

describe("CertsCard", () => {
  it("opens the check of the domain that has the problem", () => {
    const domain = { id: "d1", appId: "a1", appStatus: "RUNNING", teamId: "t1", name: "shop", domain: "shop.example.com", https: true, url: null, domainRedirect: null, securityHeaders: false, ssl: { state: "error" as const, daysRemaining: null, validTo: null, issuer: null } };
    render(<I18nProvider><CertsCard domains={[domain as never]} /></I18nProvider>);
    expect(screen.getByText("shop.example.com").closest("a")?.getAttribute("href")).toBe("/domains/a1?host=shop.example.com");
  });
});
