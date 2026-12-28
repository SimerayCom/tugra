import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import type { VariableAge } from "../lib/types";
import { VariableRotation } from "./variable-rotation";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const item = (o: Partial<VariableAge>): VariableAge => ({ scope: "app", id: "a", name: "web", projectName: "shop", key: "KEY", writeOnly: false, valueChangedAt: null, lastReadAt: null, ...o });
function show(items: VariableAge[], unread: string[] = []) {
  vi.spyOn(api, "getVariableRotation").mockResolvedValue({ items, unread });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><VariableRotation teamId="t1" /></I18nProvider>
    </QueryClientProvider>,
  );
}

describe("VariableRotation", () => {
  it("says where each variable is and does not pretend to know an age", async () => {
    show([item({ key: "OLD" }), item({ key: "SHARED", scope: "environment", id: "e", name: "prod", writeOnly: true })]);
    await screen.findByText("OLD");
    expect(screen.getByText("shop / prod")).toBeTruthy();
    expect(screen.getAllByText("Before this was recorded")).toHaveLength(2);
    expect(screen.getAllByText("No read recorded")).toHaveLength(2);
    expect(screen.getByText("Write-only")).toBeTruthy();
  });

  it("shows the first twenty until asked for all", async () => {
    show(Array.from({ length: 25 }, (_, i) => item({ key: `K${i}` })));
    await screen.findByText("K0");
    expect(screen.queryByText("K24")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all 25 variables" }));
    expect(screen.getByText("K24")).toBeTruthy();
  });

  it("names the apps that could not be read", async () => {
    show([], ["broken-app"]);
    expect((await screen.findByRole("alert")).textContent).toContain("broken-app");
  });
});
