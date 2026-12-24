import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../i18n/provider";
import { ToastProvider } from "../toast";
import { PolicyCard } from "./policy-card";
import { PolicyForm } from "./policy-form";
import { RestorePanel } from "./restore-panel";
import { RunPanel } from "./run-panel";
import { api } from "../../lib/api";
import type { ObkBucketStat, ObkPolicyView, ObkRunView } from "../../lib/types";

afterEach(cleanup);
const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><ToastProvider>{ui}</ToastProvider></I18nProvider></QueryClientProvider>);

const stat = (o: Partial<ObkBucketStat> = {}): ObkBucketStat => ({
  bucket: "uploads", status: "ok", srcObjects: 90000, srcBytes: 4_600_000_000, uploaded: 120, uploadedBytes: 5_000_000, deleted: 2, skipped: 0, failed: 0, kept: 89880, dstObjects: 90000, dstBytes: 4_700_000_000,
  manifestObjects: 90000, manifestBytes: 4_600_000_000, manifestState: "ok", verified: { sampled: 5, ok: 5, md5Checked: 5 }, errorCode: null, issues: [], ...o,
});
const run = (o: Partial<ObkRunView> = {}): ObkRunView => ({
  id: "r1", policyId: "p1", kind: "BACKUP", trigger: "schedule", status: "SUCCESS", startedAt: new Date(Date.now() - 3_600_000).toISOString(), finishedAt: new Date(Date.now() - 3_000_000).toISOString(),
  stats: { buckets: [stat()], lifecycle: "ok", progress: null, issues: [] }, error: null, ...o,
});
const policy = (o: Partial<ObkPolicyView> = {}): ObkPolicyView => ({
  id: "p1", name: "xcinex storage", teamId: "t1", serverId: "s1", serverName: "xcinex prod", appId: "a1", appName: "minio-xcinex", sourceService: null, sourcePort: 9000, buckets: ["uploads"], destinationId: "d1", destinationName: "Hetzner",
  targetBucket: "tugra-objbk", targetPrefix: "t1/xcinex-prod/", cron: "0 1 * * *", nextRun: "2026-12-04T01:00:00.000Z", enabled: true, uploadLimitMiBps: 20, lastRunAt: new Date().toISOString(), lastStatus: "SUCCESS",
  latestRun: run(), canWrite: true, createdAt: "", updatedAt: "", ...o,
});

describe("PolicyCard (the list)", () => {
  it("shows source, destination, target bucket, schedule, speed, last run and the per-bucket verification", () => {
    wrap(<PolicyCard p={policy()} />);
    expect(screen.getByRole("link", { name: "xcinex storage" }).getAttribute("href")).toBe("/destinations/object-backups/p1");
    expect(screen.getAllByText("Verified").length).toBeGreaterThan(0);
    expect(screen.getByText("minio-xcinex · xcinex prod")).toBeTruthy();
    expect(screen.getByText("Hetzner")).toBeTruthy();
    expect(screen.getByText("tugra-objbk/t1/xcinex-prod/")).toBeTruthy();
    expect(screen.getByText("Every day at 01:00 UTC")).toBeTruthy();
    expect(screen.getByText("20 MiB/s")).toBeTruthy();
    expect(screen.getByText("2026-12-04 01:00 UTC")).toBeTruthy();
    const b = screen.getByTestId("obk-bucket-uploads");
    expect(within(b).getAllByText(/90,000 objects/, { selector: "div" })).toHaveLength(2); // source and backup agree
    expect(within(b).getByText("5 of 5 samples decrypted and matched")).toBeTruthy();
    expect(within(b).getByText(/Counts match/)).toBeTruthy();
  });

  it("an unfinished policy says so; a partial bucket shows its translated issue and the storage error class, never a raw code", () => {
    const { unmount } = wrap(<PolicyCard p={policy({ lastStatus: null, lastRunAt: null, latestRun: null, buckets: [], nextRun: null, enabled: false })} />);
    expect(screen.getByText("Not run yet")).toBeTruthy();
    expect(screen.getByText("Never run")).toBeTruthy();
    expect(screen.getByText("All buckets")).toBeTruthy();
    expect(screen.getByText("Paused")).toBeTruthy();
    expect(screen.queryByTestId("obk-bucket-results")).toBeNull();
    unmount();
    wrap(<PolicyCard p={policy({ lastStatus: "PARTIAL", latestRun: run({ status: "PARTIAL", stats: { buckets: [stat({ status: "partial", failed: 3, issues: ["upload-failed", "sample-mismatch"], verified: { sampled: 5, ok: 3, md5Checked: 5 }, errorCode: "access-denied" })], lifecycle: "ok", progress: null, issues: [] } }) })} />);
    expect(screen.getAllByText("Needs attention").length).toBeGreaterThan(1);
    expect(screen.getByText("Some objects could not be uploaded and will be retried next run.")).toBeTruthy();
    expect(screen.getByText("A sampled object did not decrypt or did not match the source size or checksum.")).toBeTruthy();
    expect(screen.getByText("Access denied by the storage.")).toBeTruthy();
    expect(screen.queryByText("upload-failed")).toBeNull();
    expect(screen.getByText("3 of 5 samples decrypted and matched")).toBeTruthy();
  });

  it("a failed run shows the translated reason", () => {
    wrap(<PolicyCard p={policy({ lastStatus: "FAILED", latestRun: run({ status: "FAILED", error: "no-credentials", stats: null }) })} />);
    expect(screen.getByText("No MinIO root user and password were found in the app's environment.")).toBeTruthy();
  });
});

describe("RunPanel (live progress)", () => {
  it("a running run shows the bucket progress and a bar; before the first report it says it is starting", () => {
    const { unmount } = wrap(<RunPanel run={run({ status: "RUNNING", finishedAt: null, stats: { buckets: [], lifecycle: "ok", progress: { bucket: "uploads", done: 250, total: 1000, bytes: 5 }, issues: [] } })} />);
    expect(screen.getByText("uploads: 250 of 1,000 objects")).toBeTruthy();
    expect((screen.getByTestId("obk-progress-bar") as HTMLElement).style.width).toBe("25%");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
    unmount();
    wrap(<RunPanel run={run({ status: "RUNNING", finishedAt: null, stats: { buckets: [], lifecycle: null, progress: null, issues: [] } })} />);
    expect(screen.getByText("Starting the helper on the server...")).toBeTruthy();
  });

  it("a restore run shows its counts", () => {
    wrap(<RunPanel run={run({ kind: "RESTORE", trigger: "manual", stats: { buckets: [], restore: { bucket: "uploads", total: 10, restored: 7, skipped: 2, failed: 1, bytes: 9 }, lifecycle: null, progress: null, issues: [] } })} />);
    expect(screen.getByText("7 restored, 2 skipped, 1 failed (10 matched)")).toBeTruthy();
    expect(screen.getByText(/Restore · Manual/)).toBeTruthy();
  });
});

describe("PolicyForm (create)", () => {
  const server = (o: Record<string, unknown> = {}) => ({ id: "s1", name: "xcinex prod", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["backup"], ...o });
  beforeEach(() => {
    vi.spyOn(api, "listObjectBackupSources").mockResolvedValue([{ appId: "a1", teamId: "t1", appName: "minio-xcinex", serverId: "s1", serverName: "xcinex prod", source: "COMPOSE", services: ["minio-xcinex"] }]);
    vi.spyOn(api, "listDestinations").mockResolvedValue([
      { id: "d1", name: "Hetzner", type: "S3", teamId: "t1", s3Bucket: "db-backups", s3Region: null, s3Endpoint: "fsn1.your-objectstorage.com", s3Prefix: null, encryptionEnabled: true, hasCredentials: true, role: "ADMIN", canWrite: true, createdAt: "" },
      { id: "d2", name: "Plain", type: "S3", teamId: "t1", s3Bucket: "x", s3Region: null, s3Endpoint: "e", s3Prefix: null, encryptionEnabled: false, hasCredentials: true, role: "ADMIN", canWrite: true, createdAt: "" },
    ] as never);
    vi.spyOn(api, "listServers").mockResolvedValue([server()] as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it("loads the buckets from the source, offers only encrypted destinations, and submits exactly the chosen policy", async () => {
    const probe = vi.spyOn(api, "listObjectBackupSourceBuckets").mockResolvedValue({ buckets: ["db-ledger", "uploads"], reachable: true, error: null });
    const onSubmit = vi.fn();
    wrap(<PolicyForm busy={false} onSubmit={onSubmit} />);
    await screen.findByRole("option", { name: "minio-xcinex (xcinex prod)" });
    const submit = screen.getByRole("button", { name: "Create object backup" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "xcinex storage" } });
    fireEvent.change(screen.getByLabelText("MinIO app"), { target: { value: "a1" } });
    await waitFor(() => expect((screen.getByLabelText("Backup storage") as HTMLSelectElement).options.length).toBeGreaterThan(1));
    const destOptions = [...(screen.getByLabelText("Backup storage") as HTMLSelectElement).options].map((o) => o.textContent);
    expect(destOptions).toContain("Hetzner");
    expect(destOptions).not.toContain("Plain"); // unencrypted storage is never offered
    fireEvent.change(screen.getByLabelText("Backup storage"), { target: { value: "d1" } });
    fireEvent.change(screen.getByLabelText("Target bucket"), { target: { value: "Tugra-ObjBk" } });
    fireEvent.click(screen.getByRole("button", { name: "Load buckets" }));
    await screen.findByText("db-ledger");
    expect(probe).toHaveBeenCalledWith({ appId: "a1", sourcePort: 9000, sourceService: null });
    fireEvent.click(screen.getByLabelText("uploads"));
    expect(screen.getByText("1 selected")).toBeTruthy();
    expect(screen.getByLabelText("Schedule (cron, UTC)")).toHaveProperty("value", "0 1 * * *");
    expect(screen.getByLabelText("Upload speed limit (MiB/s)")).toHaveProperty("value", "20");
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledWith(
      { name: "xcinex storage", sourceService: null, sourcePort: 9000, buckets: ["uploads"], destinationId: "d1", targetBucket: "tugra-objbk", cron: "0 1 * * *", enabled: true, uploadLimitMiBps: 20 },
      "a1",
    );
  });

  it("an offline server or one without the backup capability blocks the form with the usual explanation", async () => {
    vi.spyOn(api, "listServers").mockResolvedValue([server({ capabilities: [] })] as never);
    wrap(<PolicyForm busy={false} onSubmit={vi.fn()} />);
    await screen.findByRole("option", { name: "minio-xcinex (xcinex prod)" });
    fireEvent.change(screen.getByLabelText("MinIO app"), { target: { value: "a1" } });
    await waitFor(() => expect(screen.getByText(/capabilit/i)).toBeTruthy());
    expect((screen.getByRole("button", { name: "Create object backup" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Load buckets" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("an unreachable source shows the reason and keeps the choice empty (= all buckets)", async () => {
    vi.spyOn(api, "listObjectBackupSourceBuckets").mockResolvedValue({ buckets: [], reachable: false, error: "no-credentials" });
    wrap(<PolicyForm busy={false} onSubmit={vi.fn()} />);
    await screen.findByRole("option", { name: "minio-xcinex (xcinex prod)" });
    fireEvent.change(screen.getByLabelText("MinIO app"), { target: { value: "a1" } });
    fireEvent.click(screen.getByRole("button", { name: "Load buckets" }));
    await screen.findByText(/Could not list the buckets/);
    expect(screen.getByText("All buckets")).toBeTruthy();
  });

  it("editing keeps the source fixed and sends no app", async () => {
    const onSubmit = vi.fn();
    wrap(<PolicyForm initial={policy()} busy={false} onSubmit={onSubmit} />);
    expect(screen.getByLabelText("MinIO app")).toHaveProperty("readOnly", true);
    expect(screen.getByText(/cannot be changed/)).toBeTruthy();
    await waitFor(() => expect((screen.getByLabelText("Backup storage") as HTMLSelectElement).value).toBe("d1"));
    fireEvent.change(screen.getByLabelText("Upload speed limit (MiB/s)"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ uploadLimitMiBps: 5, targetBucket: "tugra-objbk", buckets: ["uploads"] });
  });
});

describe("RestorePanel (a page section, never a modal)", () => {
  it("restores into a NEW bucket by default and stays locked until the target bucket's name is typed", () => {
    const onRestore = vi.fn();
    wrap(<RestorePanel buckets={["uploads", "db-ledger"]} busy={false} disabled={false} onRestore={onRestore} />);
    const submit = screen.getByRole("button", { name: "Restore" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Backed-up bucket"), { target: { value: "uploads" } });
    expect((screen.getByLabelText("Restore into bucket") as HTMLInputElement).value).toBe("uploads-restored");
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Type the target bucket name to confirm"), { target: { value: "uploads" } });
    expect(submit.disabled).toBe(true); // the wrong text
    fireEvent.change(screen.getByLabelText("Type the target bucket name to confirm"), { target: { value: "uploads-restored" } });
    expect(submit.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Only objects under this folder (optional)"), { target: { value: "2026/" } });
    fireEvent.click(submit);
    expect(onRestore).toHaveBeenCalledWith({ bucket: "uploads", targetBucket: "uploads-restored", prefix: "2026/", overwrite: false, confirm: "uploads-restored" });
  });

  it("overwriting is an explicit, separate tick; changing the target clears the confirmation; a running backup locks the section", () => {
    const onRestore = vi.fn();
    const { unmount } = wrap(<RestorePanel buckets={["uploads"]} busy={false} disabled={false} onRestore={onRestore} />);
    fireEvent.click(screen.getByLabelText("Overwrite objects that already exist in the target bucket"));
    fireEvent.change(screen.getByLabelText("Type the target bucket name to confirm"), { target: { value: "uploads-restored" } });
    fireEvent.change(screen.getByLabelText("Restore into bucket"), { target: { value: "other-bucket" } });
    expect((screen.getByLabelText("Type the target bucket name to confirm") as HTMLInputElement).value).toBe("");
    fireEvent.change(screen.getByLabelText("Type the target bucket name to confirm"), { target: { value: "other-bucket" } });
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    expect(onRestore).toHaveBeenCalledWith(expect.objectContaining({ targetBucket: "other-bucket", overwrite: true }));
    unmount();
    wrap(<RestorePanel buckets={["uploads"]} busy={false} disabled onRestore={onRestore} />);
    fireEvent.change(screen.getByLabelText("Type the target bucket name to confirm"), { target: { value: "uploads-restored" } });
    expect((screen.getByRole("button", { name: "Restore" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
