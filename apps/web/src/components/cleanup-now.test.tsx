import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { ApiError, api } from "../lib/api";
import type { CleanupPreview, CleanupRunResult, FleetJob, ServerView } from "../lib/types";
import { CleanupNow } from "./cleanup-now";

const preview: CleanupPreview = {
  preparedAt: "2026-12-24T10:00:00.000Z",
  items: [
    { kind: "images", count: 2, bytes: 2 * 1024 ** 3 },
    { kind: "journal", count: null, bytes: null },
  ],
  totalBytes: 2 * 1024 ** 3,
  cacheKeepGb: 10,
  journalKeepMb: 500,
};
const server = (over: Partial<ServerView> = {}) => ({ id: "s1", name: "edge-a", status: "ONLINE", cleanupEnabled: true, ...over }) as ServerView;
const job = (over: Partial<FleetJob<CleanupRunResult>> = {}): FleetJob<CleanupRunResult> => ({
  id: "j1", kind: "cleanup", createdAt: new Date().toISOString(), total: 1, done: 0, failed: 0, skipped: [], items: [{ serverId: "s1", state: "running" }], ...over,
});
const ended = (result: CleanupRunResult) => job({ finishedAt: new Date().toISOString(), done: 1, failed: result.error ? 1 : 0, items: [{ serverId: "s1", state: result.error ? "failed" : "done", result }] });
/** The hub takes the cleanup and answers `then` when it is asked how it goes. */
const started = (then: FleetJob<CleanupRunResult>) => {
  vi.spyOn(api, "getFleetJob").mockResolvedValue(then as never);
  return vi.spyOn(api, "startCleanup").mockResolvedValue(job());
};
const tree = (s: ServerView, client: QueryClient) => (
  <QueryClientProvider client={client}>
    <I18nProvider>
      <CleanupNow server={s} />
    </I18nProvider>
  </QueryClientProvider>
);
const view = (s: ServerView) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { ...render(tree(s, client)), client };
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
beforeEach(() => {
  window.localStorage.clear();
  vi.spyOn(api, "cleanupState").mockResolvedValue({ askFirst: false, waiting: null });
});

describe("CleanupNow", () => {
  it("shows the shared progress view while the cleanup runs", async () => {
    vi.spyOn(api, "cleanupPreview").mockResolvedValue(preview);
    started(job({ items: [{ serverId: "s1", state: "running", log: "deleted: sha256:abc\n" }] }));
    view(server());
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove and free space" }));
    expect(await screen.findByRole("progressbar", { name: "Cleanup running" })).toBeInTheDocument();
    expect(await screen.findByText(/deleted: sha256:abc/)).toBeInTheDocument();
    expect(screen.getByText(/keeps running/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cleaning…" })).toBeDisabled();
  });

  it("a cleanup started before the page was left is found again, and what it freed stays until it is closed", async () => {
    window.localStorage.setItem("tugra.fleetJob.cleanup:s1", "j1");
    vi.spyOn(api, "getFleetJob").mockResolvedValue(ended({ reclaimed: "2GB" }) as never);
    view(server());
    expect(await screen.findByText("Reclaimed 2GB.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByText("Reclaimed 2GB.")).toBeNull());
    expect(window.localStorage.getItem("tugra.fleetJob.cleanup:s1")).toBeNull();
  });

  it("says when the automatic cleanup was put off, and why", async () => {
    vi.spyOn(api, "cleanupState").mockResolvedValue({ askFirst: false, waiting: null, deferred: { at: "2026-12-28T03:00:00.000Z", reason: "busy" } });
    view(server());
    expect(await screen.findByText(/put off/)).toHaveTextContent(/It is tried again by itself/);
  });

  it("a server where something builds keeps the list on the screen; it is not asked for a new one", async () => {
    const look = vi.spyOn(api, "cleanupPreview").mockResolvedValue(preview);
    vi.spyOn(api, "startCleanup").mockRejectedValue(new ApiError(409, "a deployment is running on this server", "server_busy"));
    view(server());
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove and free space" }));
    expect(await screen.findByText(/a deployment is running on this server/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove and free space" })).toBeEnabled();
    expect(look).toHaveBeenCalledTimes(1);
  });

  it("why a cleanup failed is written", async () => {
    window.localStorage.setItem("tugra.fleetJob.cleanup:s1", "j1");
    vi.spyOn(api, "getFleetJob").mockResolvedValue(ended({ error: "no space left on device" }) as never);
    view(server());
    expect(await screen.findByText(/no space left on device/)).toBeInTheDocument();
  });

  it("shows what would be removed first and cleans only after the confirmation", async () => {
    vi.spyOn(api, "cleanupPreview").mockResolvedValue(preview);
    const clean = started(ended({ reclaimed: "2GB" }));
    view(server());
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    expect(await screen.findByText("Expected to free about 2.0 GiB")).toBeInTheDocument();
    expect(screen.getByText("size not known")).toBeInTheDocument();
    expect(clean).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove and free space" }));
    await waitFor(() => expect(clean).toHaveBeenCalledWith("s1", undefined));
  });

  it("names the unused volumes and confirms exactly that list", async () => {
    const name = "a".repeat(64);
    const withVolumes: CleanupPreview = { ...preview, items: [...preview.items, { kind: "volumes", count: 1, bytes: null }], volumes: { state: "listed", total: 3, candidates: [{ name, createdAt: "2026-12-20T10:00:00Z" }] } };
    vi.spyOn(api, "cleanupPreview").mockResolvedValue(withVolumes);
    const clean = started(ended({ reclaimed: "2GB", volumes: { removed: 1, left: 0 } }));
    view(server({ cleanupVolumes: true }));
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    expect(await screen.findByText(name)).toBeInTheDocument();
    expect(screen.getByText(/2 more were found/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove and free space" }));
    await waitFor(() => expect(clean).toHaveBeenCalledWith("s1", withVolumes.preparedAt));
    expect(await screen.findByText("Reclaimed 2GB. Unused volumes: 1 removed, 0 kept.")).toBeInTheDocument();
  });

  it("when the list is no longer the one the hub kept, the present one is shown", async () => {
    const listed = { state: "listed" as const, total: 1, candidates: [{ name: "a".repeat(64), createdAt: "2026-12-20T10:00:00Z" }] };
    const look = vi.spyOn(api, "cleanupPreview").mockResolvedValue({ ...preview, volumes: listed });
    vi.spyOn(api, "startCleanup").mockRejectedValue(new ApiError(409, "look again"));
    view(server({ cleanupVolumes: true }));
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove and free space" }));
    expect(await screen.findByText(/look again/)).toBeInTheDocument();
    await waitFor(() => expect(look).toHaveBeenCalledTimes(2));
  });

  it("says why volumes stay when the agent is too old, and cleans up the rest", async () => {
    vi.spyOn(api, "cleanupPreview").mockResolvedValue({ ...preview, volumes: { state: "agent_outdated", total: 0, candidates: [] } });
    const clean = started(ended({ reclaimed: "2GB" }));
    view(server({ cleanupVolumes: true }));
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    expect(await screen.findByText(/Update the agent to include them/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove and free space" }));
    await waitFor(() => expect(clean).toHaveBeenCalledWith("s1", undefined));
  });

  it("a list shown before the settings changed is taken away", async () => {
    vi.spyOn(api, "cleanupPreview").mockResolvedValue(preview);
    const shown = view(server({ cleanupVolumes: false }));
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    expect(await screen.findByRole("button", { name: "Remove and free space" })).toBeInTheDocument();
    shown.rerender(tree(server({ cleanupVolumes: true }), shown.client));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove and free space" })).toBeNull());
  });

  it("a server whose list cannot be read can still be cleaned", async () => {
    vi.spyOn(api, "cleanupPreview").mockRejectedValue(new Error("timed out"));
    const clean = started(ended({ reclaimed: "2GB" }));
    view(server());
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    fireEvent.click(await screen.findByRole("button", { name: "Clean without the list" }));
    await waitFor(() => expect(clean).toHaveBeenCalledWith("s1", undefined));
  });

  it("a waiting cleanup is approved with the time of the preview that is shown, or dismissed", async () => {
    vi.spyOn(api, "cleanupState").mockResolvedValue({ askFirst: true, waiting: preview });
    const approve = started(ended({}));
    const dismiss = vi.spyOn(api, "dismissCleanup").mockResolvedValue({ ok: true });
    view(server());
    fireEvent.click(await screen.findByRole("button", { name: "Approve and clean" }));
    await waitFor(() => expect(approve).toHaveBeenCalledWith("s1", preview.preparedAt));
    await waitFor(() => expect((screen.getByRole("button", { name: "Dismiss" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith("s1"));
  });

  it("switches the mode without changing whether the schedule is on", async () => {
    const save = vi.spyOn(api, "setCleanupConfig").mockResolvedValue({ ok: true });
    view(server({ cleanupEnabled: false }));
    fireEvent.click(await screen.findByRole("radio", { name: /Ask first/ }));
    await waitFor(() => expect(save).toHaveBeenCalledWith("s1", { enabled: false, askFirst: true }));
  });

  it("does nothing while the agent is offline", () => {
    view(server({ status: "OFFLINE" }));
    expect((screen.getByRole("button", { name: "Clean up now" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
