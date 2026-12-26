import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../i18n/provider";
import { api, ApiError } from "../../../../lib/api";
import type { InFlightItem, InstanceUpdatePreflight, InstanceUpdateRun, InstanceUpdateStatus } from "../../../../lib/types";

const h = vi.hoisted(() => ({ owner: true, search: "", replace: vi.fn() }));
vi.mock("../../../../lib/auth", () => ({ useAuth: () => ({ user: { isInstanceOwner: h.owner } }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: h.replace, push: vi.fn() }), useSearchParams: () => new URLSearchParams(h.search), usePathname: () => "/settings/update" }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
import UpdateReviewPage from "./page";

const JOB: InFlightItem = { kind: "backup", id: "b1", label: "orders", serverIds: [], teamId: null, since: new Date(Date.now() - 60_000).toISOString() };
const stop = { appId: "a1", name: "shop", server: "node-1", setting: "options" as const, reason: "privileged is not allowed", fix: null, already: false };
const PRE: InstanceUpdatePreflight = {
  status: "ready", current: "0.1.0", target: "0.2.0", publishedAt: "2026-12-20T00:00:00Z", changelogUrl: "https://example.com/c",
  check: { state: "checked", startedAt: null, checkedAt: null, reason: null },
  apps: { total: 7, more: 0, stopping: [], unread: [] },
  disk: { state: "ok", needBytes: 1, haveBytes: 2, path: "/" },
  agents: { total: 1, offline: [] },
  inFlight: [],
  snapshot: { on: true, dir: "/opt/tugra/backups", last: null, checkout: "/opt/tugra" },
  scheduled: { enabled: true, destination: "offsite", offServer: true, lastBackupAt: new Date().toISOString(), lastTestAt: null },
};
const STATUS = { current: "0.1.0", latest: "0.2.0", updateAvailable: true, halfUpdate: null, inFlight: [], hold: null, waiting: null, lastRun: null } as unknown as InstanceUpdateStatus;
const RUN: InstanceUpdateRun = {
  id: "r1", from: "0.1.0", to: "0.2.0", status: "succeeded", startedAt: "2026-12-26T10:00:00Z", finishedAt: "2026-12-26T10:02:05Z", current: "0.2.0", auto: false, phase: null,
  steps: [{ step: "snapshot", at: "2026-12-26T10:00:01Z", durationMs: 5000 }, { step: "pull", at: "2026-12-26T10:00:06Z", durationMs: 60_000 }, { step: "recreate", at: "2026-12-26T10:01:06Z", durationMs: 59_000 }],
  code: null, error: null, needBytes: null, haveBytes: null, checkout: "/opt/tugra", snapshot: "/opt/tugra/backups/pre-update-0.1.0-to-0.2.0-x.dump", files: null, recovery: null,
  checkedBefore: true, apps: { total: 7, more: 0, stopping: [stop], unread: [] }, interrupted: [], notes: "- Faster lists", changelogUrl: null, agentsBehind: 0,
};
const show = (o: { pre?: Partial<InstanceUpdatePreflight>; status?: Partial<InstanceUpdateStatus>; run?: Partial<InstanceUpdateRun>; fails?: Error; answer?: Partial<InstanceUpdatePreflight> } = {}) => {
  const read = vi.spyOn(api, "getUpdatePreflight");
  if (o.fails) read.mockRejectedValue(o.fails);
  else read.mockResolvedValue({ ...PRE, ...o.pre });
  vi.spyOn(api, "getInstanceUpdate").mockResolvedValue({ ...STATUS, ...o.status });
  vi.spyOn(api, "getUpdateRun").mockResolvedValue({ ...RUN, ...o.run });
  const start = vi.spyOn(api, "startUpdatePreflight").mockResolvedValue({ ...PRE, ...o.pre, check: { ...PRE.check, state: "running" }, apps: null, ...o.answer });
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <I18nProvider><UpdateReviewPage /></I18nProvider>
    </QueryClientProvider>,
  );
  return { start, read, ...view };
};
const button = (name: string) => screen.getByRole("button", { name });
beforeEach(() => { h.owner = true; h.search = ""; h.replace.mockClear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("before the update", () => {
  it("answers the three questions and starts the update into its own page", async () => {
    const apply = vi.spyOn(api, "applyInstanceUpdate").mockResolvedValue({ status: "started", targetVersion: "0.2.0", runId: "r1" });
    const { start } = show();
    expect(await screen.findByRole("heading", { name: "Update to 0.2.0" })).toBeInTheDocument();
    for (const q of ["What stops", "What is backed up", "How to go back"]) expect(screen.getByText(q)).toBeInTheDocument();
    expect(screen.getAllByText("No app is affected.").length).toBeGreaterThan(0);
    expect(start).not.toHaveBeenCalled(); // the answer is there already
    fireEvent.click(button("Update now"));
    await waitFor(() => expect(h.replace).toHaveBeenCalledWith("/settings/update?run=r1"));
    expect(apply).toHaveBeenCalledWith({ target: "0.2.0" }); // the release that was reviewed
  });

  it("names the apps that will stop, with the reason and the way to the setting", async () => {
    show({ pre: { apps: { total: 7, more: 2, stopping: [stop, { ...stop, appId: "a2", name: "old", already: true }], unread: [{ appId: "u", name: "wiki", server: "node-2", why: "adopted" }] } } });
    const list = await screen.findByRole("list", { name: "Will stop at next deploy" });
    expect(within(list).getAllByRole("listitem").map((l) => l.textContent)).toEqual([expect.stringMatching(/Will stop.*shop on node-1.*privileged is not allowed/), expect.stringMatching(/Already refused today.*old/)]);
    expect(within(list).getAllByRole("link", { name: "Open app setting" })[0]).toHaveAttribute("href", "/apps/a1?section=build");
    expect(screen.getByRole("list", { name: "Could not be checked (1)" }).textContent).toMatch(/wiki on node-2/);
    expect(screen.getByText("And 2 more that are not listed here.")).toBeInTheDocument();
    expect(screen.queryByText("No app is affected.")).toBeNull();
  });

  it("opening the review asks the new release once, and nothing starts before it answered", async () => {
    const { start } = show({ pre: { check: { ...PRE.check, state: "none" }, apps: null } });
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Checking the apps…")).toBeInTheDocument();
    expect(button("Update now")).toBeDisabled();
    expect(screen.queryByText("No app is affected.")).toBeNull();
  });

  it("could not be checked: says so with the reason, checks again first, and updating without it takes a second yes", async () => {
    const apply = vi.spyOn(api, "applyInstanceUpdate").mockResolvedValue({ status: "started", targetVersion: "0.2.0", runId: "r1" });
    show({ pre: { check: { ...PRE.check, state: "unchecked", reason: "agent_offline" }, apps: null } });
    expect(await screen.findByText("We could not check which apps this release affects.")).toBeInTheDocument();
    expect(screen.getByText("The agent on the panel's own server is offline.")).toBeInTheDocument();
    expect(screen.getByText("Not checked")).toBeInTheDocument();
    expect(screen.queryByText("No app is affected.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    expect(button("Check again")).toBeInTheDocument();
    fireEvent.click(button("Update without this check"));
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("group", { name: "Update without this check" })).getByRole("button", { name: "Update without this check" }));
    await waitFor(() => expect(apply).toHaveBeenCalledWith({ target: "0.2.0" }));
  });

  it("a failed look is an error with the way to try again, and an old answer is called old", async () => {
    vi.spyOn(api, "checkInstanceUpdate").mockResolvedValue({ ...STATUS });
    const { read, start } = show({ fails: new Error("bad gateway") });
    expect(await screen.findByText("Could not check the new release.")).toBeInTheDocument();
    expect(screen.getByText("bad gateway").closest("details")!.open).toBe(false);
    read.mockResolvedValue({ ...PRE });
    fireEvent.click(button("Try again"));
    expect(await screen.findByRole("heading", { name: "Update to 0.2.0" })).toBeInTheDocument();
    read.mockRejectedValue(new Error("bad gateway"));
    fireEvent.click(button("Check again"));
    expect(await screen.findByText(/could not be refreshed/)).toBeInTheDocument();
    expect(start).not.toHaveBeenCalled(); // nothing is asked of a release that could not be looked up
  });

  it("work is running: the update waits for it; stopping the work takes a second yes", async () => {
    const apply = vi.spyOn(api, "applyInstanceUpdate").mockResolvedValue({ status: "waiting", targetVersion: "0.2.0", inFlight: [JOB] });
    show({ pre: { inFlight: [JOB] } });
    expect(await screen.findByText(/orders/)).toBeInTheDocument();
    fireEvent.click(button("Update anyway"));
    fireEvent.click(button("Keep waiting"));
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(button("Update when idle"));
    await waitFor(() => expect(apply).toHaveBeenCalledWith({ whenIdle: true, target: "0.2.0" }));
    fireEvent.click(await screen.findByRole("button", { name: "Update anyway" }));
    fireEvent.click(button("Update and stop this work"));
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith({ force: true, target: "0.2.0" }));
  });

  it("a restore is running: the question names it, the yes sends its id, and one that began meanwhile is not cut off unasked", async () => {
    const restore = { ...JOB, kind: "restore" as const, id: "r1", label: "shop" };
    const apply = vi.spyOn(api, "applyInstanceUpdate").mockRejectedValue(new ApiError(409, "x", "migration-active", { inFlight: [restore, { ...restore, id: "r2" }] }));
    show({ pre: { inFlight: [JOB, restore] } });
    fireEvent.click(await screen.findByRole("button", { name: "Update anyway" }));
    expect(screen.getByText(/A restore is overwriting data right now: shop\./)).toBeInTheDocument();
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(button("Update and cut off the restore"));
    await waitFor(() => expect(apply).toHaveBeenCalledWith({ force: true, cutRestores: ["r1"], target: "0.2.0" }));
    expect(await screen.findByText(/Another restore began meanwhile/)).toBeInTheDocument();
  });

  it("while it waits: what for, until when, and Cancel", async () => {
    const cancel = vi.spyOn(api, "cancelWaitingUpdate").mockResolvedValue({ cancelled: true });
    show({ pre: { inFlight: [JOB] }, status: { inFlight: [JOB], waiting: { target: "0.2.0", since: "2026-12-26T10:00:00Z", until: "2026-12-26T16:00:00Z", ended: null } } });
    expect(await screen.findByText("Waiting for running work to finish (1)")).toBeInTheDocument();
    expect(screen.getByTestId("waiting-for").textContent).toContain("orders");
    expect(screen.getByText(/starts by itself. Longest wait: until/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Update/ })).toBeNull();
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
  });

  it("a wait that ended says why; an update that runs opens its page", async () => {
    show({ status: { waiting: { target: "0.2.0", since: "", until: "", ended: "expired" } } });
    expect(await screen.findByText(/not idle for long enough/)).toBeInTheDocument();
    cleanup();
    show({ status: { lastRun: { id: "r9", from: "0.1.0", to: "0.2.0", status: "running", startedAt: "", finishedAt: null } } });
    await waitFor(() => expect(h.replace).toHaveBeenCalledWith("/settings/update?run=r9"));
  });

  it("the update's copy and the scheduled backup are told apart; without another server it warns", async () => {
    show({ pre: { scheduled: { enabled: true, destination: null, offServer: false, lastBackupAt: null, lastTestAt: null }, disk: { state: "short", needBytes: 5 * 1024 ** 3, haveBytes: 1024 ** 3, path: "/" }, agents: { total: 2, offline: [{ id: "s2", name: "node-2", lastSeenAt: null }] } } });
    expect(await screen.findByText("Pre-update snapshot")).toBeInTheDocument();
    expect(screen.getByText("Scheduled hub backup")).toBeInTheDocument();
    expect(screen.getByText(/covers this backup, not the snapshot above/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Add off-server destination" })).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Needs attention before updating" });
    expect(list.textContent).toMatch(/needs about 5\.0 GB free and 1\.0 GB is free/);
    expect(list.textContent).toMatch(/Agent on node-2 is offline/);
  });

  it("an update that is refused says why and stays here", async () => {
    vi.spyOn(api, "applyInstanceUpdate").mockRejectedValue(new ApiError(409, "an update is already in progress"));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Update now" }));
    expect((await screen.findByRole("alert")).textContent).toContain("An update is already running.");
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("a newer release came out since the page was opened: nothing starts, and it asks for another look", async () => {
    vi.spyOn(api, "applyInstanceUpdate").mockResolvedValue({ status: "superseded", targetVersion: "0.3.0" });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Update now" }));
    expect((await screen.findByRole("alert")).textContent).toContain("A newer release came out since you opened this page.");
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("a check that left no answer does not keep the page checking for ever", async () => {
    show({ pre: { check: { ...PRE.check, state: "none" }, apps: null }, answer: { check: { ...PRE.check, state: "none" }, apps: null } });
    expect(await screen.findByRole("button", { name: "Check again" })).toBeEnabled();
    expect(screen.getByText("We could not check which apps this release affects.")).toBeInTheDocument();
  });

  it("nothing newer, an unreadable release list and a member", async () => {
    show({ pre: { status: "up-to-date", target: null, apps: null } });
    expect(await screen.findByText("You are on the latest version.")).toBeInTheDocument();
    cleanup();
    show({ pre: { status: "error", target: null, apps: null } });
    expect(await screen.findByText("Could not check the new release.")).toBeInTheDocument();
    cleanup();
    h.owner = false;
    vi.mocked(api.getUpdatePreflight).mockClear();
    show();
    expect(screen.getByText("Only the instance owner can do this.")).toBeInTheDocument();
    expect(api.getUpdatePreflight).not.toHaveBeenCalled();
  });
});

describe("the report of an update", () => {
  beforeEach(() => { h.search = "run=r1"; });

  it("success: the version, how long, the copy, the apps that will stop and how to go back", async () => {
    show();
    expect(await screen.findByRole("heading", { name: "Updated to 0.2.0" })).toBeInTheDocument();
    expect(screen.getByText("02:05")).toBeInTheDocument();
    expect(screen.getAllByText(/pre-update-0\.1\.0-to-0\.2\.0-x\.dump/).length).toBeGreaterThan(0);
    expect(screen.getByText(/shop on node-1/)).toBeInTheDocument();
    expect(screen.getByText("All agents run this version.")).toBeInTheDocument();
    expect(screen.getByText("Faster lists")).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Steps" })).getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByText("Go back to 0.1.0")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reload panel" })).toBeNull(); // read later, not watched
  });

  it("not checked before, and unknown now: both are said, never 'no app is affected'", async () => {
    show({ run: { checkedBefore: false, apps: null } });
    expect(await screen.findByText("Affected apps were not checked before this update.")).toBeInTheDocument();
    expect(screen.getByText("Which apps this release affects is not known.")).toBeInTheDocument();
    expect(screen.queryByText("No app is affected.")).toBeNull();
  });

  it("rolled back: still on the old version, which step and why, details closed, try again", async () => {
    const { container } = show({ run: { status: "rolled_back", current: "0.1.0", apps: null, agentsBehind: null, error: "update to 0.2.0 failed health check; restored 0.1.0 and verified healthy" } });
    expect(await screen.findByRole("heading", { name: "The update failed. You are still on 0.1.0." })).toBeInTheDocument();
    expect(screen.getByText("Rolled back")).toBeInTheDocument();
    expect(screen.getByText("It failed while recreating the panel. The new version did not come up healthy.")).toBeInTheDocument();
    expect(container.querySelector("details")!.open).toBe(false);
    expect(screen.getByRole("link", { name: "Try again" })).toHaveAttribute("href", "/settings/update");
    expect(screen.queryByText("Go back to 0.1.0")).toBeNull();
  });

  it("put back by hand after it worked: no failure, and no guess at a step or a duration", async () => {
    show({ run: { status: "rolled_back", code: "went_back", current: "0.1.0", apps: null, agentsBehind: null, error: null } });
    expect(await screen.findByRole("heading", { name: "Back on 0.1.0" })).toBeInTheDocument();
    expect(screen.getByText("The update had worked. The previous version was put back by hand afterwards.")).toBeInTheDocument();
    expect(screen.queryByText(/It failed while/)).toBeNull();
    expect(screen.queryByText("02:05")).toBeNull();
  });

  it("stopped before anything changed: another word, with the numbers of the disk", async () => {
    show({ run: { status: "failed", current: "0.1.0", steps: RUN.steps.slice(0, 1), code: "disk_space", needBytes: 5 * 1024 ** 3, haveBytes: 1024 ** 3, error: "no room" } });
    expect(await screen.findByText("Not updated")).toBeInTheDocument();
    expect(screen.getByText(/failed while saving the snapshot\. The update needed about 5\.0 GB free and 1\.0 GB was free/)).toBeInTheDocument();
  });

  it("recovery by hand: numbered commands and no button that updates", async () => {
    show({ run: { status: "recovery", current: "0.1.0", error: "manual recovery required", recovery: { version: "0.1.0", hubDigest: "", webDigest: "", pins: true, filesDir: null } } });
    expect(await screen.findByRole("heading", { name: "The update failed and needs steps by hand" })).toBeInTheDocument();
    const steps = within(screen.getByRole("list", { name: "Do this on the hub's server" })).getAllByRole("listitem");
    expect(steps.map((s) => s.textContent)).toEqual([expect.stringMatching(/^1\. .*cd \/opt\/tugra/), expect.stringMatching(/^2\. .*TUGRA_VERSION=0\.1\.0/), expect.stringMatching(/^3\. .*up -d --no-deps hub-api web/), expect.stringMatching(/^4\. /)]);
    expect(screen.queryByRole("link", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("button", { name: /pdate/ })).toBeNull();
  });

  it("while it runs the steps move; a panel that does not answer is reconnecting, and the end shows by itself", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      show({ run: { status: "running", phase: "pulling", finishedAt: null, steps: RUN.steps.slice(0, 2), current: "0.1.0" } });
      expect(await screen.findByRole("heading", { name: "Updating to 0.2.0" })).toBeInTheDocument();
      expect(document.querySelector('[data-step="pull"]')).toHaveAttribute("data-state", "active");
      expect(screen.getByRole("progressbar", { name: "Step 3 of 5" })).toBeInTheDocument();
      vi.mocked(api.getUpdateRun).mockRejectedValue(new TypeError("Failed to fetch"));
      await vi.advanceTimersByTimeAsync(2500);
      await waitFor(() => expect(document.querySelector('[data-step="reconnect"]')).toHaveAttribute("data-state", "active"));
      expect(screen.getAllByText("Hub restarting, reconnecting").length).toBeGreaterThan(0);
      expect(screen.queryByText(/failed/i)).toBeNull();
      vi.mocked(api.getUpdateRun).mockResolvedValue(RUN);
      await vi.advanceTimersByTimeAsync(2500);
      expect(await screen.findByRole("heading", { name: "Updated to 0.2.0" })).toBeInTheDocument();
      expect(button("Reload panel")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a report that does not exist", async () => {
    show();
    cleanup();
    vi.spyOn(api, "getUpdateRun").mockRejectedValue(new ApiError(404, "update not found"));
    render(<QueryClientProvider client={new QueryClient()}><I18nProvider><UpdateReviewPage /></I18nProvider></QueryClientProvider>);
    expect(await screen.findByText("This update report does not exist.")).toBeInTheDocument();
  });
});
