import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../../../../i18n/provider";
import { api } from "../../../../lib/api";
import type { ArchivedDeployment } from "../../../../lib/types";
import { ArchivedDeployments } from "./app-detail-tabs";

const row = (i: number, over: Partial<ArchivedDeployment> = {}): ArchivedDeployment => ({ id: `a${i}`, source: "coolify", status: "finished", commitSha: "0123456789abcdef", commitMessage: `change ${i}`, trigger: "webhook", pullRequest: null, startedAt: "2026-10-01T10:00:00Z", finishedAt: null, ...over });
const show = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><ArchivedDeployments appId="app1" /></I18nProvider>
    </QueryClientProvider>,
  );

afterEach(() => { vi.restoreAllMocks(); cleanup(); });

describe("the deployments the app had before the move", () => {
  it("lists them read-only with who and what, a page at a time", async () => {
    vi.spyOn(api, "getArchivedDeployments").mockResolvedValue(Array.from({ length: 25 }, (_, i) => row(i, i === 0 ? { trigger: "rollback", pullRequest: 12 } : {})));
    show();
    expect(await screen.findByText("Before the move (Coolify)")).toBeTruthy();
    expect(screen.getByText(/25 deployments from Coolify, kept read-only/)).toBeTruthy();
    expect(screen.getByText("Rollback")).toBeTruthy();
    expect(screen.getByText("PR #12")).toBeTruthy();
    expect(screen.getAllByText("0123456")).toHaveLength(20);
    fireEvent.click(screen.getByRole("button", { name: "Show 5 more" }));
    expect(screen.getAllByText("0123456")).toHaveLength(25);
  });

  it("says nothing for an app without a history", async () => {
    vi.spyOn(api, "getArchivedDeployments").mockResolvedValue([]);
    show();
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByTestId("archived-deployments")).toBeNull();
  });
});
