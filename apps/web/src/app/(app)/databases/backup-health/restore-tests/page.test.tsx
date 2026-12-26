import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../../i18n/provider";
import { RestoreTestNotice } from "../../../../../components/backups/restore-test-notice";
import { RestoreTestSettingRow } from "../../../../../components/backups/restore-test-setting-row";
import { ConfirmProvider } from "../../../../../components/confirm";
import { api } from "../../../../../lib/api";
import type { RestoreTestSetting, TeamRestoreTests } from "../../../../../lib/restore-tests";
import RestoreTestsPage from "./page";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/databases/backup-health/restore-tests", useSearchParams: () => new URLSearchParams() }));

const db = (o: Partial<RestoreTestSetting> = {}): RestoreTestSetting => ({ databaseId: "d1", name: "orders-pg", engine: "POSTGRES", mode: "default", active: true, cron: "4 5 * * 2", intervalHours: null, scheduleFrom: "default", nextRun: "2027-01-05T05:04:00.000Z", teamEnabled: true, ...o });
const team = (o: Partial<TeamRestoreTests> = {}): TeamRestoreTests => ({ teamId: "t1", teamName: "Acme", enabled: true, cron: null, canWrite: true, notice: false, nextRun: "2027-01-05T05:04:00.000Z", databases: [db(), db({ databaseId: "d2", name: "analytics-mysql", mode: "off", active: false, nextRun: null })], ...o });

let put: ReturnType<typeof vi.spyOn>;
/** the hub does not answer */
let down = false;
const show = (teams: TeamRestoreTests[], ui: React.ReactNode) => {
  let now = teams;
  vi.spyOn(api, "listRestoreTests").mockImplementation(async () => { if (down) throw new Error("down"); return now; });
  put = vi.spyOn(api, "setTeamRestoreTests").mockImplementation(async (c) => { now = now.map((x) => ({ ...x, enabled: c.enabled, notice: false, nextRun: "2027-01-05T05:04:00.000Z" })); return now[0]; });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><ConfirmProvider>{ui}</ConfirmProvider></I18nProvider>
    </QueryClientProvider>,
  );
};
beforeEach(() => {
  down = false;
  vi.spyOn(api, "listTeams").mockResolvedValue([]);
  vi.spyOn(api, "previewSchedule").mockResolvedValue({ valid: true, timezone: "UTC", nextRuns: [], minGapSeconds: 604800 });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("test restore settings", () => {
  it("shows what each database does, and saves a set time as a cron", async () => {
    show([team()], <RestoreTestsPage />);
    const rows = within(await screen.findByRole("list", { name: "Databases" })).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent(/orders-pg.*Default.*Next test/);
    expect(rows[1]).toHaveTextContent(/analytics-mysql.*Off.*Not tested on a schedule/);
    fireEvent.change(screen.getByLabelText("How often"), { target: { value: "weekly" } });
    fireEvent.change(screen.getByLabelText("Day"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Time"), { target: { value: "04:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(put).toHaveBeenCalledWith({ teamId: "t1", enabled: true, cron: "30 4 * * 3" }));
  });

  it("asks before turning them off", async () => {
    show([team()], <RestoreTestsPage />);
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/on the day you need it/)).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
  });

  it("a role that may not change it sees the settings, one line saying so, and no way to save", async () => {
    show([team({ canWrite: false })], <RestoreTestsPage />);
    expect(await screen.findByText(/Your role can view this but not change it/)).toBeInTheDocument();
    expect(screen.getByRole("checkbox")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});

describe("settings that could not be read", () => {
  it("says so on the page and on the database, never an empty list", async () => {
    down = true;
    show([], <RestoreTestsPage />);
    expect(await screen.findByText("The test restore settings could not be read.")).toBeInTheDocument();
    expect(screen.queryByText("No databases yet.")).toBeNull();
    cleanup();
    vi.spyOn(api, "getRestoreTest").mockRejectedValue(new Error("down"));
    vi.spyOn(api, "listRestoreTestRuns").mockResolvedValue([]);
    show([], <RestoreTestSettingRow databaseId="d1" lastVerified="never" />);
    expect(await screen.findByText("The test restore settings could not be read.")).toBeInTheDocument();
  });
});

describe("the notice for a team that existed before", () => {
  it("turns the tests on, then says when the first one runs", async () => {
    show([team({ enabled: false, notice: true, nextRun: null })], <RestoreTestNotice />);
    expect(await screen.findByText(/off for your existing databases/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect(await screen.findByText(/Test restores are on\. First run:/)).toBeInTheDocument();
    expect(put).toHaveBeenCalledWith({ teamId: "t1", enabled: true });
    expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();
  });
  it("is dismissed for the team, and nothing is shown to one without a notice", async () => {
    show([team({ enabled: false, notice: true })], <RestoreTestNotice />);
    const dismiss = vi.spyOn(api, "dismissRestoreTestNotice").mockResolvedValue({ ok: true });
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith("t1"));
    cleanup();
    show([team()], <RestoreTestNotice />);
    await waitFor(() => expect(api.listRestoreTests).toHaveBeenCalled());
    expect(screen.queryByRole("note")).toBeNull();
  });
});

describe("one database's own choice", () => {
  it("says what the default means for its team, and saves on, off and default", async () => {
    vi.spyOn(api, "getRestoreTest").mockResolvedValue(db({ teamEnabled: false, active: false, nextRun: null }));
    vi.spyOn(api, "listRestoreTestRuns").mockResolvedValue([]);
    const save = vi.spyOn(api, "setVerifyConfig").mockResolvedValue({ ok: true });
    show([], <RestoreTestSettingRow databaseId="d1" lastVerified="never" />);
    const select = await screen.findByLabelText("Scheduled test restores");
    expect(within(select).getByRole("option", { name: "Default (off for this team)" })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: "on" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith("d1", { enabled: true, mode: "on", cron: null }));
    fireEvent.change(select, { target: { value: "off" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith("d1", { enabled: false, mode: "off", cron: null }));
  });
});
