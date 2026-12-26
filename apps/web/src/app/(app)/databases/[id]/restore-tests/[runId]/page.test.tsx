import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../../../i18n/provider";
import { api } from "../../../../../../lib/api";
import type { RestoreTestDetail, RestoreTestRun } from "../../../../../../lib/restore-tests";

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "d1", runId: "r1" }), useRouter: () => ({ push: nav.push, replace: vi.fn() }), usePathname: () => "/databases/d1/restore-tests/r1", useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
import RestoreTestRunPage from "./page";

const base: RestoreTestRun = { id: "r1", result: "passed", reason: null, needBytes: null, freeBytes: null, startedAt: "2026-12-20T03:00:00.000Z", durationMs: 75_000, backupId: "b1", scheduled: true };
const run = (o: Partial<RestoreTestDetail> = {}): RestoreTestDetail => ({
  ...base,
  database: { id: "d1", name: "orders-pg", engine: "POSTGRES" },
  backup: { id: "b1", filename: "orders.dump.gz", sizeBytes: "1048576", createdAt: "2026-12-20T02:00:00.000Z", place: "remote", destination: "offsite" },
  steps: [
    { key: "start", state: "done", ms: 10_000 },
    { key: "restore", state: "done", ms: 50_000 },
    { key: "check", state: "done", ms: 2_000 },
    { key: "remove", state: "done", ms: 5_000 },
  ],
  checked: { compared: true, databases: 2, tables: 9 },
  canWrite: true,
  output: null,
  ...o,
});
const show = (detail: RestoreTestDetail, runs: RestoreTestRun[] = [base]) => {
  vi.spyOn(api, "getRestoreTestRun").mockResolvedValue(detail);
  vi.spyOn(api, "listRestoreTestRuns").mockResolvedValue(runs);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><RestoreTestRunPage /></I18nProvider>
    </QueryClientProvider>,
  );
};
beforeEach(() => nav.push.mockClear());
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("the result of a restore test", () => {
  it("passed: every step with its time, what was compared, the limits, and the way to the existing restore", async () => {
    show(run());
    expect(await screen.findByRole("heading", { name: "This backup restores" })).toBeInTheDocument();
    const steps = within(screen.getByRole("list", { name: "Steps" })).getAllByRole("listitem");
    expect(steps.map((s) => s.textContent)).toEqual([expect.stringMatching(/temporary database.*Done.*10s/), expect.stringMatching(/restore the backup.*Done.*50s/), expect.stringMatching(/Compare.*Done.*2s/), expect.stringMatching(/Remove.*Done.*5s/)]);
    expect(screen.getByText(/2 databases, 9 tables/)).toBeInTheDocument();
    expect(screen.getByText(/does not check that your data is logically correct/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Restore this backup" })).toHaveAttribute("href", "/databases/d1?tab=backups");
  });

  it("failed: says which part, offers a new backup first, and keeps the raw output closed", async () => {
    const { container } = show(run({ result: "failed", reason: "check", output: "TUGRA_VERIFY_MISMATCH shop" }));
    expect(await screen.findByRole("heading", { name: "This backup did not restore" })).toBeInTheDocument();
    expect(screen.getByText(/does not hold what the live database holds/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back up now" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Restore this backup" })).toBeNull();
    expect(container.querySelector("details")!.open).toBe(false);
  });

  it("skipped and interrupted are never worded as a pass or a failure of the backup", async () => {
    show(run({ result: "skipped", reason: "no_disk", needBytes: 3 * 1024 ** 3, freeBytes: 1024 ** 3, durationMs: null, steps: [], checked: null }));
    expect(await screen.findByRole("heading", { name: "This backup was not tested" })).toBeInTheDocument();
    expect(screen.getByText(/did not have enough free disk.*was free/)).toBeInTheDocument();
    cleanup();
    show(run({ result: "interrupted", steps: [] }));
    expect(await screen.findByText(/says nothing about the backup/)).toBeInTheDocument();
  });

  it("a reader gets the result without a button, the output or a way to copy it", async () => {
    show(run({ result: "failed", reason: "restore", canWrite: false }));
    expect(await screen.findByText(/Your role can view this but not change it/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText("Raw output")).toBeNull();
  });

  it("lists the past runs with the skipped ones, and testing again opens the new run", async () => {
    show(run(), [base, { ...base, id: "s1", result: "skipped", reason: "server_offline", durationMs: null }, { ...base, id: "r0", result: "failed", reason: "restore" }]);
    const rows = within(await screen.findByRole("list", { name: "Past tests" })).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent(/Skipped.*Server offline.*On schedule/);
    expect(within(rows[1]).getByRole("link")).toHaveAttribute("href", "/databases/d1/restore-tests/s1");
    expect(screen.getByRole("img", { name: "1 passed, 1 failed, 1 without a result" })).toBeInTheDocument();
    vi.spyOn(api, "verifyLatestBackup").mockResolvedValue({ id: "r2", status: "SUCCESS" } as never);
    fireEvent.click(screen.getByRole("button", { name: "Test again" }));
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith("/databases/d1/restore-tests/r2"));
  });
});
