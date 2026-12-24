import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "../../../i18n/provider";
import { api, ApiError } from "../../../lib/api";
import type { BackupDestination, CreatedDestination } from "../../../lib/types";

vi.mock("../../../components/toast", () => ({ useToast: () => vi.fn() }));

import DestinationsPage from "./page";

const sftp = (over: Partial<BackupDestination> = {}): BackupDestination => ({
  id: "s1", name: "Box", type: "SFTP", teamId: "t1", s3Bucket: null, s3Region: null, s3Endpoint: null, s3Prefix: null,
  sftpHost: "files.example.com", sftpPort: 2222, sftpUsername: "backup", sftpPath: "tugra", sftpHostKey: "OLDFINGERPRINT",
  encryptionEnabled: true, hasCredentials: true, role: "OWNER", canWrite: true, createdAt: "", ...over,
});

let qc: QueryClient;
const show = () =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <DestinationsPage />
      </I18nProvider>
    </QueryClientProvider>,
  );

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const confirmBox = () => screen.getByLabelText("I compared this fingerprint with the server's and it matches") as HTMLInputElement;

async function fillSftp() {
  show();
  await screen.findByText("Box");
  type("Storage type", "SFTP");
  type("Name", "New");
  type("Host", "files.example.com");
  type("Username", "backup");
  type("Directory", "tugra/db");
}

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  window.localStorage.clear();
  vi.spyOn(api, "listDestinations").mockResolvedValue([sftp()]);
  vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Team" } as never]);
  vi.spyOn(api, "readSftpHostKey").mockResolvedValue({ fingerprint: "NEWFINGERPRINT", serverId: "srv1" });
});
afterEach(() => { vi.restoreAllMocks(); cleanup(); });

describe("SFTP destination", () => {
  it("lists it as SFTP with its location, not as local disk", async () => {
    show();
    expect(await screen.findByText("backup@files.example.com:2222 · tugra · encrypted")).toBeTruthy();
    expect(screen.getByText("· SFTP")).toBeTruthy();
    expect(screen.queryByText(/Local disk/)).toBeNull();
  });

  it("shows only the SFTP fields, with one credential at a time", async () => {
    await fillSftp();
    expect(screen.queryByLabelText("Bucket")).toBeNull();
    expect(screen.queryByLabelText("Access key")).toBeNull();
    expect((screen.getByLabelText("Port") as HTMLInputElement).value).toBe("22");
    expect(screen.getByLabelText("Password")).toBeTruthy();
    expect(screen.queryByLabelText("Private key")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Private key" }));
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Private key" })).toBeTruthy();
  });

  it("cannot be saved until the host key is read and confirmed; the body carries only the chosen credential", async () => {
    const created: CreatedDestination = { ...sftp({ id: "s2", name: "New" }), recoveryKey: null };
    const create = vi.spyOn(api, "createDestination").mockResolvedValue(created);
    await fillSftp();
    type("Password", "typed-password");
    fireEvent.click(screen.getByRole("radio", { name: "Private key" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Private key" }), { target: { value: "KEY-TEXT\n" } });
    expect(button("Add").disabled).toBe(true);
    fireEvent.click(button("Read host key"));
    expect(await screen.findByText("SHA256:NEWFINGERPRINT")).toBeTruthy();
    expect(api.readSftpHostKey).toHaveBeenCalledWith({ teamId: "t1", host: "files.example.com", port: 22 });
    expect(button("Add").disabled).toBe(true);
    fireEvent.click(confirmBox());
    expect(button("Add").disabled).toBe(false);
    fireEvent.click(button("Add"));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0]).toStrictEqual({
      teamId: "t1", name: "New", type: "SFTP", sftpHost: "files.example.com", sftpPort: 22, sftpUsername: "backup",
      sftpPrivateKey: "KEY-TEXT\n", sftpPath: "tugra/db", sftpHostKey: "NEWFINGERPRINT", encryptionEnabled: true,
    });
    await waitFor(() => expect((screen.getByLabelText("Host") as HTMLInputElement).value).toBe(""));
    expect(screen.queryByText("SHA256:NEWFINGERPRINT")).toBeNull();
    expect(JSON.stringify(qc.getMutationCache().getAll().map((m) => [m.state.data, m.state.variables]))).not.toMatch(/KEY-TEXT|typed-password/);
  });

  it("changing the host or the port drops the read fingerprint", async () => {
    await fillSftp();
    type("Password", "pw");
    for (const [label, value] of [["Host", "other.example.com"], ["Port", "2200"]]) {
      fireEvent.click(button("Read host key"));
      await screen.findByText("SHA256:NEWFINGERPRINT");
      fireEvent.click(confirmBox());
      expect(button("Add").disabled).toBe(false);
      type(label, value);
      expect(screen.queryByText("SHA256:NEWFINGERPRINT")).toBeNull();
      expect(button("Add").disabled).toBe(true);
    }
  });

  it("rejects a directory with a '..' segment and shows the hub's refusal of a host", async () => {
    vi.spyOn(api, "readSftpHostKey").mockRejectedValue(new ApiError(400, "localhost means the agent container"));
    await fillSftp();
    type("Password", "pw");
    fireEvent.click(button("Read host key"));
    expect(await screen.findByText("localhost means the agent container")).toBeTruthy();
    type("Directory", "a/../b");
    expect(screen.getByText(/letters, digits/)).toBeTruthy();
  });

  it("edit: rotates only what was typed and replaces the host key only after confirmation", async () => {
    const update = vi.spyOn(api, "updateDestination").mockResolvedValue(sftp());
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect(screen.getByText("SHA256:OLDFINGERPRINT")).toBeTruthy();
    fireEvent.click(button("Save"));
    await waitFor(() => expect(update).toHaveBeenLastCalledWith("s1", { name: "Box" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    type("New password (blank = keep)", "rotated");
    fireEvent.click(button("Read host key"));
    await screen.findByText("SHA256:NEWFINGERPRINT");
    expect(api.readSftpHostKey).toHaveBeenCalledWith({ teamId: "t1", host: "files.example.com", port: 2222 });
    expect(button("Save").disabled).toBe(true);
    fireEvent.click(confirmBox());
    fireEvent.click(button("Save"));
    await waitFor(() => expect(update).toHaveBeenLastCalledWith("s1", { name: "Box", sftpPassword: "rotated", sftpHostKey: "NEWFINGERPRINT" }));
  });

  it("edit: a different fingerprint typed by hand is flagged before it replaces the saved one", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    type("Or type the fingerprint by hand", `SHA256:${"A".repeat(43)}`);
    expect(screen.getByRole("alert").textContent).toMatch(/differs from the saved fingerprint/);
    expect(button("Save").disabled).toBe(false);
  });

  it("an answer for a server that is no longer in the form changes nothing", async () => {
    let answer!: (v: { fingerprint: string; serverId: string }) => void;
    vi.spyOn(api, "readSftpHostKey").mockReturnValue(new Promise((ok) => { answer = ok; }));
    await fillSftp();
    type("Password", "pw");
    fireEvent.click(button("Read host key"));
    await waitFor(() => expect(api.readSftpHostKey).toHaveBeenCalled());
    type("Host", "other.example.com");
    type("Or type the fingerprint by hand", "A".repeat(43));
    await act(async () => answer({ fingerprint: "NEWFINGERPRINT", serverId: "srv1" }));
    expect((screen.getByLabelText("Or type the fingerprint by hand") as HTMLInputElement).value).toBe("A".repeat(43));
    expect(screen.queryByText("SHA256:NEWFINGERPRINT")).toBeNull();
    expect(button("Add").disabled).toBe(false);
  });

  it("names a command that also works when the server has several host keys", async () => {
    await fillSftp();
    fireEvent.click(button("Read host key"));
    expect(await screen.findByText(/for f in \/etc\/ssh\/ssh_host_\*_key\.pub; do ssh-keygen -lf "\$f"; done/)).toBeTruthy();
  });
});
