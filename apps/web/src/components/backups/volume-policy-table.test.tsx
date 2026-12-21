import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../../i18n/provider";
import { api } from "../../lib/api";
import { VolumePolicyTable } from "./volume-policy-table";
import type { VolumeBackupPolicy } from "../../lib/types";

const pol = (over: Partial<VolumeBackupPolicy>): VolumeBackupPolicy => ({
  volumeName: "media", enabled: true, intervalHours: null, cron: null, retention: null, retentionDays: null, maxSizeGb: null, ...over,
});

const volumes = [{ name: "data", path: "/data" }, { name: "media", path: "/m" }, { name: "cache", path: "/c" }];

function show(policies: VolumeBackupPolicy[], vols: Parameters<typeof VolumePolicyTable>[0]["volumes"] = volumes) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <VolumePolicyTable appId="a1" volumes={vols} policies={policies} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(api, "putVolumePolicy").mockResolvedValue(pol({}));
  vi.spyOn(api, "deleteVolumePolicy").mockResolvedValue({ ok: true });
  vi.spyOn(api, "previewSchedule").mockResolvedValue({ valid: true, timezone: "UTC", nextRuns: ["2026-11-16T03:00:00Z"], minGapSeconds: 86400 });
});
afterEach(() => { vi.restoreAllMocks(); cleanup(); });

describe("VolumePolicyTable disabled badge", () => {
  it("shows a Disabled badge only on rows whose policy is switched off", () => {
    show([pol({ volumeName: "cache", enabled: false }), pol({ volumeName: "media", cron: "0 4 * * *" })]);
    expect(screen.getAllByText("Disabled")).toHaveLength(1);
  });
});

describe("VolumePolicyTable", () => {
  it("one row per volume: inherits, custom cron / interval, or off", () => {
    show([pol({ volumeName: "media", cron: "0 4 * * *" }), pol({ volumeName: "cache", enabled: false })]);
    const rows = screen.getAllByText(/Inherits the app schedule|Custom:|Off/).map((e) => e.textContent);
    expect(rows).toEqual(["Inherits the app schedule", "Custom: 0 4 * * *", "Off"]);
  });

  it("interval policies read 'every Nh'", () => {
    show([pol({ volumeName: "data", intervalHours: 6 })]);
    expect(screen.getByText("Custom: every 6h")).toBeTruthy();
  });

  it("Edit opens a modal; saving a custom cron policy PUTs the policy with null for the unused interval", async () => {
    show([]);
    fireEvent.click(screen.getByRole("button", { name: "Edit media" }));
    expect(screen.getByRole("dialog", { name: "Policy for media" })).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Use a custom schedule for this volume"));
    fireEvent.click(screen.getByLabelText("Cron expression"));
    fireEvent.change(screen.getByLabelText("Max total size (GB)"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save policy" }));
    await waitFor(() => expect(api.putVolumePolicy).toHaveBeenCalled());
    expect(api.putVolumePolicy).toHaveBeenCalledWith("a1", "media", {
      enabled: true, intervalHours: null, cron: "0 3 * * *", retention: null, retentionDays: null, maxSizeGb: 5,
    });
  });

  it("without a custom schedule the policy inherits the app schedule (both null)", async () => {
    show([]);
    fireEvent.click(screen.getByRole("button", { name: "Edit data" }));
    fireEvent.change(screen.getByLabelText("Keep (copies)"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save policy" }));
    await waitFor(() => expect(api.putVolumePolicy).toHaveBeenCalled());
    expect(api.putVolumePolicy).toHaveBeenCalledWith("a1", "data", expect.objectContaining({ intervalHours: null, cron: null, retention: 2 }));
  });

  it("Reset to inherit is offered only where a policy exists and deletes it", async () => {
    show([pol({ volumeName: "media", cron: "0 4 * * *" })]);
    expect(screen.queryByRole("button", { name: "Reset to inherit data" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reset to inherit media" }));
    await waitFor(() => expect(api.deleteVolumePolicy).toHaveBeenCalledWith("a1", "media"));
  });
});

describe("VolumePolicyTable: a compose app's volumes are an opt-in choice", () => {
  const composeVols = [{ name: "pgdata", path: "/d", optional: true as const }, { name: "uploads", path: "/u", optional: true as const }];

  it("every volume starts unticked and reads as not chosen, with nothing to edit", () => {
    show([], composeVols);
    expect((screen.getByLabelText("Back up this volume pgdata") as HTMLInputElement).checked).toBe(false);
    expect(screen.getAllByText("Not backed up: not chosen")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Edit pgdata" })).toBeNull();
  });

  it("ticking a volume writes an enabled policy that inherits the app schedule", async () => {
    show([], composeVols);
    fireEvent.click(screen.getByLabelText("Back up this volume pgdata"));
    await waitFor(() => expect(api.putVolumePolicy).toHaveBeenCalledWith("a1", "pgdata", { enabled: true, intervalHours: null, cron: null, retention: null, retentionDays: null, maxSizeGb: null }));
  });

  it("an enabled policy shows ticked and editable; clearing the tick keeps its schedule and switches it off", async () => {
    show([pol({ volumeName: "uploads", cron: "0 4 * * *" })], composeVols);
    const box = screen.getByLabelText("Back up this volume uploads") as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(screen.getByRole("button", { name: "Edit uploads" })).toBeTruthy();
    fireEvent.click(box);
    await waitFor(() => expect(api.putVolumePolicy).toHaveBeenCalledWith("a1", "uploads", expect.objectContaining({ enabled: false, cron: "0 4 * * *" })));
  });

  it("a disabled policy is a volume chosen out: unticked, like one never chosen", () => {
    show([pol({ volumeName: "uploads", enabled: false })], composeVols);
    expect((screen.getByLabelText("Back up this volume uploads") as HTMLInputElement).checked).toBe(false);
  });

  it("a plain app's volumes have no such choice", () => {
    show([]);
    expect(screen.queryByLabelText(/Back up this volume/)).toBeNull();
  });
});
