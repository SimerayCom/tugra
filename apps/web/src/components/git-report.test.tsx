import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import type { GitReportView } from "../lib/types";
import { GitReport } from "./git-report";

afterEach(cleanup);
beforeEach(() => void vi.restoreAllMocks());
const view = (over: Partial<GitReportView> = {}): GitReportView => ({ available: true, reason: null, enabled: false, kind: "github", provider: null, problem: null, permissionsUrl: null, ...over });
const show = (v: GitReportView, canWrite = true) => {
  vi.spyOn(api, "getGitReport").mockResolvedValue(v);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><I18nProvider><GitReport id="a1" canWrite={canWrite} /></I18nProvider></QueryClientProvider>);
};

describe("GitReport", () => {
  it("is off by default, says who sees the reports, and saves the switch", async () => {
    const set = vi.spyOn(api, "setGitReport").mockResolvedValue(view({ enabled: true }));
    show(view());
    const box = (await screen.findByRole("checkbox")) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByText(/Everybody who can see the repository/)).toBeTruthy();
    fireEvent.click(box);
    await waitFor(() => expect(box.checked).toBe(true));
    expect(set).toHaveBeenCalledWith("a1", { enabled: true });
  });

  it("asks what a server of one's own is, and choosing turns it on", async () => {
    const set = vi.spyOn(api, "setGitReport").mockResolvedValue(view({ enabled: true, kind: "gitlab", provider: "gitlab" }));
    show(view({ available: false, reason: "choose_provider", kind: null }));
    expect(((await screen.findByRole("checkbox")) as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/What the repository server is/), { target: { value: "gitlab" } });
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", { enabled: true, provider: "gitlab" }));
  });

  it("is hidden without a repository, and says what is missing without a credential", async () => {
    const { container } = show(view({ available: false, reason: "not_git" }));
    await waitFor(() => expect(api.getGitReport).toHaveBeenCalled());
    expect(container.textContent).toBe("");
    cleanup();
    show(view({ available: false, reason: "no_credential" }));
    expect(await screen.findByText(/A deploy key can only clone/)).toBeTruthy();
  });

  it.each(["no_permission", "not_found", "rate_limited", "refused", "unreachable"] as const)("has a text for %s; only a github.com address is linked", async (problem) => {
    show(view({ enabled: true, problem, permissionsUrl: problem === "refused" ? "https://evil.example/" : "https://github.com/settings/apps/x/permissions" }));
    expect((await screen.findByRole("status")).textContent).not.toContain("gitReportProblem");
    expect(screen.queryAllByRole("link")).toHaveLength(problem === "refused" ? 0 : 1);
  });

  it("cannot be changed by somebody who may not configure the app", async () => {
    show(view({ enabled: true }), false);
    expect(((await screen.findByRole("checkbox")) as HTMLInputElement).disabled).toBe(true);
  });
});
