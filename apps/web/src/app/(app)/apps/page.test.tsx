import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import type { Application } from "../../../lib/types";

const nav = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav, usePathname: () => "/apps", useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

import AppsPage from "./page";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const mk = (id: string, name: string, over: Partial<Application> = {}): Application =>
  ({ id, name, source: "IMAGE", image: "nginx", gitBranch: null, status: "RUNNING", teamId: "t1", tags: [], projectName: null, environmentName: null, containerHealth: { state: "healthy", checkType: "NONE", containers: 1 }, iconUpdatedAt: null, templateSlug: null, templateLogo: null, imageUpdate: null, ...over }) as unknown as Application;

function show() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <AppsPage />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const rowNames = () => screen.getAllByRole("link").map((a) => a.textContent).filter((x) => ["alpha", "bravo", "charlie"].includes(x ?? ""));

describe("apps list", () => {
  beforeEach(() => {
    vi.spyOn(api, "listApps").mockResolvedValue([
      mk("a", "charlie", { tags: ["prod"], status: "FAILED" }),
      mk("b", "alpha", { tags: ["prod", "api"] }),
      mk("c", "bravo", { tags: ["dev"] }),
    ]);
  });

  it("sorts by the clicked column and flips direction on a second click", async () => {
    show();
    await screen.findByText("alpha");
    expect(rowNames()).toEqual(["charlie", "alpha", "bravo"]); // API order until a sort is picked
    const nameBtn = screen.getByRole("button", { name: /^Name/ });
    fireEvent.click(nameBtn);
    expect(rowNames()).toEqual(["alpha", "bravo", "charlie"]);
    fireEvent.click(nameBtn);
    expect(rowNames()).toEqual(["charlie", "bravo", "alpha"]);
    fireEvent.click(screen.getByRole("button", { name: /^Status/ }));
    expect(rowNames()[0]).toBe("charlie"); // FAILED first
  });

  it("clicking a tag chip on a row filters the list to that tag, clicking again clears it", async () => {
    show();
    await screen.findByText("alpha");
    const row = screen.getByText("bravo").closest(".tg-row") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Filter by tag dev" }));
    expect(screen.queryByText("alpha")).toBeNull();
    expect(screen.queryByText("charlie")).toBeNull();
    expect(screen.getByText("bravo")).toBeTruthy();
    expect(nav.push).not.toHaveBeenCalled(); // the chip click must not navigate the row
    fireEvent.click(screen.getAllByRole("button", { name: "Filter by tag dev" })[0]);
    expect(screen.getByText("alpha")).toBeTruthy();
  });

  it("the marks of an import are no filter, and filtering by an own tag of that name leaves imported apps out", async () => {
    vi.spyOn(api, "listApps").mockResolvedValue([mk("a", "moved", { tags: ["imported", "coolify", "prod"] }), mk("b", "handmade", { tags: ["coolify"] })]);
    show();
    await screen.findByText("moved");
    expect(screen.queryByRole("button", { name: "imported" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Filter by tag coolify" }));
    expect(screen.getByText("handmade")).toBeTruthy();
    expect(screen.queryByText("moved")).toBeNull();
  });

  it("the app name is a real link (keyboard path into the app)", async () => {
    show();
    const link = (await screen.findByText("alpha")).closest("a") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/apps/b");
  });
});

describe("apps list: team context", () => {
  const twoTeams = [
    { id: "t1", name: "Acme", role: "OWNER" },
    { id: "t2", name: "Zed", role: "OWNER" },
  ];

  it("with several teams the list is grouped by team and each app carries its team badge", async () => {
    vi.spyOn(api, "listApps").mockResolvedValue([mk("a", "alpha", { teamId: "t2" }), mk("b", "bravo", { teamId: "t1" })]);
    vi.spyOn(api, "listTeams").mockResolvedValue(twoTeams as never);
    show();
    await screen.findByRole("button", { name: /Acme/ });
    expect(screen.getByRole("button", { name: /Zed/ })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Acme" })).toBeTruthy();
    // collapsing Acme hides bravo only
    fireEvent.click(screen.getByRole("button", { name: /Acme/ }));
    expect(screen.queryByText("bravo")).toBeNull();
    expect(screen.getByText("alpha")).toBeTruthy();
  });

  it("with one team there are no group headers", async () => {
    vi.spyOn(api, "listApps").mockResolvedValue([mk("a", "alpha"), mk("b", "bravo")]);
    vi.spyOn(api, "listTeams").mockResolvedValue([twoTeams[0]] as never);
    show();
    await screen.findByText("alpha");
    expect(screen.queryByRole("button", { name: /Acme/ })).toBeNull();
  });

  it("marks an app whose server is moving off Coolify, and no other", async () => {
    vi.spyOn(api, "listApps").mockResolvedValue([mk("a", "moving", { serverId: "s1" }), mk("b", "ours", { serverId: "s2" })]);
    vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Team", role: "OWNER" }] as never);
    vi.spyOn(api, "coolifyMoveStatus").mockResolvedValue({ servers: [{ serverId: "s1", takeover: "SWAPPED" }, { serverId: "s2", takeover: "none" }] } as never);
    const list = vi.spyOn(api, "listInPlace").mockResolvedValue([{ status: "SWAPPED", items: [{ itemRef: "1", name: "moving", appId: "a" }] }] as never);
    show();
    const sign = await screen.findByTestId("managed-by");
    expect(sign.textContent).toBe("Coolify → Tugra");
    expect(sign.closest(".tg-row")?.textContent).toContain("moving");
    expect(screen.getAllByTestId("managed-by")).toHaveLength(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith("s1");
  });
});
