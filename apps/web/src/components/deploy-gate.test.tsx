import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import type { DeployGateSettings, DeployGateView, GatedDeployment } from "../lib/types";
import { ConfirmProvider } from "./confirm";
import { DeployGateBox, GateWaitNote } from "./deploy-gate-box";
import { clockAfter, DeployGateCard } from "./deploy-gate-card";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
afterEach(cleanup);
beforeEach(() => void vi.restoreAllMocks());

const sha = "abcdef1".padEnd(40, "0");
const NONE: DeployGateSettings = { approval: false, testProfileId: null, testWaitMin: 60, whenUnknown: "stop", freezes: [], scan: null };
const view = (over: Partial<DeployGateView> = {}): DeployGateView => ({ available: true, testsAvailable: true, scanUnavailable: null, settings: NONE, profiles: [{ id: "p1", name: "unit" }], deployments: [], ...over });
const waiting = (over: Partial<GatedDeployment> = {}): GatedDeployment => ({ deploymentId: "d1", state: "waiting", since: "2026-12-28T10:00:00.000Z", commit: sha, target: "t1", commitState: "known", waits: [{ code: "approval", until: null }], stopped: null, scan: null, approved: false, run: null, ...over });
const show = (v: DeployGateView, ui: React.ReactElement) => {
  vi.spyOn(api, "getDeployGate").mockResolvedValue(v);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={qc}><I18nProvider><ConfirmProvider>{ui}</ConfirmProvider></I18nProvider></QueryClientProvider>);
};
const box = (over: Partial<React.ComponentProps<typeof DeployGateBox>> = {}) => <DeployGateBox appId="a1" canDeploy canConfigure {...over} />;

describe("DeployGateBox", () => {
  it("approves the commit on the screen, and is gone when nothing waits any more", async () => {
    const approve = vi.spyOn(api, "approveDeployment").mockResolvedValue(view());
    show(view({ deployments: [waiting()] }), box());
    expect(await screen.findByText("Waiting for somebody to approve it")).toBeTruthy();
    expect(screen.getByText("Commit abcdef1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.queryByText("A new version waits")).toBeNull());
    expect(approve).toHaveBeenCalledWith("a1", "d1", { target: "t1", commit: sha });
  });

  it("offers no approval before the commit is known, and none to somebody who may not deploy", async () => {
    show(view({ deployments: [waiting({ commit: null, commitState: "looking", waits: [{ code: "commit", until: null }, { code: "approval", until: null }] })] }), box());
    expect(await screen.findByText("Reading the commit from the repository")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    cleanup();
    show(view({ deployments: [waiting()] }), box({ canDeploy: false, canConfigure: false }));
    expect(await screen.findByText("A new version waits")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("has one primary button when two versions wait: that of the newest", async () => {
    show(view({ deployments: [waiting(), waiting({ deploymentId: "d2" })] }), box());
    await screen.findAllByText("A new version waits");
    expect(screen.getAllByRole("button", { name: "Approve" }).map((b) => b.getAttribute("data-variant"))).toEqual(["ghost", "primary"]);
  });

  it("deploys a stopped version anyway only after a question", async () => {
    const anyway = vi.spyOn(api, "deployAnyway").mockResolvedValue(view());
    show(view({ deployments: [waiting({ state: "stopped", waits: [], stopped: "tests_failed", run: { id: "r1", state: "FINISHED", result: "FAILED" } })] }), box());
    expect(await screen.findByText(/The tests of this commit failed/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the test run" }).getAttribute("href")).toBe("/test-runs/r1");
    fireEvent.click(screen.getByRole("button", { name: "Deploy anyway" }));
    const dialog = await screen.findByRole("dialog");
    expect(anyway).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Deploy anyway" }));
    await waitFor(() => expect(anyway).toHaveBeenCalledWith("a1", "d1"));
  });

  it("says so when it changed in the meantime, and looks again", async () => {
    vi.spyOn(api, "approveDeployment").mockRejectedValue(new ApiError(409, "changed", "deploy_gate_changed"));
    show(view({ deployments: [waiting()] }), box());
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect((await screen.findByRole("alert")).textContent).toContain("changed in the meantime");
    await waitFor(() => expect(vi.mocked(api.getDeployGate).mock.calls.length).toBeGreaterThan(1));
  });

  it("names what was found in the image, and what could not be judged", async () => {
    const scan: GatedDeployment["scan"] = { total: 60, gaps: ["no_list", "from-a-newer-hub"], findings: [{ id: "CVE-2026-1234", severity: "critical", pkg: "openssl", version: "3.0.1", fixed: "3.0.2" }, { id: "x:1", severity: "high", pkg: "zlib", version: "1", fixed: null }] };
    show(view({ deployments: [waiting({ state: "stopped", waits: [], stopped: "vulnerable", scan })] }), box());
    expect(await screen.findByText(/Its image has known vulnerabilities/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "CVE-2026-1234" }).getAttribute("href")).toBe("https://nvd.nist.gov/vuln/detail/CVE-2026-1234");
    expect(screen.getByText(/fixed in 3.0.2/)).toBeTruthy();
    expect(screen.getByText("58 more")).toBeTruthy();
    expect(screen.getByText("The public list of vulnerabilities is missing or too old.")).toBeTruthy();
    expect(screen.queryByText(/newer-hub/)).toBeNull();
  });

  it("on the page of a deployment it speaks of that one only", async () => {
    const { container } = show(view({ deployments: [waiting()] }), box({ only: "d9" }));
    await waitFor(() => expect(api.getDeployGate).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });
});

it("the note in the list names everything a deployment waits for", () => {
  render(<I18nProvider><GateWaitNote waits={[{ code: "tests", until: null }, { code: "approval", until: null }]} /></I18nProvider>);
  expect(screen.getByRole("status").textContent).toBe("Waiting for its tests · Waiting for somebody to approve it");
});

describe("DeployGateCard", () => {
  it("is off by default, and saves only when asked to", async () => {
    const set = vi.spyOn(api, "setDeployGate").mockImplementation(async (_id, settings) => view({ settings }));
    show(view(), <DeployGateCard id="a1" />);
    const approval = (await screen.findByRole("checkbox", { name: "Somebody approves it" })) as HTMLInputElement;
    expect(approval.checked).toBe(false);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    fireEvent.click(approval);
    fireEvent.change(screen.getByLabelText("Its tests have passed"), { target: { value: "p1" } });
    fireEvent.change(screen.getByLabelText("When there is no result"), { target: { value: "pass" } });
    expect(set).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", { ...NONE, approval: true, testProfileId: "p1", whenUnknown: "pass" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
  });

  it("does not save a waiting time the hub would refuse", async () => {
    show(view({ settings: { ...NONE, testProfileId: "p1" } }), <DeployGateCard id="a1" />);
    fireEvent.change(await screen.findByLabelText("Wait for the result, minutes"), { target: { value: "2" } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("adds and removes freeze hours", async () => {
    const set = vi.spyOn(api, "setDeployGate").mockImplementation(async (_id, settings) => view({ settings }));
    show(view({ settings: { ...NONE, freezes: [{ repeat: "weekly", weekdays: [6], startTime: "22:30", durationMin: 120, timezone: "UTC" }] } }), <DeployGateCard id="a1" />);
    expect(await screen.findByText(/22:30 to 00:30 \(UTC\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Remove Every week/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add freeze hours" }));
    const form = screen.getByRole("group", { name: "Add freeze hours" });
    fireEvent.change(within(form).getByLabelText("From"), { target: { value: "18:00" } });
    fireEvent.change(within(form).getByLabelText(/^Until/), { target: { value: "06:00" } });
    fireEvent.change(within(form).getByLabelText("Time zone"), { target: { value: "" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", { ...NONE, freezes: [{ repeat: "weekly", weekdays: [5], startTime: "18:00", durationMin: 720, timezone: "UTC" }] }));
  });

  it("stops at vulnerabilities from a level on, and ignores one until a day", async () => {
    const set = vi.spyOn(api, "setDeployGate").mockImplementation(async (_id, settings) => view({ settings }));
    show(view(), <DeployGateCard id="a1" />);
    fireEvent.change(await screen.findByLabelText("Its image has no known vulnerabilities"), { target: { value: "high" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Only when a fixed version of the package exists" }));
    fireEvent.click(screen.getByRole("button", { name: "Ignore a vulnerability" }));
    const form = screen.getByRole("group", { name: "Ignore a vulnerability" });
    const add = within(form).getByRole("button", { name: "Add" }) as HTMLButtonElement;
    fireEvent.change(within(form).getByLabelText("Its id"), { target: { value: "CVE-2026-1" } });
    fireEvent.change(within(form).getByLabelText("Until"), { target: { value: "2020-01-01T00:00" } });
    expect(add.disabled).toBe(true); // over already
    fireEvent.change(within(form).getByLabelText("Until"), { target: { value: "2099-01-01T00:00" } });
    fireEvent.click(add);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("a1", { ...NONE, scan: { from: "high", onlyFixable: true, whenUnknown: "stop", ignore: [{ id: "CVE-2026-1", until: expect.stringMatching(/^(2098-12-31|2099-01-01)T.*Z$/) }] } }));
  });

  it("says why an image cannot be looked at; a rule that is there can still be taken away", async () => {
    show(view({ scanUnavailable: "off" }), <DeployGateCard id="a1" />);
    expect(((await screen.findByLabelText("Its image has no known vulnerabilities")) as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByText(/scanning is turned off on this instance/)).toBeTruthy();
    cleanup();
    show(view({ scanUnavailable: "kind", settings: { ...NONE, scan: { from: "low", onlyFixable: false, whenUnknown: "stop", ignore: [] } } }), <DeployGateCard id="a1" />);
    expect(((await screen.findByLabelText("Its image has no known vulnerabilities")) as HTMLSelectElement).disabled).toBe(false);
  });

  it("asks for no tests on an app without a repository", async () => {
    show(view({ testsAvailable: false, profiles: [] }), <DeployGateCard id="a1" />);
    expect(((await screen.findByLabelText("Its tests have passed")) as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByText(/only when the app is built from a Git repository/)).toBeTruthy();
  });

  it("a clock goes past midnight", () => {
    expect(clockAfter("22:30", 120)).toBe("00:30");
    expect(clockAfter("09:05", 1440)).toBe("09:05");
  });
});
