import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../i18n/provider";
import { api, ApiError } from "../../../lib/api";
import type { TestRunView } from "../../../lib/types";
import TestRunsPage from "./page";
import TestRunPage from "./[id]/page";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "r1" }) }));
vi.mock("../../../components/team-scope", () => ({ useTeamScope: () => ({ teamId: "t1", setTeamId: vi.fn() }) }));
const toast = vi.fn();
vi.mock("../../../components/toast", () => ({ useToast: () => toast }));

const run = (over: Partial<TestRunView> = {}): TestRunView => ({
  id: "r1", teamId: "t1", profileId: "p1", profileName: "web unit", commit: "0123456789abcdef0123456789abcdef01234567", image: "ghcr.io/acme/tests@sha256:x", revisionMatch: null, state: "RUNNING", result: null, reason: null, waits: [], os: "linux", arch: null,
  priority: "gate", attempt: 1, exitCode: null, cancelRequested: false, requestedBy: "u1", serverId: "s1", serverName: "runner", cpuMilli: 1500, memMb: 2048, timeoutSec: 600, cpuSec: 12.5, memPeakMb: 300, cleanup: "pending", canCancel: true,
  createdAt: "2026-01-01T00:00:00Z", startedAt: "2026-01-01T00:00:10Z", endedAt: null, finishedAt: null, ...over,
});
const results = (over = {}) => ({ id: "r1", result: null, exitCode: null, output: "", command: ["pnpm", "test"], ...over });

const show = (page: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>{page}</I18nProvider>
    </QueryClientProvider>,
  );
beforeEach(() => {
  vi.spyOn(api, "getTestRunResults").mockResolvedValue(results());
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("test runs list", () => {
  it("shows each run with its verdict or why it waits, for the team in view", async () => {
    const list = vi.spyOn(api, "listTestRuns").mockResolvedValue({
      enabled: true, nextCursor: null,
      runs: [run({ state: "CLEANING", result: "FAILED", endedAt: "2026-01-01T00:01:40Z" }), run({ id: "r2", profileName: "api", state: "QUEUED", reason: "no_room", serverName: null, startedAt: null })],
    });
    show(<TestRunsPage />);
    expect((await screen.findByRole("link", { name: "web unit" })).getAttribute("href")).toBe("/test-runs/r1");
    expect(list).toHaveBeenCalledWith({ teamId: "t1", cursor: undefined });
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(screen.getByText("1 min 30 s")).toBeTruthy();
    expect(screen.getByText("Waiting")).toBeTruthy();
    expect(screen.getByText("Other runs hold the room. It starts when one ends.")).toBeTruthy();
    expect(screen.queryByText(/turned off/)).toBeNull();
  });
  it("says that test runs are off, and loads older pages", async () => {
    const list = vi.spyOn(api, "listTestRuns").mockResolvedValueOnce({ enabled: false, nextCursor: "r1", runs: [run({ state: "FINISHED", result: "PASSED" })] }).mockResolvedValue({ enabled: false, nextCursor: null, runs: [run({ id: "old", profileName: "older" })] });
    show(<TestRunsPage />);
    expect(await screen.findByText(/Test runs are turned off/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("older")).toBeTruthy();
    expect(list).toHaveBeenLastCalledWith({ teamId: "t1", cursor: "r1" });
  });
});

describe("one test run", () => {
  it("shows the verdict, what the image says of the commit, the cleanup and the output", async () => {
    vi.spyOn(api, "getTestRun").mockResolvedValue(run({ state: "FINISHED", result: "PASSED", cleanup: "verified", canCancel: false, exitCode: 0, endedAt: "2026-01-01T00:00:40Z" }));
    vi.spyOn(api, "getTestRunResults").mockResolvedValue(results({ result: "PASSED", exitCode: 0, output: "12 passed" }));
    show(<TestRunPage />);
    expect(await screen.findByText("12 passed")).toBeTruthy();
    expect(screen.getByText("Passed")).toBeTruthy();
    expect(screen.getByText("The image does not say which commit it was built from.")).toBeTruthy();
    expect(screen.getByText("Verified: nothing is left on the server")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel run" })).toBeNull();
  });
  it("says what it waited for and how long, also after it started", async () => {
    vi.spyOn(api, "getTestRun").mockResolvedValue(run({ arch: "arm64", waits: [{ reason: "no_room", seconds: 90 }, { reason: "offline", seconds: 5 }] }));
    show(<TestRunPage />);
    expect(await screen.findByText("Other runs to end: 1 min 30 s")).toBeTruthy();
    expect(screen.getByText("The server's agent to come back: 5 s")).toBeTruthy();
    expect(screen.getByText("Linux · arm64")).toBeTruthy();
  });
  it("a verdict with an unverified cleanup says both", async () => {
    vi.spyOn(api, "getTestRun").mockResolvedValue(run({ state: "CLEANING", result: "PASSED", cleanup: "unverified", canCancel: false }));
    show(<TestRunPage />);
    expect(await screen.findByText("Passed")).toBeTruthy();
    expect(screen.getByText(/Not verified: something may be left/)).toBeTruthy();
  });
  it("an image of another commit is named as such", async () => {
    vi.spyOn(api, "getTestRun").mockResolvedValue(run({ state: "FINISHED", result: "ERROR", reason: "revision_mismatch", revisionMatch: false, canCancel: false }));
    show(<TestRunPage />);
    expect(await screen.findByText("The image names another commit.")).toBeTruthy();
    expect(screen.queryByText(/does not say which commit/)).toBeNull();
  });
  it("cancels, and then only says that it is stopping", async () => {
    vi.spyOn(api, "getTestRun").mockResolvedValue(run());
    const cancel = vi.spyOn(api, "cancelTestRun").mockResolvedValue(run({ cancelRequested: true, canCancel: false }));
    show(<TestRunPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel run" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Stopping…" }) as HTMLButtonElement).disabled).toBe(true));
    expect(cancel).toHaveBeenCalledWith("r1");
  });
  it("without the permission the output is not shown, the rest is", async () => {
    vi.spyOn(api, "getTestRun").mockResolvedValue(run({ canCancel: false }));
    vi.spyOn(api, "getTestRunResults").mockRejectedValue(new ApiError(403, "insufficient permission for this team"));
    show(<TestRunPage />);
    expect(await screen.findByText("Reading the output needs the permission to deploy apps.")).toBeTruthy();
    expect(screen.getByText("Running")).toBeTruthy();
  });
});
