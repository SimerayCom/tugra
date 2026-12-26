import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import type { RetireView } from "@tugra/shared";
import { I18nProvider } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import type { BackupDestination } from "../lib/types";
import { ConfirmProvider } from "./confirm";
import { CoolifyRetireSection } from "./coolify-retire-section";

afterEach(cleanup);
const SHA = "c".repeat(64);
const view = (over: Partial<RetireView> = {}): RetireView => ({
  id: "r1",
  serverId: "s1",
  status: "RETIRED",
  destinationId: "d1",
  backupStamp: "20261203T091000Z",
  backup: [
    { file: "coolify-db.dump", bytes: 2 * 1024 * 1024, sha256: SHA, verified: true },
    { file: "coolify-ssh.tar", bytes: 10240, sha256: SHA, verified: true },
  ],
  hostCopy: "/root/tugra-backups/coolify-retire/20261203T091000Z",
  failureCode: null,
  undoable: true,
  key: null,
  retiredAt: "2026-12-03T09:12:00Z",
  undoneAt: null,
  createdAt: "2026-12-03T09:10:00Z",
  ...over,
});
const dest = (over: Partial<BackupDestination>): BackupDestination =>
  ({ id: "d1", name: "nbg1-encrypted", type: "S3", teamId: "t0", s3Bucket: "b", s3Region: "nbg1", s3Endpoint: "e", s3Prefix: null, encryptionEnabled: true, hasCredentials: true, role: "OWNER", canWrite: true, createdAt: "2026-12-01T00:00:00Z", ...over }) as BackupDestination;

let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.restoreAllMocks();
});
const show = (online = true) =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ConfirmProvider>
          <CoolifyRetireSection serverId="s1" serverName="edge-box" online={online} />
        </ConfirmProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

const typeAndRetire = async () => {
  const btn = (await screen.findByRole("button", { name: "Retire from Coolify" })) as HTMLButtonElement;
  await waitFor(() => expect(btn.disabled).toBe(false));
  fireEvent.click(btn);
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "edge-box" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Retire from Coolify" }));
};

describe("CoolifyRetireSection", () => {
  it("offers only S3 destinations with encryption on, and starts after the server's name is typed", async () => {
    vi.spyOn(api, "coolifyRetireLatest").mockResolvedValue(null);
    vi.spyOn(api, "listDestinations").mockResolvedValue([dest({ id: "plain", name: "plain-s3", encryptionEnabled: false }), dest({ id: "local", name: "disk", type: "LOCAL" } as Partial<BackupDestination>), dest({})]);
    const start = vi.spyOn(api, "coolifyRetireStart").mockResolvedValue(view({ status: "BACKING_UP", backup: [], undoable: false, retiredAt: null }));
    show();
    await typeAndRetire();
    // one usable destination: no picker, it is the one used
    expect(screen.queryByRole("combobox")).toBeNull();
    await waitFor(() => expect(start).toHaveBeenCalledWith("s1", { confirm: "edge-box", destinationId: "d1" }));
    expect(await screen.findByText("Backing up")).toBeTruthy();
  });

  it("without a usable destination it says what to add and offers nothing to press", async () => {
    vi.spyOn(api, "coolifyRetireLatest").mockResolvedValue(null);
    vi.spyOn(api, "listDestinations").mockResolvedValue([dest({ encryptionEnabled: false })]);
    show();
    expect(await screen.findByText("Add an S3 backup destination with encryption on first.")).toBeTruthy();
    expect(((await screen.findByRole("button", { name: "Retire from Coolify" })) as HTMLButtonElement).disabled).toBe(true);
  });

  it("a retired server shows the verified backup, where the host copy is, and offers Undo", async () => {
    vi.spyOn(api, "coolifyRetireLatest").mockResolvedValue(view());
    vi.spyOn(api, "listDestinations").mockResolvedValue([dest({})]);
    const undo = vi.spyOn(api, "coolifyRetireUndo").mockResolvedValue(view({ status: "UNDONE", undoable: false, undoneAt: "2026-12-03T10:00:00Z" }));
    show();
    expect(await screen.findByText("Retired")).toBeTruthy();
    expect(screen.getAllByText("Verified")).toHaveLength(2);
    expect(screen.getByText(/\/root\/tugra-backups\/coolify-retire\/20261203T091000Z/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retire from Coolify" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    const confirmButtons = await screen.findAllByRole("button", { name: "Undo" });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    await waitFor(() => expect(undo).toHaveBeenCalledWith("r1"));
    expect(await screen.findByText("Put back")).toBeTruthy();
  });

  it("a backup that did not read back says nothing in Coolify changed; a refusal says why in words", async () => {
    vi.spyOn(api, "coolifyRetireLatest").mockResolvedValue(view({ status: "FAILED", failureCode: "backup_unverified", undoable: false, retiredAt: null }));
    vi.spyOn(api, "listDestinations").mockResolvedValue([dest({})]);
    vi.spyOn(api, "coolifyRetireStart").mockRejectedValue(new ApiError(409, "check the server first", "check_first"));
    show();
    expect(await screen.findByText("The backup did not read back the same. Nothing in Coolify was changed.")).toBeTruthy();
    await typeAndRetire();
    expect(await screen.findByText("Check the server first: its checklist must be complete.")).toBeTruthy();
  });

  it("on a retired server it takes Coolify's key off after the name is typed, and shows what the server now does with it", async () => {
    vi.spyOn(api, "coolifyRetireLatest").mockResolvedValue(view());
    vi.spyOn(api, "listDestinations").mockResolvedValue([dest({})]);
    const rm = vi.spyOn(api, "coolifyRetireRemoveKey").mockResolvedValue(
      view({ undoable: false, key: { state: "REMOVED", before: 2, removed: 1, after: 1, added: false, result: "ok", passwords: "no", probe: "denied", backup: "/root/tugra-backups/authorized_keys-20261203T091000Z" } }),
    );
    show();
    // the own-key field is not offered until it is needed
    expect(await screen.findByText("Also turn password logins off")).toBeTruthy();
    expect(screen.queryByText(/Your own public key/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove Coolify's key" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "edge-box" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove Coolify's key" }));
    await waitFor(() => expect(rm).toHaveBeenCalledWith("r1", { confirm: "edge-box", harden: true, addPublicKey: null }));
    expect(await screen.findByText("The server now refuses Coolify's key.")).toBeTruthy();
    expect(screen.getByText("Password logins are off.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove Coolify's key" })).toBeNull();
  });

  it("when Coolify's key is the only one, it asks for the owner's own key", async () => {
    vi.spyOn(api, "coolifyRetireLatest").mockResolvedValue(view({ failureCode: "key_last", key: { state: "FAILED", before: 1, removed: 0, after: 1, added: false, result: "last_key", passwords: null, probe: null, backup: null } }));
    vi.spyOn(api, "listDestinations").mockResolvedValue([dest({})]);
    show();
    expect(await screen.findByText(/Coolify's key is the only key on this server/)).toBeTruthy();
    expect(screen.getByText(/Your own public key/)).toBeTruthy();
  });

  it("shows which of the two steps a running retire is on", async () => {
    vi.spyOn(api, "listDestinations").mockResolvedValue([dest({})]);
    vi.spyOn(api, "coolifyRetireLatest").mockResolvedValue(view({ status: "ARCHIVING", undoable: false, retiredAt: null }));
    show();
    expect(await screen.findByText("Step 2 of 2")).toBeTruthy();
  });
});
