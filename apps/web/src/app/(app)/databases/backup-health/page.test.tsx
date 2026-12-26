import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

const base = { teamId: "t1", serverName: "db-1", place: "remote" as const, destination: "offsite", encrypted: true, lastBackupAt: "2026-12-20T02:00:00.000Z", lastBackupBytes: "2048", nextBackupAt: null, state: "healthy" as const, problems: [], unknown: null, canWrite: true };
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
const show = (data: BackupHealth, ui: React.ReactNode = <BackupHealthPage />) => {
  vi.spyOn(api, "getBackupHealth").mockResolvedValue(data);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><ConfirmProvider>{ui}</ConfirmProvider></I18nProvider>
    </QueryClientProvider>,
  );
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
  it("takes a backup schedule more frequent than a test may be", async () => {
    const fix = vi.spyOn(api, "fixBackups").mockResolvedValue([]);
    show(SAMPLE, <FixBackupsPage />);
    fireEvent.change(await screen.findByLabelText("How often"), { target: { value: "hours" } });
    fireEvent.change(screen.getByLabelText(/^Hours/), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(fix).toHaveBeenCalledWith({ databaseIds: ["bare", "late"], schedule: { cron: null, intervalHours: 6 } }));
  });
});
