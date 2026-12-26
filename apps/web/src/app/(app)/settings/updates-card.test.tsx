import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import { subscribeToast, type ToastInput } from "../../../lib/toast-bus";
import type { InFlightItem, InstanceUpdateStatus, PublicUser } from "../../../lib/types";

const h = vi.hoisted(() => ({ user: { isInstanceOwner: false } as Partial<PublicUser> }));
vi.mock("../../../lib/auth", () => ({ useAuth: () => ({ user: h.user }) }));

import { UpdatesCard } from "./updates-card";

const STATUS: InstanceUpdateStatus = {
  // a prerelease build, so "Automatic" resolves to Beta (the label follows the build, not the current pin)
  current: "0.1.0-beta.16",
  latest: "0.2.0",
  channel: "beta",
  channelSource: "auto",
  updateAvailable: true,
  changelogUrl: "https://get.tugra.io/changelog",
  autoUpdate: false,
  agentAutoUpdate: null,
  notice: null,
  checksEnabled: true,
  checkIntervalMin: 60,
  lastCheckedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  lastCheckError: null,
  updater: { version: null, behind: false, state: "unknown", checkedAt: null },
  halfUpdate: null,
  inFlight: [],
  hold: null,
  waiting: null,
  lastRun: null,
};

const RUN: InFlightItem = { kind: "migration-run", id: "run1", label: "coolify.example.com", serverIds: ["s1"], teamId: "t1", since: new Date(Date.now() - 5 * 60_000).toISOString() };
const BACKUP: InFlightItem = { kind: "backup", id: "b1", label: "orders", serverIds: ["s1"], teamId: "t1", since: new Date(Date.now() - 60_000).toISOString() };

let qc: QueryClient;
const wrap = () =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <UpdatesCard />
      </I18nProvider>
    </QueryClientProvider>,
  );

describe("UpdatesCard", () => {
  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    h.user = { isInstanceOwner: false };
    vi.spyOn(api, "getInstanceUpdate").mockResolvedValue({ ...STATUS });
    vi.spyOn(api, "updateInstanceUpdate").mockResolvedValue({ ...STATUS, autoUpdate: true });
    vi.spyOn(api, "checkInstanceUpdate").mockResolvedValue({ ...STATUS });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("renders nothing for a non-owner and never fetches", () => {
    wrap();
    expect(screen.queryByText("Updates")).toBeNull();
    expect(api.getInstanceUpdate).not.toHaveBeenCalled();
  });

  it("shows the status for the owner (current, latest, update-available badge, changelog)", async () => {
    h.user = { isInstanceOwner: true };
    wrap();
    expect(await screen.findByText("Updates")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("0.1.0-beta.16")).toBeTruthy());
    expect(screen.getByText(/Update available/)).toBeTruthy();
    expect(screen.getByText("View changelog")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Review update" }).getAttribute("href")).toBe("/settings/update");
  });

  describe("update helper (tugra-updater) version", () => {
    const withUpdater = (updater: InstanceUpdateStatus["updater"]) => vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, updater });

    it("shows nothing when the hub has not seen the helper (or an older hub sends no field)", async () => {
      h.user = { isInstanceOwner: true };
      wrap();
      await screen.findByText("Updates");
      expect(screen.queryByTestId("updater-status")).toBeNull();
      expect(screen.queryByTestId("updater-notice")).toBeNull();
      cleanup();
      qc.clear();
      vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, updater: undefined as never });
      wrap();
      await screen.findByText("Updates");
      expect(screen.queryByTestId("updater-status")).toBeNull();
    });

    it("an up-to-date helper shows its version with an Up to date badge and no notice", async () => {
      h.user = { isInstanceOwner: true };
      withUpdater({ version: "0.1.0-beta.16", behind: false, state: "current", checkedAt: new Date().toISOString() });
      wrap();
      const row = await screen.findByTestId("updater-status");
      expect(row.textContent).toContain("Update helper");
      expect(row.textContent).toContain("0.1.0-beta.16");
      expect(row.textContent).toContain("Up to date");
      expect(screen.queryByTestId("updater-notice")).toBeNull();
    });

    it("a helper that lags the hub says so, and that the hub updates it by itself", async () => {
      h.user = { isInstanceOwner: true };
      withUpdater({ version: "0.1.0-beta.12", behind: true, state: "behind", checkedAt: new Date().toISOString() });
      wrap();
      const row = await screen.findByTestId("updater-status");
      expect(row.textContent).toContain("0.1.0-beta.12");
      expect(row.textContent).toContain("Behind");
      const note = screen.getByTestId("updater-notice");
      expect(note.textContent).toContain("runs 0.1.0-beta.12");
      expect(note.textContent).toContain("updates it by itself");
    });

    it("while the refresh runs it says Refreshing with the hub's own step, no percentage and no refresh button", async () => {
      h.user = { isInstanceOwner: true };
      withUpdater({ version: "0.1.0-beta.12", behind: true, state: "refreshing", step: "preparing", startedAt: new Date(Date.now() - 5000).toISOString(), checkedAt: null });
      wrap();
      expect((await screen.findByTestId("updater-status")).textContent).toContain("Refreshing");
      expect(screen.getByTestId("updater-step").textContent).toContain("Pulling the new update helper");
      expect(screen.getByTestId("updater-notice").textContent).not.toMatch(/\d+\s?%/);
      expect(screen.queryByTestId("updater-refresh")).toBeNull();
      cleanup();
      qc.clear();
      withUpdater({ version: "0.1.0-beta.12", behind: true, state: "refreshing", step: "restarting", startedAt: new Date().toISOString(), checkedAt: null });
      wrap();
      await screen.findByTestId("updater-status");
      expect(screen.getByTestId("updater-step").textContent).toContain("Restarting the update helper");
    });

    it("a failed refresh names the reason, the attempts and when the hub tries again - and no longer sends the owner to install.sh", async () => {
      h.user = { isInstanceOwner: true };
      withUpdater({
        version: "0.1.0-beta.88",
        behind: true,
        state: "failed",
        checkedAt: null,
        attempts: 2,
        maxAttempts: 5,
        reason: "pull_failed",
        detail: "no space left on device",
        nextAttemptAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      });
      wrap();
      const row = await screen.findByTestId("updater-status");
      expect(row.textContent).toContain("Failed");
      const note = screen.getByTestId("updater-notice");
      expect(note.textContent).toContain("still runs 0.1.0-beta.88");
      expect(note.textContent).toContain("could not be pulled");
      expect(screen.getByTestId("updater-attempts").textContent).toContain("Attempt 2 of 5 failed. The hub tries again in about 30 min.");
      expect(screen.getByTestId("updater-detail").textContent).toBe("no space left on device");
      expect(document.body.textContent).not.toContain("install.sh");
      expect(screen.getByRole("button", { name: "Refresh the update helper" })).toBeTruthy();
    });

    it("when the hub gave up it says so and the button is still there", async () => {
      h.user = { isInstanceOwner: true };
      withUpdater({ version: "0.1.0-beta.88", behind: true, state: "failed", checkedAt: null, attempts: 5, maxAttempts: 5, reason: "recreate_not_applied", detail: null, nextAttemptAt: null });
      wrap();
      await screen.findByTestId("updater-status");
      expect(screen.getByTestId("updater-attempts").textContent).toContain("stopped after 5 attempts");
      expect(screen.queryByTestId("updater-detail")).toBeNull();
      expect(screen.getByTestId("updater-refresh")).toBeTruthy();
    });

    it("a lagging helper that cannot be refreshed yet says what it waits for", async () => {
      h.user = { isInstanceOwner: true };
      withUpdater({ version: "0.1.0-beta.88", behind: true, state: "behind", checkedAt: null, reason: "agent_offline" });
      wrap();
      await screen.findByTestId("updater-status");
      expect(screen.getByTestId("updater-notice").textContent).toContain("the local agent is offline");
    });

    it("an unknown reason code from a newer hub still reads as a sentence", async () => {
      h.user = { isInstanceOwner: true };
      withUpdater({ version: "0.1.0-beta.88", behind: true, state: "failed", checkedAt: null, attempts: 1, maxAttempts: 5, reason: "something_new", nextAttemptAt: new Date(Date.now() + 600_000).toISOString() });
      wrap();
      await screen.findByTestId("updater-status");
      expect(screen.getByTestId("updater-notice").textContent).toContain("the cause is not known");
    });

    it("'Refresh the update helper' starts the hub's refresh once and reloads the status; the button is not offered while an update runs or when current", async () => {
      h.user = { isInstanceOwner: true };
      withUpdater({ version: "0.1.0-beta.88", behind: true, state: "behind", checkedAt: null });
      vi.spyOn(api, "refreshInstanceUpdater").mockResolvedValue({ status: "started", updater: { version: "0.1.0-beta.88", behind: true, state: "refreshing", step: "preparing", checkedAt: null } });
      wrap();
      const btn = await screen.findByRole("button", { name: "Refresh the update helper" });
      fireEvent.click(btn);
      await waitFor(() => expect(api.refreshInstanceUpdater).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(vi.mocked(api.getInstanceUpdate).mock.calls.length).toBeGreaterThan(1)); // status re-read
      cleanup();
      qc.clear();
      withUpdater({ version: "0.1.0-beta.89", behind: false, state: "current", checkedAt: null });
      wrap();
      await screen.findByTestId("updater-status");
      expect(screen.queryByTestId("updater-refresh")).toBeNull();
    });

    it("an unavailable refresh says why in a toast; a refresh that ends says the helper now runs the hub's release", async () => {
      h.user = { isInstanceOwner: true };
      const toasts: ToastInput[] = [];
      const off = subscribeToast((t) => toasts.push(t));
      try {
        withUpdater({ version: "0.1.0-beta.88", behind: true, state: "behind", checkedAt: null });
        vi.spyOn(api, "refreshInstanceUpdater").mockResolvedValue({ status: "unavailable", updater: { version: "0.1.0-beta.88", behind: true, state: "behind", checkedAt: null, reason: "no_capability" } });
        wrap();
        fireEvent.click(await screen.findByRole("button", { name: "Refresh the update helper" }));
        await waitFor(() => expect(toasts).toHaveLength(1));
        expect(toasts[0]).toMatchObject({ message: "The refresh could not start: the local agent does not have the deploy capability.", type: "error" });
        cleanup();
        qc.clear();
        // refreshing -> current on the next poll
        withUpdater({ version: "0.1.0-beta.88", behind: true, state: "refreshing", step: "restarting", startedAt: new Date().toISOString(), checkedAt: null });
        wrap();
        await screen.findByTestId("updater-step");
        withUpdater({ version: "0.1.0-beta.89", behind: false, state: "current", checkedAt: null });
        await act(async () => {
          await qc.invalidateQueries({ queryKey: ["instanceUpdate"] });
        });
        await waitFor(() => expect(toasts.some((t) => t.message === "The update helper now runs 0.1.0-beta.89." && t.type === "success")).toBe(true));
        expect(screen.queryByTestId("updater-notice")).toBeNull();
      } finally {
        off();
      }
    });
  });

  it("auto channel: shows 'Automatic (Beta)' selected and Save sends updateChannel null", async () => {
    h.user = { isInstanceOwner: true };
    wrap();
    await screen.findByText("Updates");
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("auto"));
    expect(screen.getByRole("option", { name: "Automatic (Beta)" })).toBeTruthy();
    expect(screen.getByText(/Automatic follows the running build/)).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("checkbox")).not.toBeChecked());
    fireEvent.click(screen.getByRole("checkbox")); // enable auto-update
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.updateInstanceUpdate).toHaveBeenCalledWith({ autoUpdate: true, updateChannel: null }),
    );
  });

  it("the agents have their own choice: follow the hub (unchanged, not sent), always, or never", async () => {
    h.user = { isInstanceOwner: true };
    wrap();
    await screen.findByText("Updates");
    const follow = (await screen.findByRole("radio", { name: /Follow the setting above/ })) as HTMLInputElement;
    expect(follow.checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.updateInstanceUpdate).toHaveBeenCalledWith({ autoUpdate: false, updateChannel: null }));
    fireEvent.click(screen.getByRole("radio", { name: /Keep the agents as they are/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.updateInstanceUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ agentAutoUpdate: false })));
    fireEvent.click(screen.getByRole("radio", { name: /Update the agents automatically/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.updateInstanceUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ agentAutoUpdate: true })));
  });

  it("selecting Stable sends updateChannel 'stable'", async () => {
    h.user = { isInstanceOwner: true };
    wrap();
    await screen.findByText("Updates");
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("auto"));
    fireEvent.change(select, { target: { value: "stable" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.updateInstanceUpdate).toHaveBeenCalledWith({ autoUpdate: false, updateChannel: "stable" }),
    );
  });

  it("explicit pin seeds the pinned channel; switching to Automatic sends null", async () => {
    h.user = { isInstanceOwner: true };
    vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, channel: "stable", channelSource: "explicit" });
    wrap();
    await screen.findByText("Updates");
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("stable"));
    fireEvent.change(select, { target: { value: "auto" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.updateInstanceUpdate).toHaveBeenCalledWith({ autoUpdate: false, updateChannel: null }),
    );
  });

  it("renders the last-checked line, the never-checked state and a failed-check reason", async () => {
    h.user = { isInstanceOwner: true };
    wrap();
    expect(await screen.findByText(/Last checked 4m ago/)).toBeTruthy();
    expect(screen.getByText(/Checks run every 60 minutes/)).toBeTruthy();
    cleanup();

    qc.clear();
    vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, latest: null, updateAvailable: false, lastCheckedAt: null });
    wrap();
    await waitFor(() => expect(screen.getAllByText("Not checked yet").length).toBe(2)); // badge + status line
    cleanup();

    qc.clear();
    vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, lastCheckError: "fetch" });
    wrap();
    expect(await screen.findByText(/Last check failed: fetch/)).toBeTruthy();
  });

  it("checksEnabled false: shows the disabled text and disables Check for updates", async () => {
    h.user = { isInstanceOwner: true };
    vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, checksEnabled: false });
    wrap();
    const msg = "Update checks are turned off for this deployment (TUGRA_UPDATE_CHECKS=0).";
    expect(await screen.findByText(msg)).toBeTruthy();
    const btn = screen.getByRole("button", { name: "Check for updates" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe(msg);
  });

  it("triggers a manual check", async () => {
    h.user = { isInstanceOwner: true };
    wrap();
    await screen.findByText("Updates");
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await waitFor(() => expect(api.checkInstanceUpdate).toHaveBeenCalled());
  });

  it("keeps unsaved channel edits when a manual check refreshes the status (no clobber)", async () => {
    h.user = { isInstanceOwner: true };
    wrap();
    await screen.findByText("Updates");
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("auto"));
    fireEvent.change(select, { target: { value: "stable" } }); // unsaved edit
    // the check discovers a newer version → refetch changes `data` identity
    vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, latest: "0.9.0" });
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    await waitFor(() => expect(screen.getByText(/0\.9\.0/)).toBeTruthy()); // display refreshed
    expect(select.value).toBe("stable"); // ...but the unsaved edit survives
  });

  it("offers no update when up to date", async () => {
    h.user = { isInstanceOwner: true };
    vi.spyOn(api, "getInstanceUpdate").mockResolvedValue({ ...STATUS, updateAvailable: false });
    wrap();
    await screen.findByText("Updates");
    expect(screen.queryByRole("link", { name: "Review update" })).toBeNull();
  });

  it("manual check toasts the result: up to date, update available, and the failure reason", async () => {
    h.user = { isInstanceOwner: true };
    const toasts: ToastInput[] = [];
    const off = subscribeToast((t) => toasts.push(t));
    try {
      wrap();
      await screen.findByText("Updates");
      const click = () => fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));

      vi.mocked(api.checkInstanceUpdate).mockResolvedValue({ ...STATUS, updateAvailable: false, latest: "0.1.0" });
      click();
      await waitFor(() => expect(toasts).toHaveLength(1));
      expect(toasts[0]).toMatchObject({ message: "Up to date (v0.1.0-beta.16)", type: "success" });

      vi.mocked(api.checkInstanceUpdate).mockResolvedValue({ ...STATUS, updateAvailable: true, latest: "0.2.0" });
      click();
      await waitFor(() => expect(toasts).toHaveLength(2));
      expect(toasts[1]).toMatchObject({ message: "v0.2.0 available", type: "info" });

      vi.mocked(api.checkInstanceUpdate).mockResolvedValue({ ...STATUS, lastCheckError: "fetch" });
      click();
      await waitFor(() => expect(toasts).toHaveLength(3));
      expect(toasts[2]).toMatchObject({ message: "Update check failed: fetch", type: "error" });
    } finally {
      off();
    }
  });

  it("saving carries the success-toast meta (shown by the global MutationCache)", async () => {
    h.user = { isInstanceOwner: true };
    wrap();
    await screen.findByText("Updates");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.updateInstanceUpdate).toHaveBeenCalled());
    const metas = qc.getMutationCache().getAll().map((m) => m.meta?.successMessage);
    expect(metas).toContain("Update settings saved");
  });

  describe("a half-finished update", () => {
    it("a detected half state is explained and leads to the review to finish it", async () => {
      h.user = { isInstanceOwner: true };
      vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, halfUpdate: { envVersion: "0.2.0", runningVersion: "0.1.0-beta.16" } });
      wrap();
      const note = await screen.findByTestId("update-half-note");
      expect(note.textContent).toContain("An earlier update did not finish");
      expect(note.textContent).toContain("names 0.2.0");
      expect(note.textContent).toContain("still running 0.1.0-beta.16");
      expect(screen.getByRole("link", { name: "Review and finish update" }).getAttribute("href")).toBe("/settings/update");
    });

    it("a half state with no newer release to finish it explains the manual fix and offers no button", async () => {
      h.user = { isInstanceOwner: true };
      vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, updateAvailable: false, halfUpdate: { envVersion: "0.2.0", runningVersion: "0.1.0-beta.16" } });
      wrap();
      const note = await screen.findByTestId("update-half-note");
      expect(note.textContent).toContain("Set TUGRA_VERSION=0.1.0-beta.16");
      expect(screen.queryByRole("link", { name: /finish update/ })).toBeNull();
    });

    it("no half state, no note", async () => {
      h.user = { isInstanceOwner: true };
      wrap();
      await screen.findByRole("link", { name: "Review update" });
      expect(screen.queryByTestId("update-half-note")).toBeNull();
    });
  });

  describe("work in flight (the hub is held until it is idle)", () => {
    beforeEach(() => {
      h.user = { isInstanceOwner: true };
    });

    it("says what the update is waiting for, with a link to a migration run, and that the automatic update retries", async () => {
      vi.mocked(api.getInstanceUpdate).mockResolvedValue({
        ...STATUS,
        autoUpdate: true,
        inFlight: [RUN, BACKUP],
        hold: { since: new Date(Date.now() - 20 * 60_000).toISOString(), checkedAt: new Date().toISOString(), items: [RUN, BACKUP] },
      });
      wrap();
      const held = await screen.findByTestId("update-held");
      expect(held.textContent).toContain("Held: 1 migration, 1 backup or restore in progress");
      expect(held.textContent).toContain("The automatic update is waiting. It checks again every 60 minutes and runs the first time the hub is idle.");
      expect(held.textContent).toContain("Waiting since 20m ago.");
      expect(held.textContent).toContain("coolify.example.com");
      expect(within(held).getByRole("link", { name: /View/ }).getAttribute("href")).toBe("/import/runs/run1");
    });

    it("shows nothing held when the hub is idle, or when no update is waiting", async () => {
      wrap();
      await screen.findByText("Updates");
      expect(screen.queryByTestId("update-held")).toBeNull();
      cleanup();
      vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, updateAvailable: false, inFlight: [RUN] });
      wrap();
      await screen.findByText("Updates");
      expect(screen.queryByTestId("update-held")).toBeNull();
    });

    it("an update that waits, one that runs and the last one's report each lead to their page", async () => {
      const run = { id: "r1", from: "0.1.0-beta.16", to: "0.2.0", status: "running" as const, startedAt: new Date().toISOString(), finishedAt: null };
      vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, waiting: { target: "0.2.0", since: "", until: "", ended: null }, lastRun: { ...run, status: "rolled_back" } });
      wrap();
      expect((await screen.findByTestId("update-last-run")).textContent).toContain("Rolled back");
      expect(screen.getByText("The update to 0.2.0 waits until the panel is idle.")).toBeTruthy();
      expect(screen.getByRole("link", { name: "Open the report" }).getAttribute("href")).toBe("/settings/update?run=r1");
      cleanup();
      qc.clear();
      vi.mocked(api.getInstanceUpdate).mockResolvedValue({ ...STATUS, lastRun: run });
      wrap();
      expect((await screen.findByRole("link", { name: "Show progress" })).getAttribute("href")).toBe("/settings/update?run=r1");
      expect(screen.queryByRole("link", { name: "Review update" })).toBeNull();
    });
  });
});
