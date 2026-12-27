import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../i18n/provider";
import { api, ApiError } from "../../../lib/api";
import en from "../../../i18n/locales/en/testRuns.json";
import type { TestProfileView, TestRunView } from "../../../lib/types";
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
  vi.spyOn(api, "listTestProfiles").mockResolvedValue([]);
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

describe("a split run", () => {
  const at = (shard: number, over = {}) => ({ shard, attempt: 1, serverId: "s1", acquiredAt: "2026-01-01T00:00:00Z", releasedAt: "2026-01-01T00:01:30Z", ...over });
  beforeEach(() => {
    vi.spyOn(api, "listServers").mockResolvedValue([{ id: "s1", name: "runner one" }, { id: "s2", name: "runner two" }] as Awaited<ReturnType<typeof api.listServers>>);
  });
  const rows = async () => {
    await screen.findByText("1 of 3");
    await waitFor(() => expect(screen.getAllByText("runner two").length).toBeGreaterThan(0));
    return screen.getAllByRole("row").slice(1).map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent));
  };
  it("shows where each part is, by its latest attempt", async () => {
    vi.spyOn(api, "getTestRun").mockResolvedValue(run({ shards: 3, serverId: null, serverName: null, attempt: 0 }));
    vi.spyOn(api, "getTestRunResults").mockResolvedValue(results({ attempts: [at(1), at(2), at(2, { attempt: 2, serverId: "s2", acquiredAt: new Date().toISOString(), releasedAt: null })] }));
    show(<TestRunPage />);
    const [one, two, three] = await rows();
    expect(one).toEqual(["1 of 3", "Left the server", "runner one", "1 min 30 s", "1"]);
    expect(two.filter((_, i) => i !== 3)).toEqual(["2 of 3", "On a server", "runner two", "2"]);
    expect(three).toEqual(["3 of 3", "Waiting for a server", "—", "—", "—"]);
    expect(screen.getByText("3 parts")).toBeTruthy();
  });
  it("a part that never got room does not wait any more once the run has its verdict", async () => {
    vi.spyOn(api, "getTestRun").mockResolvedValue(run({ shards: 3, state: "FINISHED", result: "CANCELLED", canCancel: false }));
    vi.spyOn(api, "getTestRunResults").mockResolvedValue(results({ attempts: [at(1), at(2, { serverId: "s2" })] }));
    show(<TestRunPage />);
    expect((await rows())[2][1]).toBe("Did not start");
  });
  it("shows the verdict of each part, and why one waits, when the hub tells", async () => {
    const parts = [
      { index: 0, state: "FINISHED" as const, result: "FAILED" as const, reason: null },
      { index: 1, state: "RUNNING" as const, result: null, reason: null },
      { index: 2, state: "QUEUED" as const, result: null, reason: "no_room" },
    ];
    vi.spyOn(api, "getTestRun").mockResolvedValue(run({ shards: 3, parts }));
    vi.spyOn(api, "getTestRunResults").mockResolvedValue(results({ attempts: [at(1), at(2, { serverId: "s2", releasedAt: null })] }));
    show(<TestRunPage />);
    const told = (await rows()).map((r) => r[1]);
    expect(told).toEqual([en.result.FAILED, en.state.RUNNING, en.state.QUEUED + en.reason.no_room]);
  });
  it("a run that is not split shows no parts", async () => {
    vi.spyOn(api, "getTestRun").mockResolvedValue(run({ shards: 1 }));
    vi.spyOn(api, "getTestRunResults").mockResolvedValue(results({ attempts: [at(1, { shard: null })] }));
    show(<TestRunPage />);
    expect(await screen.findByText("runner")).toBeTruthy();
    await screen.findByText("The output appears when the test ends.");
    expect(screen.queryByText("Parts")).toBeNull();
  });
});

describe("the profiles", () => {
  const profile = (over: Partial<TestProfileView> = {}): TestProfileView => ({
    id: "p1", teamId: "t1", projectId: null, name: "web unit", image: "ghcr.io/acme/tests", os: "linux", arch: null, command: ["node", "shard.js", "--", "npx", "jest"], cpuMilli: 1500, memMb: 2048, scratchMb: 256, pids: 512, timeoutSec: 600,
    priority: "gate", shards: 1, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...over,
  });
  const as = (permissions: string[]) => vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Acme", role: "MEMBER", permissions }] as unknown as Awaited<ReturnType<typeof api.listTeams>>);
  beforeEach(() => {
    vi.spyOn(api, "listTestRuns").mockResolvedValue({ enabled: true, nextCursor: null, runs: [] });
  });
  it("set into how many parts a run is split, and keep what someone else changed meanwhile", async () => {
    as(["apps:config"]);
    vi.spyOn(api, "listTestProfiles").mockResolvedValueOnce([profile()]).mockResolvedValue([profile({ memMb: 4096 })]);
    const save = vi.spyOn(api, "saveTestProfile").mockResolvedValue(profile({ memMb: 4096, shards: 4 }));
    show(<TestRunsPage />);
    const select = (await screen.findByRole("combobox", { name: "Split a run of web unit into" })) as HTMLSelectElement;
    expect(select.selectedOptions[0].textContent).toBe("Not split");
    fireEvent.change(select, { target: { value: "4" } });
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Saved. It counts from the next run on.", "success"));
    const { id: _id, teamId: _team, createdAt: _created, updatedAt: _updated, ...rest } = profile({ memMb: 4096, shards: 4 });
    expect(save).toHaveBeenCalledWith("p1", rest);
    expect(select.value).toBe("4");
  });
  it("only read for who may not change them", async () => {
    as(["apps:deploy"]);
    vi.spyOn(api, "listTestProfiles").mockResolvedValue([profile({ shards: 4 })]);
    show(<TestRunsPage />);
    expect(await screen.findByText("4 parts")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });
});
