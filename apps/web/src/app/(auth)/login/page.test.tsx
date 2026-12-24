import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nProvider } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import type { InstanceStatus } from "../../../lib/types";

const h = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: h.replace, push: vi.fn() }) }));
vi.mock("../../../lib/auth", () => ({ useAuth: () => ({ user: null, initialized: true, login: vi.fn(), reload: vi.fn() }) }));

import LoginPage from "./page";

const status: InstanceStatus = { initialized: true, allowRegistration: false, edition: "community", ssoEnabled: true, authProviders: { github: false, oidc: true } };
const show = (query = "") => {
  window.history.replaceState(null, "", `/login${query}`);
  render(<I18nProvider><LoginPage /></I18nProvider>);
};

describe("LoginPage passkey", () => {
  beforeEach(() => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("PublicKeyCredential", class {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });
  const offer = (passkey?: boolean) => vi.spyOn(api, "getInstanceStatus").mockResolvedValue({ ...status, authProviders: { github: false, oidc: true, passkey } });

  it("is offered only once an account has a passkey, and only where the browser can use one", async () => {
    offer();
    show();
    await screen.findByText("Sign in with SSO");
    expect(screen.queryByText("Sign in with a passkey")).toBeNull();
    cleanup();
    offer(true);
    show();
    expect(await screen.findByRole("button", { name: "Sign in with a passkey" })).toBeTruthy();
    cleanup();
    vi.stubGlobal("PublicKeyCredential", undefined);
    show();
    await screen.findByText("Sign in with SSO");
    expect(screen.queryByText("Sign in with a passkey")).toBeNull();
  });

  it("signs in and goes on to where the visitor was heading; a cancelled prompt is not an error", async () => {
    offer(true);
    const ask = vi.fn().mockRejectedValueOnce(new DOMException("no", "NotAllowedError")).mockRejectedValueOnce(new Error("HTTP 401"));
    vi.spyOn(api, "passkeyLoginOptions").mockResolvedValue({ challenge: "AAAA", rpId: "localhost", userVerification: "required", timeout: 1 });
    const login = vi.spyOn(api, "passkeyLogin").mockResolvedValue({ tokens: { accessToken: "a", refreshToken: "r" } });
    Object.defineProperty(navigator, "credentials", { value: { get: ask }, configurable: true });
    show("?next=/apps");
    const btn = await screen.findByRole("button", { name: "Sign in with a passkey" });
    fireEvent.click(btn);
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(btn).toBeEnabled());
    expect(screen.queryByText(/not accepted/)).toBeNull();
    fireEvent.click(btn);
    expect(await screen.findByText(/The passkey was not accepted/)).toBeTruthy();
    const buf = new Uint8Array([1, 2, 3]).buffer;
    ask.mockResolvedValue({ rawId: buf, response: { clientDataJSON: buf, authenticatorData: buf, signature: buf, userHandle: buf } });
    fireEvent.click(btn);
    await waitFor(() => expect(h.replace).toHaveBeenCalledWith("/apps"));
    expect(login).toHaveBeenCalledWith({ id: "AQID", clientDataJSON: "AQID", authenticatorData: "AQID", signature: "AQID", userHandle: "AQID" });
    expect(ask.mock.calls[0][0].publicKey).toMatchObject({ rpId: "localhost", userVerification: "required" });
  });
});

describe("LoginPage single sign-on", () => {
  beforeEach(() => {
    vi.spyOn(api, "getInstanceStatus").mockResolvedValue(status);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("offers the SSO button on the Community edition once the hub reports it enabled", async () => {
    show();
    const link = await screen.findByText("Sign in with SSO");
    expect(link.closest("a")?.getAttribute("href")).toBe("/api/auth/oidc");
  });

  it.each([
    ["sso", /^Single sign-on failed/],
    ["sso_origin", /same host/],
    ["sso_email", /didn't confirm your email/],
    ["sso_unconfigured", /isn't configured/],
    ["oauth", /^GitHub sign-in failed/],
  ])("explains ?error=%s in its own words", async (code, text) => {
    show(`?error=${code}`);
    expect(await screen.findByText(text)).toBeTruthy();
  });
});
