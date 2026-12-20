import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { PendingChangesBadge } from "./pending-changes-badge";
import { api } from "../lib/api";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const show = (running = true) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <PendingChangesBadge id="a1" running={running} />
      </I18nProvider>
    </QueryClientProvider>,
  );

describe("PendingChangesBadge", () => {
  it("says the settings are not deployed yet when the hub finds them changed", async () => {
    vi.spyOn(api, "getAppPendingChanges").mockResolvedValue({ state: "changed" });
    show();
    expect((await screen.findByTestId("pending-changes")).textContent).toBe("Not deployed yet");
    expect(screen.getByTestId("pending-changes").getAttribute("title")).toMatch(/Deploy to apply/);
  });

  it("shows nothing when they are the same or cannot be told, and does not ask for an app that is not running", async () => {
    const spy = vi.spyOn(api, "getAppPendingChanges").mockResolvedValue({ state: "unknown" });
    show();
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    expect(screen.queryByTestId("pending-changes")).toBeNull();
    cleanup();
    spy.mockClear();
    spy.mockResolvedValue({ state: "same" });
    show(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("pending-changes")).toBeNull();
  });
});
