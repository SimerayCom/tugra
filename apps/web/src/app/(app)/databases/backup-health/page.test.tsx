import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../i18n/provider";
import { ConfirmProvider } from "../../../../components/confirm";
import { api } from "../../../../lib/api";
import type { BackupHealth, DatabaseHealth, VolumeHealth } from "../../../../lib/backup-health";
import BackupHealthPage from "./page";
import FixBackupsPage from "./fix/page";

let query = "";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/databases/backup-health", useSearchParams: () => new URLSearchParams(query) }));

const base = { teamId: "t1", serverName: "db-1", serverOnline: true, place: "remote" as const, destination: "offsite", encrypted: true, lastBackupAt: "2026-12-20T02:00:00.000Z", lastBackupBytes: "2048", nextBackupAt: null, state: "healthy" as const, problems: [], unknown: null, canWrite: true };
const db = (name: string, o: Partial<DatabaseHealth> = {}): DatabaseHealth => ({ ...base, databaseId: name, name, engine: "POSTGRES", stopped: false, testsOn: true, testable: true, lastTest: { id: "r1", result: "passed", at: "2026-12-20T03:00:00.000Z" }, lastPassedAt: "2026-12-20T03:00:00.000Z", ...o });
const vol = (volume: string, o: Partial<VolumeHealth> = {}): VolumeHealth => ({ ...base, appId: "a1", appName: "shop", volume, ...o });
const SAMPLE: BackupHealth = {
  databases: [
    db("good"),
    db("untested", { state: "problem", problems: ["test_missing"], testsOn: false, lastTest: null, lastPassedAt: null }),
    db("bare", { state: "problem", problems: ["no_schedule", "test_missing"], testable: false, place: null, destination: null, encrypted: null, lastBackupAt: null, lastTest: null }),
    db("broken", { state: "problem", problems: ["test_failed"], lastTest: { id: "r2", result: "failed", at: "2026-12-20T03:00:00.000Z" } }),
    db("late", { state: "problem", problems: ["overdue", "same_server"], place: "local", destination: null }),
    db("gone", { state: "unknown", unknown: "destination_removed", place: "removed", destination: null, encrypted: null }),
    db("lib", { engine: "LIBSQL", state: "not_supported" }),
    db("unstarted", { state: "not_started" }),
  ],
  volumes: [vol("data"), vol("files", { state: "problem", problems: ["no_schedule"] }), vol("cache", { state: "excluded" })],
};
let client: QueryClient;
const tick = () => new Promise((r) => setTimeout(r, 5)); // the query library tells the page about a change in a timer
const show = (data: BackupHealth | Error, ui: React.ReactNode = <BackupHealthPage />) => {
  const read = vi.spyOn(api, "getBackupHealth").mockImplementation(async () => { if (data instanceof Error) throw data; return data; });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <I18nProvider><ConfirmProvider>{ui}</ConfirmProvider></I18nProvider>
    </QueryClientProvider>,
  );
  return read;
};
const list = async () => within(await screen.findByRole("list", { name: "Needs a look" })).getAllByRole("listitem");
beforeEach(() => {
  query = "";
  vi.spyOn(api, "listTeams").mockResolvedValue([]);
  vi.spyOn(api, "listRestoreTests").mockResolvedValue([]);
  vi.spyOn(api, "previewSchedule").mockResolvedValue({ valid: true, timezone: "UTC", nextRuns: [], minGapSeconds: 86400 });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("backup health", () => {
  it("lists the worst first with one action each, and keeps healthy, unsupported and never started apart", async () => {
    show(SAMPLE);
    const rows = await list();
    expect(rows.map((r) => within(r).getAllByRole("link")[0].textContent)).toEqual(["broken", "bare", "late", "untested", "gone"]);
    expect(rows[0]).toHaveTextContent(/The last test restore failed.*Test now/);
    expect(rows[1]).toHaveTextContent(/No backup schedule.*No backup yet.*Set schedule/);
    expect(rows[2]).toHaveTextContent(/Backup overdue.*Backup only on the same server.*Local disk.*Back up now/);
    expect(rows[3]).toHaveTextContent(/Test off/);
    expect(rows[4]).toHaveTextContent(/Status unknown.*no longer set up here/);
    expect(rows[4].querySelector('[data-severity="unknown"]')).not.toBeNull();
    for (const title of ["Healthy (1)", "Not supported (1)", "Not started (1)"]) expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.queryByText(/Every database has/)).toBeNull();
  });

  it("says that nobody was told of an overdue backup, and where to change that", async () => {
    show({ databases: [db("late", { state: "problem", problems: ["overdue"], alertWait: "no_channel" }), db("later", { state: "problem", problems: ["overdue"], alertWait: "refused" }), db("told", { state: "problem", problems: ["overdue"], alertWait: null })], volumes: [] });
    const rows = await list();
    expect(rows[0]).toHaveTextContent(/Nobody was told: no notification channel takes this alert/);
    expect(within(rows[0]).getByRole("link", { name: "Notification channels" })).toHaveAttribute("href", "/notifications");
    expect(rows[1]).toHaveTextContent(/did not reach every channel/);
    expect(rows[2]).not.toHaveTextContent(/alert/);
  });

  it("the tiles count and filter", async () => {
    show(SAMPLE);
    await list();
    const tile = (name: RegExp) => screen.getByRole("button", { name });
    expect(tile(/No schedule/)).toHaveTextContent(/^1/);
    expect(tile(/Overdue/)).toHaveTextContent(/^1/);
    expect(tile(/Only on the same server/)).toHaveTextContent(/^1/);
    expect(tile(/Test restore missing or failed/)).toHaveTextContent(/^3/);
    fireEvent.click(tile(/Test restore missing or failed/));
    expect(await list()).toHaveLength(3);
    fireEvent.click(tile(/Test restore missing or failed/));
    expect(await list()).toHaveLength(5);
  });

  it("offers to fix what is selected, with that as the only primary button", async () => {
    show(SAMPLE);
    await list();
    expect(screen.queryByText("Fix selected")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select bare" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select late" }));
    expect(screen.getByRole("link", { name: "Fix selected" })).toHaveAttribute("href", "/databases/backup-health/fix?ids=bare,late");
  });

  it("a role that may not change it gets no checkbox and no action", async () => {
    show({ databases: SAMPLE.databases.map((d) => ({ ...d, canWrite: false })), volumes: [] });
    await list();
    expect(screen.queryByRole("checkbox")).toBeNull();
    for (const name of ["Test now", "Back up now", "Set schedule"]) expect(screen.queryByText(name)).toBeNull();
  });

  it("a role that may change none of it is told so once", async () => {
    show({ databases: SAMPLE.databases.map((d) => ({ ...d, canWrite: false })), volumes: [] });
    await list();
    expect(screen.getAllByText("Your role can view this but not change it. Ask a team owner.")).toHaveLength(1);
    cleanup();
    show(SAMPLE);
    await list();
    expect(screen.queryByText(/Your role can view this/)).toBeNull();
  });

  it("on an offline server nothing can start: the button is off and says why, a setting can still be changed", async () => {
    const off = { serverOnline: false };
    show({ databases: [db("late", { ...off, state: "problem", problems: ["overdue"] }), db("bare", { ...off, state: "problem", problems: ["no_schedule"] })], volumes: [] });
    const [bare, late] = await list();
    expect(late).toHaveTextContent("Server offline");
    const button = within(late).getByRole("button", { name: "Back up now" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("db-1 is offline. This can start when it is back.");
    expect(within(bare).getByRole("link", { name: "Set schedule" })).toHaveAttribute("href", "/databases/bare?tab=backups");
  });

  it("empty, unreadable and no longer fresh are three different things", async () => {
    show({ databases: [], volumes: [] });
    expect(await screen.findByText("No databases yet.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /New database/i })).toBeInTheDocument();
    cleanup();
    const read = show(new Error("502 from the hub"));
    expect(await screen.findByText("The backups could not be read.")).toBeInTheDocument();
    expect(screen.queryByText("No databases yet.")).toBeNull();
    const details = screen.getByText("502 from the hub").closest("details")!;
    expect(details.open).toBe(false);
    details.open = true;
    // the page asks again by itself: while the answer is on its way the message stays, the same one and not drawn anew
    let answer!: { ok: (d: BackupHealth) => void; fail: (e: Error) => void };
    const ask = () => read.mockImplementationOnce(() => new Promise<BackupHealth>((ok, fail) => { answer = { ok, fail }; }));
    ask();
    await act(async () => { void client.refetchQueries({ queryKey: ["backupHealth"] }); await tick(); });
    expect(client.isFetching()).toBe(1);
    expect(screen.getByText("502 from the hub").closest("details")).toBe(details);
    // a new reason shows in that same open message: once it is there, the page knows about the second failure
    await act(async () => { answer.fail(new Error("504 from the hub")); await tick(); });
    expect((await screen.findByText("504 from the hub")).closest("details")).toBe(details);
    expect(details.open).toBe(true);
    // the person asks again: that shows as work, and a second failure is said again
    ask();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); await tick(); });
    await waitFor(() => expect(screen.queryByText("The backups could not be read.")).toBeNull());
    await act(async () => { answer.fail(new Error("503 from the hub")); await tick(); });
    expect(await screen.findByText("503 from the hub")).toBeInTheDocument();
    ask();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); await tick(); });
    await act(async () => { answer.ok(SAMPLE); await tick(); });
    await list();
    expect(screen.queryByText(/could not be refreshed/)).toBeNull();
  });

  it("who may not add a database is not offered one", async () => {
    vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Core", role: "VIEWER", permissions: ["backups"] }]);
    show({ databases: [], volumes: [] });
    expect(await screen.findByText("No databases yet.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("link", { name: /New database/i })).toBeNull());
  });

  it("a database with only a base backup is not sent to a test that would be refused", async () => {
    show({ databases: [db("wal", { state: "problem", problems: ["test_missing"], testable: false })], volumes: [] });
    expect((await list())[0]).toHaveTextContent("Back up now");
    expect(screen.queryByText("Test now")).toBeNull();
  });

  it("says so when everything is fine, and only then", async () => {
    show({ databases: [db("good")], volumes: [] });
    expect(await screen.findByText(/Every database has a recent backup/)).toBeInTheDocument();
  });

  it("app volumes have their own list, without a test restore", async () => {
    query = "tab=volumes";
    show(SAMPLE);
    const rows = await list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent(/No backup schedule.*shop \/ files/);
    expect(rows[0]).not.toHaveTextContent(/test restore/i);
    expect(screen.getByText("Test restore is available for databases.")).toBeInTheDocument();
    expect(screen.getByText("Left out (1)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Test restore missing/ })).toBeNull();
  });
});

describe("fix backups", () => {
  beforeEach(() => {
    query = "ids=bare,late,lib,not-mine";
    vi.spyOn(api, "listDestinations").mockResolvedValue([{ id: "d1", name: "offsite", teamId: "t1" }, { id: "d2", name: "not ours", teamId: "t2", canWrite: false }, { id: "d3", name: "managed", teamId: "t2", canWrite: true }] as never);
  });
  it("changes only what was chosen, and answers for each database", async () => {
    const fix = vi.spyOn(api, "fixBackups").mockResolvedValue([{ databaseId: "bare", ok: true, error: null, message: null }, { databaseId: "late", ok: false, error: "refused", message: "the backup destination cannot change" }]);
    show(SAMPLE, <FixBackupsPage />);
    expect(await screen.findByRole("heading", { name: "Fix backups for 2 databases" })).toBeInTheDocument();
    const apply = screen.getByRole("button", { name: "Apply" });
    expect(apply).toBeDisabled();
    await screen.findByRole("option", { name: "offsite" });
    expect(screen.getByRole("option", { name: "managed" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "not ours" })).toBeNull(); // every one of these would be refused
    fireEvent.change(screen.getByLabelText("Store backups in"), { target: { value: "d1" } });
    expect(apply).toBeEnabled();
    fireEvent.click(apply);
    await waitFor(() => expect(fix).toHaveBeenCalledWith({ databaseIds: ["bare", "late"], destinationId: "d1" }));
    const rows = within(await screen.findByRole("list", { name: "Result" })).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent(/^Changed.*bare/);
    expect(rows[1]).toHaveTextContent(/^Not changed.*late.*destination cannot change/);
  });
  it("says so when no destination fits all of them", async () => {
    vi.spyOn(api, "listDestinations").mockResolvedValue([]);
    show(SAMPLE, <FixBackupsPage />);
    expect(await screen.findByText(/no destination that all of these databases can use/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Add a destination" })).toHaveAttribute("href", "/destinations");
  });
  it("takes a backup schedule more frequent than a test may be", async () => {
    const fix = vi.spyOn(api, "fixBackups").mockResolvedValue([]);
    show(SAMPLE, <FixBackupsPage />);
    fireEvent.change(await screen.findByLabelText("How often"), { target: { value: "hours" } });
    fireEvent.change(screen.getByLabelText(/^Hours/), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(fix).toHaveBeenCalledWith({ databaseIds: ["bare", "late"], schedule: { cron: null, intervalHours: 6 } }));
  });
});
