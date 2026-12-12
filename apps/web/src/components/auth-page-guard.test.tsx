import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import React from "react";

// The REAL AuthProvider (it asks the hub who the cookie belongs to) around the guard: a signed-in visitor, a signed-out one, an expired cookie.
const h = vi.hoisted(() => ({ pathname: "/login", replace: vi.fn(), me: vi.fn(), status: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => h.pathname, useRouter: () => ({ replace: h.replace, push: vi.fn() }) }));
vi.mock("../lib/api", () => ({ api: { me: h.me, getInstanceStatus: h.status, logout: vi.fn(), removePushDevice: vi.fn() } }));
vi.mock("../lib/pwa", () => ({ releasePushDevice: vi.fn() }));
vi.mock("./shell", () => ({ CenteredSpinner: () => <div data-testid="spinner" /> }));

import { AuthProvider } from "../lib/auth";
import { AuthPageGuard } from "./auth-page-guard";

const at = (pathname: string, search = "") => {
  h.pathname = pathname;
  window.history.replaceState({}, "", `${pathname}${search}`);
};
const show = () =>
  render(
    <AuthProvider>
      <AuthPageGuard>
        <div data-testid="form">the form</div>
      </AuthPageGuard>
    </AuthProvider>,
  );

describe("a visitor of a sign-in page", () => {
  beforeEach(() => {
    h.replace.mockClear();
    h.me.mockReset();
    h.status.mockReset().mockResolvedValue({ initialized: true });
  });
  afterEach(() => cleanup());

  it("with a live session is sent to the dashboard, and never sees the form", async () => {
    h.me.mockResolvedValue({ id: "u1", email: "a@b.c" });
    at("/login");
    show();
    expect(screen.queryByTestId("form")).toBeNull();
    await waitFor(() => expect(h.replace).toHaveBeenCalledWith("/dashboard"));
    expect(screen.queryByTestId("form")).toBeNull();
  });

  it("follows a same-origin ?next= and ignores one that leaves the origin", async () => {
    h.me.mockResolvedValue({ id: "u1", email: "a@b.c" });
    at("/login", "?next=%2Fapps%2Fabc");
    show();
    await waitFor(() => expect(h.replace).toHaveBeenCalledWith("/apps/abc"));
    cleanup();
    h.replace.mockClear();
    at("/login", `?next=${encodeURIComponent("https://evil.example/x")}`);
    show();
    await waitFor(() => expect(h.replace).toHaveBeenCalledWith("/dashboard"));
    expect(h.replace).not.toHaveBeenCalledWith(expect.stringContaining("evil"));
  });

  it("without a session (none, or an expired cookie) sees the form and is not redirected, whatever the page", async () => {
    for (const p of ["/login", "/register", "/forgot-password"]) {
      cleanup();
      h.me.mockRejectedValue(new Error("401"));
      at(p, "?next=%2Fapps");
      show();
      await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    }
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("waits for the answer: a spinner, not the form, until the session is known", async () => {
    h.me.mockReturnValue(new Promise(() => undefined));
    at("/login");
    show();
    expect(screen.getByTestId("spinner")).toBeTruthy();
    expect(screen.queryByTestId("form")).toBeNull();
  });

  it("an invitation link of a signed-in visitor lands on the invitation's own page (accept it, or switch account)", async () => {
    h.me.mockResolvedValue({ id: "u1", email: "a@b.c" });
    at("/login", "?invite=tok_en-1");
    show();
    await waitFor(() => expect(h.replace).toHaveBeenCalledWith("/invite/tok_en-1"));
  });

  it("the invitation page itself, the consent screen and the two-factor setup are not touched (they work with a session)", async () => {
    h.me.mockResolvedValue({ id: "u1", email: "a@b.c" });
    for (const p of ["/invite/tok_en-1", "/oauth/authorize", "/two-factor-setup", "/verify-email"]) {
      cleanup();
      at(p);
      show();
      await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    }
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("a reset link with its token keeps its form for a signed-in visitor; one without a token is sent on", async () => {
    h.me.mockResolvedValue({ id: "u1", email: "a@b.c" });
    at("/reset-password", "?token=abc");
    show();
    await waitFor(() => expect(screen.getByTestId("form")).toBeTruthy());
    expect(h.replace).not.toHaveBeenCalled();
    cleanup();
    at("/reset-password");
    show();
    await waitFor(() => expect(h.replace).toHaveBeenCalledWith("/dashboard"));
  });

  it("does not loop: a signed-in visitor whose ?next= is the sign-in page itself goes to the dashboard once", async () => {
    h.me.mockResolvedValue({ id: "u1", email: "a@b.c" });
    at("/login", "?next=%2Flogin");
    show();
    await waitFor(() => expect(h.replace).toHaveBeenCalledWith("/dashboard"));
    expect(h.replace).toHaveBeenCalledTimes(1);
  });
});
