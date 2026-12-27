import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import { TeamScopeProvider } from "../../../components/team-scope";
import type { Database } from "../../../lib/types";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/databases", useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

import DatabasesPage from "./page";

const db = (id: string, name: string, status: string, createdAt: string): Database =>
  ({ id, name, engine: "POSTGRES", version: "16", status, createdAt, teamId: "t1", projectId: null, projectName: null, environmentName: null, tags: [], canWrite: true, backupSupported: true, iconUpdatedAt: null }) as unknown as Database;

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(api, "listDatabases").mockResolvedValue([db("1", "zeta", "RUNNING", "2026-03-01T00:00:00Z"), db("2", "alpha", "FAILED", "2026-01-01T00:00:00Z")]);
  vi.spyOn(api, "listTeams").mockResolvedValue([]);
  vi.spyOn(api, "listRestoreTests").mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

const open = () =>
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><TeamScopeProvider><DatabasesPage /></TeamScopeProvider></I18nProvider></QueryClientProvider>);
const order = () => [...document.querySelectorAll('a[href^="/databases/"]')].map((a) => a.getAttribute("href"));

describe("databases list", () => {
  it("sorts by name, status and creation date, and remembers the choice in this browser", async () => {
    open();
    await screen.findByText("zeta");
    expect(order()).toEqual(["/databases/1", "/databases/2"]);
    fireEvent.click(screen.getByRole("button", { name: /^Name/ }));
    expect(order()).toEqual(["/databases/2", "/databases/1"]);
    fireEvent.click(screen.getByRole("button", { name: /^Created/ }));
    expect(order()).toEqual(["/databases/1", "/databases/2"]);
    fireEvent.click(screen.getByRole("button", { name: /^Name/ }));
    cleanup();
    open();
    await screen.findByText("zeta");
    expect(order()).toEqual(["/databases/2", "/databases/1"]);
  });

  it("offers a new database only to who may add one", async () => {
    vi.spyOn(api, "listDatabases").mockResolvedValue([]);
    open();
    // the header has one at once, the empty list its own once it was read
    await waitFor(() => expect(screen.getAllByRole("link", { name: "+ New Database" })).toHaveLength(2));
    cleanup();
    vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Core", role: "VIEWER", permissions: [] }]);
    open();
    expect(await screen.findByText(/Your role can view this but not change it/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "+ New Database" })).toBeNull();
  });

  it("names the status in words, like the applications list", async () => {
    open();
    await screen.findByText("zeta");
    expect(screen.queryByText("RUNNING")).toBeNull();
    expect(screen.getByText("Running")).toBeTruthy();
  });
});
