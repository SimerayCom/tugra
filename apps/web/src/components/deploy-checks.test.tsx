import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import type { DeployChecksView } from "../lib/types";
import { checksPermissionUrl, DeployChecks } from "./deploy-checks";

afterEach(cleanup);
let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.restoreAllMocks();
});
const view = (over: Partial<DeployChecksView> = {}): DeployChecksView => ({ available: true, reason: null, enabled: false, held: null, ...over });
const held = (over: object = {}) => ({ commit: "a".repeat(40), message: "fix: login", state: "waiting" as const, detail: null, since: new Date().toISOString(), checkedAt: null, ...over });
const show = (v: DeployChecksView, props: Partial<React.ComponentProps<typeof DeployChecks>> = {}) => {
  vi.spyOn(api, "getDeployChecks").mockResolvedValue(v);
  return render(<QueryClientProvider client={qc}><I18nProvider><DeployChecks id="a1" canWrite canDeploy onDeploy={() => {}} {...props} /></I18nProvider></QueryClientProvider>);
};

describe("DeployChecks", () => {
  it("is off by default and saves the switch", async () => {
    const set = vi.spyOn(api, "setDeployChecks").mockResolvedValue(view({ enabled: true }));
    show(view());
    const box = (await screen.findByRole("checkbox", { name: "Deploy only when the checks pass" })) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(box.checked).toBe(true));
    expect(set).toHaveBeenCalledWith("a1", true);
  });

  it("is hidden for an app that cannot use it, but can still be turned off", async () => {
    const { container } = show(view({ available: false, reason: "no_github_app" }));
    await waitFor(() => expect(api.getDeployChecks).toHaveBeenCalled());
    expect(container.textContent).toBe("");
    cleanup();
    qc.clear();
    show(view({ available: false, reason: "no_github_app", enabled: true }));
    expect(await screen.findByText(/not connected through a GitHub App any more/)).toBeTruthy();
    expect(screen.getByRole("checkbox")).toHaveProperty("disabled", false);
  });

  it("shows the push that waits, and which check failed, with a way to deploy anyway", async () => {
    const onDeploy = vi.fn();
    show(view({ enabled: true, held: held({ state: "failed", detail: "E2E, Lint" }) }), { onDeploy });
    expect(await screen.findByText("Not deployed: a check failed")).toBeTruthy();
    expect(screen.getByText("Checks: E2E, Lint")).toBeTruthy();
    expect(screen.getByText("aaaaaaa")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Deploy the branch now" }));
    expect(onDeploy).toHaveBeenCalledTimes(1);
  });

  it.each(["waiting", "failed", "none", "no_permission", "expired"] as const)("has a text for the state %s", async (state) => {
    show(view({ enabled: true, held: held({ state }) }));
    const box = (await screen.findAllByRole("status"))[0];
    expect(box.textContent).not.toContain("deployChecksState");
  });

  it("a member who may not deploy or configure sees it read-only", async () => {
    show(view({ enabled: true, held: held() }), { canWrite: false, canDeploy: false });
    expect(await screen.findByRole("checkbox")).toHaveProperty("disabled", true);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a GitHub App without the permission is explained, with the link to its page", async () => {
    vi.spyOn(api, "setDeployChecks").mockRejectedValue(new ApiError(409, "no", "github_app_no_checks_permission", { permissionsUrl: "https://github.com/settings/apps/x/permissions" }));
    show(view());
    fireEvent.click(await screen.findByRole("checkbox"));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("link").getAttribute("href")).toBe("https://github.com/settings/apps/x/permissions");
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  });

  it("only takes a github.com link out of the refusal", () => {
    expect(checksPermissionUrl(new ApiError(409, "x", "github_app_no_checks_permission", { permissionsUrl: "https://evil.example/" }))).toBeNull();
    expect(checksPermissionUrl(new Error("x"))).toBeUndefined();
  });
});
