import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { AppFilesCard } from "./app-files-card";
import { api } from "../lib/api";
import { filesApi } from "../lib/files-api";
import type { FileEntry } from "../lib/types";

afterEach(cleanup);
beforeEach(() => vi.restoreAllMocks());

const meta = {
  capabilities: { files: true, filesWrite: true, terminal: true, fs2: true },
  volumes: [{ name: "data", path: "/data", writable: true }],
  container: { available: true, writable: true, names: [] },
  canTerminal: true,
  limits: { maxTransferBytes: 1000, maxEditBytes: 100 },
};

/** Opens the permissions dialog of one folder; `perm` is what only a current agent's listing carries. */
async function open(statMode: string, perm: string | undefined, after = statMode) {
  const entry: FileEntry = { name: "shared", type: "dir", size: 0, mode: "drwxrwxr-x", mtime: 1, ...(perm ? { perm } : {}) };
  vi.spyOn(api, "listAppFiles").mockResolvedValue({ entries: [entry], truncated: false });
  vi.spyOn(filesApi, "filesMeta").mockResolvedValue(meta as never);
  vi.spyOn(filesApi, "statFile").mockResolvedValue({ mode: statMode } as never);
  const chmod = vi.spyOn(filesApi, "chmod").mockResolvedValue({ mode: after } as never);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <AppFilesCard id="a1" volumes={[{ name: "data", path: "/data" }]} canWrite />
      </I18nProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("shared");
  await waitFor(() => expect(filesApi.filesMeta).toHaveBeenCalled());
  fireEvent.click(await screen.findByRole("button", { name: "Actions for shared" }));
  await waitFor(() => expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: "Permissions" })).toBeTruthy());
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Permissions" }));
  await screen.findByLabelText("Octal mode");
  return chmod;
}
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));
const sent = (mode: string) => ["a1", expect.anything(), "shared", mode, { acknowledgeRisk: false }];

describe("permissions dialog and special bits", () => {
  it("shows the bits the entry has and keeps them on save", async () => {
    const chmod = await open("2775", "2775", "2770");
    expect(screen.getByText("Special bits on this entry: setgid (mode 2775). They are kept unless you remove them.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Octal mode"), { target: { value: "0770" } });
    save();
    await waitFor(() => expect(chmod).toHaveBeenCalledWith(...sent("0770")));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("removes them only when asked, with the five-digit mode", async () => {
    const chmod = await open("3775", "3775", "0775");
    fireEvent.click(screen.getByLabelText("Remove setgid, sticky"));
    save();
    await waitFor(() => expect(chmod).toHaveBeenCalledWith(...sent("00775")));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says so when a bit that should have stayed is gone afterwards", async () => {
    await open("2775", "2775", "0775");
    save();
    expect((await screen.findByRole("alert")).textContent).toBe("Saved, but the system cleared setgid on this entry.");
  });

  it("claims nothing with an older agent, and sends the mode as before", async () => {
    const chmod = await open("2775", undefined, "0775");
    expect(screen.queryByText(/Special bits on|Remove setgid/)).toBeNull();
    save();
    await waitFor(() => expect(chmod).toHaveBeenCalledWith(...sent("0775")));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
