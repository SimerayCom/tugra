import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../i18n/provider";
import { ConfirmProvider } from "../../../../components/confirm";
import { api } from "../../../../lib/api";
import { emitToast, subscribeToast } from "../../../../lib/toast-bus";
import type { Backup, Database } from "../../../../lib/types";

const tab = vi.hoisted(() => ({ now: "tab=backups" }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "d1" }),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/databases/d1",
  useSearchParams: () => new URLSearchParams(tab.now),
}));

import DatabaseDetailPage from "./page";

const DB = {
  id: "d1", name: "main-db", engine: "POSTGRES", status: "RUNNING", canWrite: true, backupSupported: true, backupEnabled: false,
  backupIntervalHours: 24, backupCron: null, backupRetention: 7, backupRetentionDays: null, backupMaxSizeGb: null, backupDestinationId: null,
  verifyEnabled: false, verifyIntervalHours: null, verifyCron: null, tags: [],
} as unknown as Database;

afterEach(cleanup);

let qc: QueryClient;
let toasts: string[];
let off: () => void;
beforeEach(() => {
  // Mirrors lib/providers.tsx: the global cache turns meta.successMessage into a success toast.
  qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    mutationCache: new MutationCache({
      onSuccess: (_d, _v, _c, m) => {
        const msg = m.meta?.successMessage;
        if (typeof msg === "string" && msg) emitToast(msg, "success");
      },
    }),
  });
  toasts = [];
  off = subscribeToast((x) => toasts.push(x.message));
  vi.spyOn(api, "getDatabase").mockResolvedValue(DB);
  vi.spyOn(api, "listBackups").mockResolvedValue([]);
  vi.spyOn(api, "getBackupUsage").mockResolvedValue({ pools: [] } as never);
  vi.spyOn(api, "listDestinations").mockResolvedValue([]);
  vi.spyOn(api, "listRestores").mockResolvedValue([]);
  vi.spyOn(api, "listRestoreTestRuns").mockResolvedValue([]);
  vi.spyOn(api, "getRestoreTest").mockResolvedValue({ databaseId: "d1", name: "main-db", engine: "POSTGRES", mode: "default", active: false, cron: null, intervalHours: null, scheduleFrom: "default", nextRun: null, teamEnabled: false });
  vi.spyOn(api, "listDatabases").mockResolvedValue([]);
  vi.spyOn(api, "previewSchedule").mockResolvedValue({ valid: true, timezone: "UTC", nextRuns: [], minGapSeconds: 86400 });
});
afterEach(() => {
  tab.now = "tab=backups";
  off();
  vi.restoreAllMocks();
});

const show = () =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ConfirmProvider>
          <DatabaseDetailPage />
        </ConfirmProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

describe("DatabaseDetailPage — backup feedback", () => {
  it("Backup now toasts the outcome of the finished run", async () => {
    vi.spyOn(api, "backupNow").mockResolvedValue({ id: "b1", status: "SUCCESS" } as Backup);
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Backup now" }));
    await waitFor(() => expect(toasts).toContain("Backup completed"));
  });

  it("a backup whose server went away is not called completed", async () => {
    vi.spyOn(api, "backupNow").mockResolvedValue({ id: "b1", status: "RUNNING" } as Backup);
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Backup now" }));
    await waitFor(() => expect(toasts.some((x) => /may still be running/.test(x))).toBe(true));
    expect(toasts).not.toContain("Backup completed");
  });

  it("a backup or restore that still runs shows its progress, also when the page is opened again", async () => {
    vi.spyOn(api, "listBackups").mockResolvedValue([{ id: "b1", status: "RUNNING", createdAt: new Date().toISOString() }] as never);
    vi.spyOn(api, "listRestores").mockResolvedValue([{ id: "r1", kind: "FULL", status: "RUNNING", createdAt: new Date().toISOString() }] as never);
    show();
    expect(await screen.findByRole("progressbar", { name: "Backup running" })).toBeTruthy();
    expect(await screen.findByRole("progressbar", { name: "Restore running" })).toBeTruthy();
  });

  it("saving the backup policy toasts", async () => {
    vi.spyOn(api, "setBackupConfig").mockResolvedValue({} as never);
    show();
    fireEvent.click((await screen.findAllByRole("button", { name: "Save" }))[0]);
    await waitFor(() => expect(toasts).toContain("Backup schedule saved"));
  });
});

describe("DatabaseDetailPage — SFTP destinations and point-in-time recovery", () => {
  const dests = [
    { id: "s3", name: "Bucket", type: "S3", teamId: "t1", encryptionEnabled: true, canWrite: true },
    { id: "sf", name: "Box", type: "SFTP", teamId: "t1", encryptionEnabled: true, canWrite: true },
  ] as never;
  const pitr = (destinationType: string) => ({ enabled: false, state: "OFF", enabledAt: null, destinationType, needsBaseBackup: false }) as never;

  it("says why PITR cannot be switched on while backups go to SFTP", async () => {
    vi.spyOn(api, "getDatabase").mockResolvedValue({ ...DB, teamId: "t1", backupDestinationId: "sf" });
    vi.spyOn(api, "listDestinations").mockResolvedValue(dests);
    vi.spyOn(api, "getDatabasePitr").mockResolvedValue(pitr("LOCAL"));
    show();
    expect(await screen.findByText(/Point-in-time recovery cannot use SFTP/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Enable PITR" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/archived WAL offers no protection/)).toBeNull();
  });

  it("does not offer SFTP as the destination of a database with PITR on", async () => {
    vi.spyOn(api, "getDatabase").mockResolvedValue({ ...DB, teamId: "t1", pitrEnabled: true, backupDestinationId: "s3" });
    vi.spyOn(api, "listDestinations").mockResolvedValue(dests);
    vi.spyOn(api, "getDatabasePitr").mockResolvedValue(pitr("S3"));
    show();
    expect(await screen.findByRole("option", { name: "Bucket" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Box" })).toBeNull();
    expect(screen.getByText(/SFTP storage is not offered/)).toBeTruthy();
  });
});

describe("DatabaseDetailPage: erase all data", () => {
  const settings = { ...DB, teamId: "t1", serverId: "s1", hostPort: null, volumes: [], env: {}, configFileSupported: false, healthCmd: null, memoryMb: null, cpus: null } as unknown as Database;
  beforeEach(() => {
    tab.now = "tab=settings";
  });

  it("asks for the database's name, names the last backup and sends the name along", async () => {
    vi.spyOn(api, "getDatabase").mockResolvedValue(settings);
    const reset = vi.spyOn(api, "resetDatabase").mockResolvedValue({ ...settings, status: "RUNNING" });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Erase data" }));
    expect(await screen.findByText(/This database has no backup/)).toBeTruthy();
    fireEvent.change(screen.getByRole("dialog").querySelector("input")!, { target: { value: "main-db" } });
    const buttons = screen.getByRole("dialog").querySelectorAll("button");
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(reset).toHaveBeenCalledWith("d1", "main-db"));
    await waitFor(() => expect(toasts).toContain("The data is erased and the database is running"));
  });

  it("is off with the reason while point-in-time recovery is on, and absent for a database that was never started", async () => {
    vi.spyOn(api, "getDatabase").mockResolvedValue({ ...settings, pitrEnabled: true });
    show();
    expect(((await screen.findByRole("button", { name: "Erase data" })) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Turn point-in-time recovery off first.")).toBeTruthy();
    cleanup();
    qc.clear();
    vi.spyOn(api, "getDatabase").mockResolvedValue({ ...settings, status: "NEW" });
    show();
    expect(await screen.findByText("Delete this database")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Erase data" })).toBeNull();
  });
});
