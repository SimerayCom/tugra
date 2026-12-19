import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import React from "react";
import { I18nProvider } from "../../i18n/provider";
import { PlacementFields } from "./launch-placement";

afterEach(cleanup);

const rows = [
  { ref: "s1", name: "edge-box", apps: 2, databases: 0, services: 0, volumes: 0 },
  { ref: "s2", name: "db-box", apps: 0, databases: 1, services: 0, volumes: 1 },
];
const servers = [{ id: "t1", name: "tugra-a" }, { id: "t2", name: "tugra-b" }];
const apps: Record<string, Array<{ itemRef: string; name: string; proposed: Record<string, unknown> }>> = {
  s1: [
    { itemRef: "app:s1:a", name: "shop", proposed: { domain: "shop.example.com" } },
    { itemRef: "app:s1:b", name: "blog", proposed: { domain: "blog.example.com" } },
  ],
};

describe("PlacementFields: the apps under each source server", () => {
  it("lists each server's apps with their domain, and nothing under a server without apps", () => {
    render(
      <I18nProvider>
        <PlacementFields rows={rows} servers={servers} defaultId="t1" value={{ s1: "t1", s2: "t2" }} onChange={() => undefined} invalid={false} appsOf={(ref) => apps[ref] ?? []} />
      </I18nProvider>,
    );
    const lists = screen.getAllByTestId("plan-app-rows");
    expect(lists).toHaveLength(1);
    const names = within(lists[0]).getAllByTestId("plan-app-row").map((r) => r.textContent);
    expect(names).toEqual(["shopshop.example.com", "blogblog.example.com"]);
  });

  it("shows no app list while placement is off", () => {
    render(
      <I18nProvider>
        <PlacementFields rows={rows} servers={servers} defaultId="t1" value={null} onChange={() => undefined} invalid={false} appsOf={(ref) => apps[ref] ?? []} />
      </I18nProvider>,
    );
    expect(screen.queryByTestId("plan-app-rows")).toBeNull();
  });
});
