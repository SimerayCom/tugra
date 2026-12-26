import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import type { CleanupPreview, ServerView } from "../lib/types";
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
const server = (over: Partial<ServerView> = {}) => ({ id: "s1", status: "ONLINE", cleanupEnabled: true, ...over }) as ServerView;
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
  vi.spyOn(api, "cleanupState").mockResolvedValue({ askFirst: false, waiting: null });
});

describe("CleanupNow", () => {
  it("shows the shared progress view while the cleanup runs", async () => {
    vi.spyOn(api, "cleanupPreview").mockResolvedValue(preview);
    vi.spyOn(api, "cleanupServer").mockReturnValue(new Promise<never>(() => undefined));
    view(server());
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove and free space" }));
    expect(await screen.findByRole("progressbar", { name: "Cleanup running" })).toBeInTheDocument();
  });

  it("shows what would be removed first and cleans only after the confirmation", async () => {
    vi.spyOn(api, "cleanupPreview").mockResolvedValue(preview);
    const clean = vi.spyOn(api, "cleanupServer").mockResolvedValue({ ok: true, reclaimed: "2GB", output: "" });
    view(server());
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    expect(await screen.findByText("Expected to free about 2.0 GiB")).toBeInTheDocument();
    expect(screen.getByText("size not known")).toBeInTheDocument();
    expect(clean).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove and free space" }));
    await waitFor(() => expect(clean).toHaveBeenCalledWith("s1"));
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
    const clean = vi.spyOn(api, "cleanupServer").mockResolvedValue({ ok: true, reclaimed: "2GB", output: "" });
    view(server());
    fireEvent.click(screen.getByRole("button", { name: "Clean up now" }));
    fireEvent.click(await screen.findByRole("button", { name: "Clean without the list" }));
    await waitFor(() => expect(clean).toHaveBeenCalledWith("s1"));
  });

  it("a waiting cleanup is approved with the time of the preview that is shown, or dismissed", async () => {
    vi.spyOn(api, "cleanupState").mockResolvedValue({ askFirst: true, waiting: preview });
    const approve = vi.spyOn(api, "approveCleanup").mockResolvedValue({ ok: true, reclaimed: "", output: "" });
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
