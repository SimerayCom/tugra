import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { I18nProvider } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import type { InstanceStatus } from "../../../lib/types";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock("../../../lib/auth", () => ({ useAuth: () => ({ user: null, initialized: true, login: vi.fn() }) }));

import LoginPage from "./page";

const status: InstanceStatus = { initialized: true, allowRegistration: false, edition: "community", ssoEnabled: true, authProviders: { github: false, oidc: true } };
const show = (query = "") => {
  window.history.replaceState(null, "", `/login${query}`);
  render(<I18nProvider><LoginPage /></I18nProvider>);
};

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
