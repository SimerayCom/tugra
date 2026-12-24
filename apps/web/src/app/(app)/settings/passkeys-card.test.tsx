import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../i18n/provider";
import { ConfirmProvider } from "../../../components/confirm";
import { ToastProvider } from "../../../components/toast";
import { api } from "../../../lib/api";
import { base64Url, passkeySupport } from "../../../lib/passkeys";
import type { Passkey, PasskeyCreateOptions } from "../../../lib/types";

const h = vi.hoisted(() => ({ user: { twoFaEnabled: false } }));
vi.mock("../../../lib/auth", () => ({ useAuth: () => ({ user: h.user }) }));

import { PasskeysCard } from "./passkeys-card";

const laptop: Passkey = { id: "p1", name: "Laptop", host: window.location.host, createdAt: "2026-12-01T00:00:00Z", lastUsedAt: null };
const options: PasskeyCreateOptions = {
  challenge: "AQID", rp: { id: "localhost", name: "Tugra" }, user: { id: "dTE", name: "a@b.c", displayName: "A" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  excludeCredentials: [{ type: "public-key", id: "AQID" }], authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" }, attestation: "none", timeout: 1,
};
const bytes = new Uint8Array([1, 2, 3]);
const create = vi.fn();

const show = (list: Passkey[]) => {
  vi.spyOn(api, "listPasskeys").mockResolvedValue(list);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={qc}><I18nProvider><ToastProvider><ConfirmProvider><PasskeysCard /></ConfirmProvider></ToastProvider></I18nProvider></QueryClientProvider>);
};

beforeEach(() => {
  vi.restoreAllMocks();
  h.user = { twoFaEnabled: false };
  create.mockReset().mockResolvedValue({ rawId: bytes.buffer, response: { clientDataJSON: bytes.buffer, attestationObject: bytes.buffer } });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PublicKeyCredential", class {});
  Object.defineProperty(navigator, "credentials", { value: { create }, configurable: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("PasskeysCard", () => {
  it("adds a passkey after the password", async () => {
    show([]);
    const begin = vi.spyOn(api, "passkeyAddOptions").mockResolvedValue(options);
    const add = vi.spyOn(api, "addPasskey").mockResolvedValue(laptop);
    fireEvent.click(await screen.findByRole("button", { name: "Add a passkey" }));
    expect(screen.queryByLabelText("2FA or recovery code")).toBeNull();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: " Laptop " } });
    fireEvent.change(screen.getByLabelText("Current password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(add).toHaveBeenCalledWith({ name: "Laptop", clientDataJSON: "AQID", attestationObject: "AQID" }));
    expect(begin).toHaveBeenCalledWith("pw", undefined);
    const { publicKey } = create.mock.calls[0][0];
    expect([...publicKey.challenge]).toEqual([1, 2, 3]);
    expect([...publicKey.excludeCredentials[0].id]).toEqual([1, 2, 3]);
    expect(await screen.findByText("Passkey added")).toBeTruthy();
  });

  it("asks for the 2FA code too when 2FA is on, and explains a cancelled prompt and a device that has one", async () => {
    h.user = { twoFaEnabled: true };
    show([]);
    const begin = vi.spyOn(api, "passkeyAddOptions").mockResolvedValue(options);
    fireEvent.click(await screen.findByRole("button", { name: "Add a passkey" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Laptop" } });
    fireEvent.change(screen.getByLabelText("Current password"), { target: { value: "pw" } });
    const go = screen.getByRole("button", { name: "Continue" });
    expect(go).toBeDisabled();
    for (const [error, text] of [["NotAllowedError", /No passkey was made/], ["InvalidStateError", /already has a passkey/]] as const) {
      create.mockRejectedValueOnce(new DOMException("x", error));
      fireEvent.change(screen.getByLabelText("2FA or recovery code"), { target: { value: "123456" } });
      fireEvent.click(go);
      expect(await screen.findByText(text)).toBeTruthy();
    }
    expect(begin).toHaveBeenCalledWith("pw", "123456");
    expect(screen.getByLabelText("2FA or recovery code")).toHaveValue("");
  });

  it("lists them, says which one belongs to another address, renames and removes", async () => {
    show([laptop, { ...laptop, id: "p2", name: "Phone", host: "old.example.com", lastUsedAt: "2026-12-05T00:00:00Z" }]);
    const list = await screen.findByRole("list", { name: "Passkeys" });
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first).not.toHaveTextContent("Works only on");
    expect(second).toHaveTextContent("Works only on old.example.com");
    expect(second).toHaveTextContent("last used");
    const rename = vi.spyOn(api, "renamePasskey").mockResolvedValue(laptop);
    fireEvent.click(screen.getByRole("button", { name: "Rename Laptop" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Desk" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(rename).toHaveBeenCalledWith("p1", "Desk"));
    const remove = vi.spyOn(api, "removePasskey").mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole("button", { name: "Remove Phone" }));
    const dialog = await screen.findByRole("dialog");
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getAllByRole("button").at(-1)!);
    await waitFor(() => expect(remove).toHaveBeenCalledWith("p2"));
  });

  it("says why none can be added over plain http", async () => {
    vi.stubGlobal("isSecureContext", false);
    show([]);
    expect(await screen.findByText(/Open the panel at its domain name over https/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add a passkey" })).toBeNull();
    expect(passkeySupport()).toBe("needs-domain");
  });

  it("a list that could not be read is not an empty one", async () => {
    show([]);
    cleanup();
    vi.spyOn(api, "listPasskeys").mockRejectedValue(new Error("down"));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><I18nProvider><ToastProvider><ConfirmProvider><PasskeysCard /></ConfirmProvider></ToastProvider></I18nProvider></QueryClientProvider>);
    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("No passkeys yet.")).toBeNull();
  });

  it("writes base64url without padding", () => {
    expect(base64Url(new Uint8Array([251, 255, 254, 1]).buffer)).toBe("-__-AQ");
  });
});
