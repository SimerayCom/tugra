import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, within, waitFor, act } from "@testing-library/react";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../../../i18n/provider";
import { ConfirmProvider } from "../../../../components/confirm";
import { emitToast, subscribeToast } from "../../../../lib/toast-bus";
import type { ServerView } from "../../../../lib/types";

// Next navigation: the tab lives in ?tab=, which each test sets via `nav.tab`.
const nav = vi.hoisted(() => ({ tab: "overview" }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "s1" }),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/servers/s1",
  useSearchParams: () => new URLSearchParams(nav.tab === "overview" ? "" : `tab=${nav.tab}`),
}));

// Every api method not stubbed by a test stays pending forever, so unrelated cards on the page just idle.
const stubs = vi.hoisted(() => ({ fns: {} as Record<string, (...a: unknown[]) => unknown> }));
vi.mock("../../../../lib/api", async (original) => ({
  ApiError: (await original<typeof import("../../../../lib/api")>()).ApiError,
  api: new Proxy({}, { get: (_t, k: string) => stubs.fns[k] ?? (() => new Promise(() => {})) }),
}));

import ServerDetailPage from "./page";
import { patchTiming } from "../../../../lib/patching";


const server = (o: Partial<ServerView> = {}): ServerView =>
  ({
    id: "s1", name: "box", status: "ONLINE", teamId: "t1", clusterId: null, clusterName: null, hostname: null, publicIp: "1.2.3.4",
    publicIpv6: null, ipSource: "observed", wildcardDomain: null, magicSuffix: null, certMode: "http", dnsProvider: null,
    customCertResolver: null, hasDnsCreds: false, os: null, osVersion: null, arch: null, kernel: null, agentVersion: "0.1.0",
    cpuCores: null, memTotalBytes: null, uptimeSeconds: null, cleanupEnabled: false, cleanupIntervalHours: null, cleanupCron: null,
    cleanupThresholdPct: null, maxConcurrentBuilds: null, cleanupVolumes: false, description: null, timezone: null, lastCleanupAt: null, lastSeenAt: null,
    createdAt: "", seal: null, tags: [], capabilities: [], isLocal: false, proxyBind: "public", trafficAnalytics: false, provider: null,
    providerServerId: null, providerManualLink: false, canWrite: true, canOps: true, ...o,
  }) as unknown as ServerView;

let qc: QueryClient;
let toasts: { message: string; type: string }[];
let unsub: () => void;

function mount() {
  // Same global success/error toasting as lib/providers.tsx, so meta.successMessage saves are observable.
  qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    mutationCache: new MutationCache({
      onError: (e) => emitToast(e instanceof Error ? e.message : "err", "error"),
      onSuccess: (_d, _v, _c, m) => {
        const msg = m.meta?.successMessage;
        if (typeof msg === "string" && msg) emitToast(msg, "success");
      },
    }),
  });
  return render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ConfirmProvider>
          <ServerDetailPage />
        </ConfirmProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const confirmDialog = async () => fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
const toastTexts = () => toasts.map((t) => t.message);

const timing0 = { ...patchTiming };
beforeEach(() => {
  Object.assign(patchTiming, timing0);
  toasts = [];
  unsub = subscribeToast((t) => toasts.push(t));
  stubs.fns = { getServer: async () => server() };
  nav.tab = "overview";
});
afterEach(() => {
  unsub();
  cleanup();
});

describe("server detail: an agent that is offline", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const DAY = 86_400_000;

  it("says the agent is offline and when it was last seen; a short absence offers no removal", async () => {
    stubs.fns.getServer = async () => server({ status: "OFFLINE", lastSeenAt: ago(3_600_000) });
    mount();
    const note = await screen.findByTestId("server-offline");
    expect(note.textContent).toMatch(/^The agent is offline \(last seen .+\)\. What needs the agent waits until it is back\.$/);
    expect(screen.queryByRole("link", { name: "Remove this server" })).toBeNull();
  });

  it("with the agent offline, the host shell and the agent update are not offered, each saying why", async () => {
    stubs.fns.getServer = async () => server({ canWrite: true, status: "OFFLINE", lastSeenAt: ago(3_600_000), agentVersion: "0.1.0" });
    mount();
    const shell = (await screen.findByRole("button", { name: "Open host shell" })) as HTMLButtonElement;
    expect(shell.disabled).toBe(true);
    expect(shell.getAttribute("title")).toMatch(/agent is offline/);
    cleanup();
    nav.tab = "updates";
    mount();
    const upd = (await screen.findByRole("button", { name: "Update agent" })) as HTMLButtonElement;
    expect(upd.disabled).toBe(true);
    expect(upd.getAttribute("title")).toMatch(/agent is offline/);
  });

  it("a server not seen for a week offers to remove it: a link to the Maintenance tab's delete card", async () => {
    stubs.fns.getServer = async () => server({ status: "OFFLINE", lastSeenAt: ago(8 * DAY) });
    mount();
    const link = await screen.findByRole("link", { name: "Remove this server" });
    expect(link.getAttribute("href")).toBe("/servers/s1?tab=maintenance#server-delete");
  });

  it("nobody who cannot change the server is offered the removal, and an online server shows no note", async () => {
    stubs.fns.getServer = async () => server({ status: "OFFLINE", lastSeenAt: ago(30 * DAY), canWrite: false });
    mount();
    await screen.findByTestId("server-offline");
    expect(screen.queryByRole("link", { name: "Remove this server" })).toBeNull();
    cleanup();
    stubs.fns.getServer = async () => server();
    mount();
    await screen.findAllByText("box");
    expect(screen.queryByTestId("server-offline")).toBeNull();
  });
});

describe("server detail feedback", () => {
  it("proxy restart toasts when it finishes", async () => {
    nav.tab = "maintenance";
    stubs.fns.getProxyStatus = async () => ({ status: "running" });
    stubs.fns.restartProxy = async () => ({ status: "running" });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Restart" }));
    await waitFor(() => expect(toastTexts()).toContain("Proxy restarted"));
  });

  it("proxy refresh icon is labelled correctly and spins while the status refetches", async () => {
    nav.tab = "maintenance";
    stubs.fns.getProxyStatus = () => new Promise(() => {}); // still fetching
    mount();
    const btn = await screen.findByRole("button", { name: "Refresh proxy status" });
    expect(btn).toHaveAttribute("aria-busy", "true");
    expect(screen.getAllByRole("button", { name: "View logs" })).toHaveLength(1);
  });

  it("network settings save toasts Saved", async () => {
    nav.tab = "maintenance";
    stubs.fns.setServerNetwork = async () => ({ ok: true });
    mount();
    const card = (await waitFor(() => {
      const el = document.getElementById("wildcard");
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    fireEvent.click(within(card).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toasts).toContainEqual({ message: "Saved", type: "success" }));
  });

  it("the Builds card shows the automatic count and saves a fixed number", async () => {
    nav.tab = "maintenance";
    const calls: unknown[][] = [];
    stubs.fns.getServer = async () => server();
    stubs.fns.setServerBuildSlots = async (...a: unknown[]) => {
      calls.push(a);
      return { ok: true };
    };
    mount();
    const select = (await screen.findByLabelText("Builds at once")) as HTMLSelectElement;
    expect(select.value).toBe("auto");
    expect(within(select).getByRole("option", { name: "Automatic (by free memory)" })).toBeInTheDocument();
    const card = select.closest("section") ?? select.parentElement!.parentElement!;
    const save = within(card as HTMLElement).getByRole("button", { name: "Save" });
    expect(save).toBeDisabled(); // nothing changed yet
    fireEvent.change(select, { target: { value: "2" } });
    fireEvent.click(save);
    await waitFor(() => expect(calls).toEqual([["s1", 2]]));
    await waitFor(() => expect(toasts).toContainEqual({ message: "Saved", type: "success" }));
  });

  it("the Maintenance tab has the Reboot card, typed to this server's name", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServerReboot = async () => ({ active: null, last: null });
    stubs.fns.getServerRebootPreview = async () => ({ containers: 4, domains: 2, hostsHub: false, agentOnline: true });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Reboot now" }));
    expect(await screen.findByLabelText(/Type the server name box/)).toBeInTheDocument();
  });

  it("the proxy files are not called empty to a member who may not read them", async () => {
    nav.tab = "maintenance";
    const { ApiError } = await import("../../../../lib/api");
    stubs.fns.listProxyDynamicConfigs = async () => { throw new ApiError(403, "your access is limited to some projects of this team"); };
    mount();
    expect(await screen.findByText("The reverse proxy that routes traffic and manages SSL for apps with a domain.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("No custom dynamic configuration files yet.")).toBeNull());
  });

  it("proxy dynamic config save toasts saved and applied", async () => {
    nav.tab = "maintenance";
    stubs.fns.listProxyDynamicConfigs = async () => ({ configs: [{ name: "rl", content: "a: 1" }] });
    stubs.fns.putProxyDynamicConfig = async () => ({ ok: true });
    mount();
    const ta = await screen.findByLabelText("user-rl.yml");
    fireEvent.change(ta, { target: { value: "a: 2" } });
    fireEvent.click(within(ta.parentElement as HTMLElement).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toastTexts()).toContain("Configuration saved and applied"));
  });

  it("tunnel setup toasts that it is connecting", async () => {
    nav.tab = "maintenance";
    stubs.fns.getTunnelStatus = async () => ({ configured: false, status: null });
    stubs.fns.setupTunnel = async () => ({ configured: true, status: "connecting" });
    mount();
    fireEvent.change(await screen.findByLabelText(/Cloudflare API token/), { target: { value: "tok" } });
    fireEvent.change(screen.getByLabelText(/Cloudflare account ID/), { target: { value: "acc" } });
    fireEvent.change(screen.getByLabelText(/Zone \(your Cloudflare domain\)/), { target: { value: "example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect Cloudflare" }));
    await waitFor(() => expect(toastTexts()).toContain("Tunnel created — connecting to Cloudflare…"));
  });

  it("tunnel disconnect shows progress then toasts", async () => {
    nav.tab = "maintenance";
    let release: (v: unknown) => void = () => {};
    stubs.fns.getTunnelStatus = async () => ({ configured: true, status: "connected", zoneName: "example.com", wildcardDomain: "apps.example.com", lastError: null });
    stubs.fns.teardownTunnel = () => new Promise((r) => { release = r; });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect tunnel" }));
    await confirmDialog();
    const busy = await screen.findByRole("button", { name: "Disconnecting…" });
    expect(busy).toHaveAttribute("aria-busy", "true");
    await act(async () => release({ ok: true }));
    await waitFor(() => expect(toastTexts()).toContain("Tunnel disconnected"));
  });

  it("agent update shows a restarting state, then toasts the new version", async () => {
    nav.tab = "updates";
    let version = "0.1.0";
    stubs.fns.getServer = async () => server({ agentVersion: version });
    stubs.fns.updateAgent = async () => ({ status: "ok", total: 1, sent: 1, offline: 0, skipped: 0, results: [{ serverId: "s1", status: "sent" }] });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Update agent" }));
    await confirmDialog();
    expect(await screen.findByRole("button", { name: "Restarting…" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("status")).toHaveTextContent("restarting on the new version");
    expect(toastTexts()).not.toContain("Agent updated to 0.2.0");
    version = "0.2.0";
    await act(async () => { await qc.invalidateQueries({ queryKey: ["server", "s1"] }); });
    await waitFor(() => expect(toastTexts()).toContain("Agent updated to 0.2.0"));
    expect(await screen.findByRole("button", { name: "Update agent" })).toBeEnabled();
  });

  it("work is running on the server: a restore is named, and the forced update carries its id", async () => {
    nav.tab = "updates";
    const calls: unknown[][] = [];
    stubs.fns.getServer = async () => server({ agentVersion: "0.1.0" });
    stubs.fns.getAgentFleetStatus = async () => ({ current: "0.2.0", total: 1, outdated: 1, outdatedServerIds: ["s1"], autoUpdate: false, hubBehind: false, failed: [], held: [{ serverId: "s1", inFlight: [{ kind: "restore", id: "r1", label: "shop", serverIds: ["s1"], teamId: "t1", since: "2026-12-26T10:00:00.000Z" }] }] });
    stubs.fns.updateAgent = async (...a: unknown[]) => (calls.push(a), { status: "ok", total: 1, sent: 1, offline: 0, skipped: 0, results: [{ serverId: "s1", status: "sent" }] });
    mount();
    await screen.findByTestId("agent-update-held");
    fireEvent.click(await screen.findByRole("button", { name: "Update agent" }));
    expect(await screen.findByText(/A restore is overwriting data right now: shop\./)).toBeInTheDocument();
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Update and cut off the restore" }));
    await waitFor(() => expect(calls).toEqual([["s1", true, ["r1"]]]));
  });

  it("an agent update that failed on the server says where and why, and the card stops waiting", async () => {
    nav.tab = "updates";
    let failed: unknown[] = [];
    stubs.fns.getServer = async () => server({ agentVersion: "0.1.0" });
    stubs.fns.getAgentFleetStatus = async () => ({ current: "0.2.0", total: 1, outdated: 1, outdatedServerIds: ["s1"], autoUpdate: false, hubBehind: false, held: [], failed });
    stubs.fns.updateAgent = async () => ({ status: "ok", total: 1, sent: 1, offline: 0, skipped: 0, results: [{ serverId: "s1", status: "sent" }] });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Update agent" }));
    await confirmDialog();
    expect(await screen.findByRole("button", { name: "Restarting…" })).toBeTruthy();
    failed = [{ serverId: "s1", to: "0.2.0", phase: "pull", error: "docker pull: failed to cleanup extract", at: "2026-12-19T10:00:00.000Z" }];
    await act(async () => { await qc.invalidateQueries({ queryKey: ["agentFleetStatus"] }); });
    const alert = await screen.findByTestId("agent-update-failed");
    expect(alert).toHaveTextContent("The update to 0.2.0 failed while pulling the image");
    expect(alert).toHaveTextContent("docker pull: failed to cleanup extract");
    expect(await screen.findByRole("button", { name: "Update agent" })).toBeEnabled();
  });

  it("the protection switch says what a protected server is kept out of and saves it", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ canWrite: true, bulkProtected: false });
    const set = vi.fn(async () => ({ ok: true }));
    stubs.fns.setServerProtection = set;
    mount();
    const box = (await screen.findByRole("checkbox", { name: "Protect this server from fleet-wide operations" })) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByText(/bulk commands, fleet OS updates, automatic cleanup and automatic agent updates/)).toBeTruthy();
    fireEvent.click(box);
    await waitFor(() => expect(set).toHaveBeenCalledWith("s1", true));
  });

  it("taking the protection off asks first, naming what reaches the server again; cancelling changes nothing", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ canWrite: true, bulkProtected: true });
    const set = vi.fn(async () => ({ ok: true }));
    stubs.fns.setServerProtection = set;
    mount();
    const box = (await screen.findByRole("checkbox", { name: "Protect this server from fleet-wide operations" })) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    const first = await screen.findByRole("dialog");
    expect(first).toHaveTextContent(/bulk commands, fleet OS updates, automatic cleanup and automatic agent updates/);
    fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(set).not.toHaveBeenCalled();
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove protection" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("s1", false));
  });

  const pkgInfo = (o: Record<string, unknown> = {}) => ({
    supported: true, manager: "apt", checkFailed: false, rebootRequired: false, count: 1, dpkgInterrupted: null, applyRunning: false,
    packages: [{ name: "openssl", current: "1", candidate: "2" }], ...o,
  });

  const pkgs = (...names: string[]) => names.map((name) => ({ name, current: "1", candidate: "2" }));
  const err = (status: number, message: string) => Object.assign(new Error(message), { status });
  const clickCheck = async () => fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));

  it("with the agent offline, the proxy card offers no start, restart, stop or log read", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ canWrite: true, status: "OFFLINE", lastSeenAt: new Date(Date.now() - 3_600_000).toISOString() });
    mount();
    for (const name of ["Start", "Restart", "Stop", "View logs"]) {
      const b = (await screen.findAllByRole("button", { name })).find((x) => x.closest("section")?.textContent?.includes("Proxy")) as HTMLButtonElement | undefined;
      if (b) expect(b.disabled).toBe(true);
    }
    expect(screen.getAllByRole("button").some((b) => (b.getAttribute("title") ?? "").includes("the proxy can be started"))).toBe(true);
  });

  it("with the agent offline, proxy files can be read but not changed", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ canWrite: true, status: "OFFLINE", lastSeenAt: new Date(Date.now() - 3_600_000).toISOString() });
    stubs.fns.listProxyDynamicConfigs = async () => ({ configs: [{ name: "rl", content: "a: 1" }] });
    mount();
    const ta = await screen.findByLabelText("user-rl.yml");
    fireEvent.change(ta, { target: { value: "a: 2" } });
    fireEvent.change(screen.getByLabelText("Name (lowercase, e.g. my-middlewares)"), { target: { value: "new" } });
    fireEvent.change(screen.getByLabelText("Traefik dynamic configuration (YAML)"), { target: { value: "b: 1" } });
    const row = within(ta.parentElement as HTMLElement);
    for (const b of [row.getByRole("button", { name: "Save" }), row.getByRole("button", { name: "Delete" }), screen.getByRole("button", { name: "Create" })]) {
      expect(b).toBeDisabled();
      expect(b.getAttribute("title")).toMatch(/agent is offline/);
    }
  });

  it("with the agent offline, a tunnel can be disconnected but not connected", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ canWrite: true, status: "OFFLINE", lastSeenAt: new Date(Date.now() - 3_600_000).toISOString() });
    stubs.fns.getTunnelStatus = async () => ({ configured: false, status: null });
    mount();
    fireEvent.change(await screen.findByLabelText(/Cloudflare API token/), { target: { value: "tok" } });
    fireEvent.change(screen.getByLabelText(/Cloudflare account ID/), { target: { value: "acc" } });
    fireEvent.change(screen.getByLabelText(/Zone \(your Cloudflare domain\)/), { target: { value: "example.com" } });
    const connect = screen.getByRole("button", { name: "Connect Cloudflare" });
    expect(connect).toBeDisabled();
    expect(connect.getAttribute("title")).toMatch(/agent is offline/);
    cleanup();
    stubs.fns.getTunnelStatus = async () => ({ configured: true, status: "connected", zoneName: "example.com", wildcardDomain: null, lastError: null });
    mount();
    expect(await screen.findByRole("button", { name: "Disconnect tunnel" })).toBeEnabled();
  });

  it("with the agent offline, a cleanup is not run from the card (and it says why); its schedule settings stay editable", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ canWrite: true, status: "OFFLINE", lastSeenAt: new Date(Date.now() - 3_600_000).toISOString() });
    const clean = vi.fn(async () => ({ ok: true, reclaimed: "0B", output: "" }));
    stubs.fns.cleanupServer = clean;
    mount();
    const btn = (await screen.findByRole("button", { name: "Clean up now" })) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("title")).toMatch(/agent is offline/);
    fireEvent.click(btn);
    expect(clean).not.toHaveBeenCalled();
    expect((within(document.getElementById("cleanup-card")!).getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("with the agent offline, checking for updates is not offered (and says why); the nightly window stays editable", async () => {
    nav.tab = "updates";
    stubs.fns.getServer = async () => server({ status: "OFFLINE", lastSeenAt: new Date(Date.now() - 3_600_000).toISOString(), patchCheck: { checkedAt: "2026-12-20T03:00:00Z", count: 4, security: 1, reboot: false, error: null } });
    const check = vi.fn(async () => pkgInfo());
    stubs.fns.checkUpdates = check;
    mount();
    const btn = (await screen.findByRole("button", { name: "Check for updates" })) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("title")).toMatch(/agent is offline/);
    fireEvent.click(btn);
    expect(check).not.toHaveBeenCalled();
    expect((screen.getByRole("checkbox", { name: /Install updates every night/ }) as HTMLInputElement).disabled).toBe(false);
  });

  it("shows the last stored check (the daily one included) until a fresh check answers here", async () => {
    nav.tab = "updates";
    stubs.fns.getServer = async () => server({ patchCheck: { checkedAt: "2026-12-20T03:00:00Z", count: 4, security: 1, reboot: true, error: null } });
    stubs.fns.checkUpdates = async () => pkgInfo({ count: 0, packages: [] });
    mount();
    const line = await screen.findByTestId("patch-last-check");
    expect(line.textContent).toMatch(/Last checked .*: 4 update\(s\) available, 1 of them security updates\. A reboot is pending\./);
    await clickCheck();
    await waitFor(() => expect(screen.queryByTestId("patch-last-check")).toBeNull());
  });

  it("turns the nightly update window on at an hour, and says what it does in the server's time zone", async () => {
    nav.tab = "updates";
    stubs.fns.getServer = async () => server({ timezone: "Europe/Istanbul", patchWindow: { enabled: false, hour: 3, lastAppliedAt: null } });
    const set = vi.fn(async () => ({ ok: true }));
    stubs.fns.setPatchWindow = set;
    mount();
    const box = (await screen.findByLabelText("Install updates every night at")) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByTestId("patch-window").textContent).toMatch(/Europe\/Istanbul.*not rebooted unless you allow it/);
    fireEvent.click(box);
    fireEvent.change(screen.getByLabelText("Hour of the nightly update"), { target: { value: "4" } });
    fireEvent.click(within(screen.getByTestId("patch-window")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("s1", { enabled: true, hour: 4, reboot: false }));
  });

  it("lets the nightly update restart the server only after its name is typed", async () => {
    nav.tab = "updates";
    stubs.fns.getServer = async () => server({ name: "box", patchWindow: { enabled: true, hour: 3, reboot: false, lastAppliedAt: null } });
    const set = vi.fn(async () => ({ ok: true }));
    stubs.fns.setPatchWindow = set;
    mount();
    fireEvent.click(await screen.findByLabelText("Restart the server when an update needs it"));
    const save = within(screen.getByTestId("patch-window")).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Type box to allow it"), { target: { value: "box" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(set).toHaveBeenCalledWith("s1", { enabled: true, hour: 3, reboot: true, confirmName: "box" }));
  });

  it("a server that may already restart at night keeps that without typing the name again", async () => {
    nav.tab = "updates";
    stubs.fns.getServer = async () => server({ name: "box", patchWindow: { enabled: true, hour: 3, reboot: true, lastAppliedAt: null } });
    const set = vi.fn(async () => ({ ok: true }));
    stubs.fns.setPatchWindow = set;
    mount();
    expect(((await screen.findByLabelText("Restart the server when an update needs it")) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByLabelText("Type box to allow it")).toBeNull();
    fireEvent.change(screen.getByLabelText("Hour of the nightly update"), { target: { value: "5" } });
    fireEvent.click(within(screen.getByTestId("patch-window")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith("s1", { enabled: true, hour: 5, reboot: true }));
  });

  it("says when a protected server's nightly window does not run, and when it last installed", async () => {
    nav.tab = "updates";
    stubs.fns.getServer = async () => server({ bulkProtected: true, patchWindow: { enabled: true, hour: 2, lastAppliedAt: "2026-12-19T02:00:00Z" } });
    mount();
    const w = await screen.findByTestId("patch-window");
    expect(w.textContent).toMatch(/does not run while that protection is on/);
    expect(w.textContent).toMatch(/Last installed at night/);
  });

  it("says why the last stored check could not tell", async () => {
    nav.tab = "updates";
    stubs.fns.getServer = async () => server({ patchCheck: { checkedAt: "2026-12-20T03:00:00Z", count: null, security: null, reboot: null, error: "host_unreachable" } });
    mount();
    expect((await screen.findByTestId("patch-last-check")).textContent).toMatch(/could not tell: the agent could not reach the host/);
  });

  it("says how many of the updates are security updates when the server's package manager tells", async () => {
    nav.tab = "updates";
    stubs.fns.checkUpdates = async () => pkgInfo({ count: 3, securityCount: 2, packages: [...pkgs("openssl", "libssl3"), ...pkgs("vim")] });
    mount();
    await clickCheck();
    expect(await screen.findByText("2 of them are security updates")).toBeTruthy();
  });

  it("update all re-checks by itself, clears the applied rows and toasts what changed", async () => {
    nav.tab = "updates";
    let calls = 0;
    stubs.fns.checkUpdates = async () => (++calls === 1 ? pkgInfo({ count: 2, packages: pkgs("docker-ce", "openssl") }) : pkgInfo({ count: 0, packages: [], rebootRequired: true }));
    stubs.fns.upgradeAll = async () => ({ output: "done", exitCode: 0 });
    mount();
    await clickCheck();
    expect(await screen.findByText("docker-ce")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    await waitFor(() => expect(toastTexts()).toContain("2 package(s) updated — the server is up to date."));
    await waitFor(() => expect(toastTexts()).toContain("Updates applied — a reboot is required to finish them."));
    expect(calls).toBe(2); // no manual second click
    expect(screen.queryByText("docker-ce")).toBeNull();
    expect(screen.getByText("Your server is up to date.")).toBeInTheDocument();
    expect(screen.getByText("A reboot is required to finish applying updates.")).toBeInTheDocument();
  });

  it("'reboot when done' asks for the server's name, sends it with the update and says the reboot started", async () => {
    nav.tab = "updates";
    let calls = 0;
    stubs.fns.checkUpdates = async () => (++calls === 1 ? pkgInfo({ count: 1, packages: pkgs("openssl") }) : pkgInfo({ count: 0, packages: [] }));
    const upgradeAll = vi.fn(async () => ({ output: "done", exitCode: 0, reboot: { id: "r1", state: "STARTING" } }));
    stubs.fns.upgradeAll = upgradeAll;
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByLabelText("Reboot when the update is done"));
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    fireEvent.change(await screen.findByLabelText("Type box to confirm."), { target: { value: "box" } });
    fireEvent.click(screen.getByRole("button", { name: "Update and reboot" }));
    await waitFor(() => expect(upgradeAll).toHaveBeenCalledWith("s1", "except-engine", { confirmName: "box" }));
    await waitFor(() => expect(toastTexts()).toContain("The update is done; the server is rebooting."));
  });

  it("a reboot the hub refused after the update is said, with its reason", async () => {
    nav.tab = "updates";
    let calls = 0;
    stubs.fns.checkUpdates = async () => (++calls === 1 ? pkgInfo({ count: 1, packages: pkgs("openssl") }) : pkgInfo({ count: 0, packages: [] }));
    stubs.fns.upgradeAll = async () => ({ output: "done", exitCode: 0, rebootError: "a deploy is running on this server" });
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByLabelText("Reboot when the update is done"));
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    fireEvent.change(await screen.findByLabelText("Type box to confirm."), { target: { value: "box" } });
    fireEvent.click(screen.getByRole("button", { name: "Update and reboot" }));
    await waitFor(() => expect(toastTexts()).toContain("The update is done, but the reboot did not start: a deploy is running on this server"));
  });

  it("the reboot-required banner links to the Reboot card (the page never reboots anything itself)", async () => {
    nav.tab = "updates";
    stubs.fns.checkUpdates = async () => pkgInfo({ count: 0, packages: [], rebootRequired: true });
    const reboot = vi.fn();
    stubs.fns.requestServerReboot = reboot;
    mount();
    await clickCheck();
    expect(await screen.findByText("A reboot is required to finish applying updates.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reboot this server…" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reboot this server…" }));
    expect(reboot).not.toHaveBeenCalled();
  });

  it("a single-package update reports the counts and keeps the remaining rows", async () => {
    nav.tab = "updates";
    let calls = 0;
    stubs.fns.checkUpdates = async () => (++calls === 1 ? pkgInfo({ count: 2, packages: pkgs("curl", "openssl") }) : pkgInfo({ count: 1, packages: pkgs("openssl") }));
    stubs.fns.upgradeOne = async () => ({ output: "ok", exitCode: 0 });
    mount();
    await clickCheck();
    fireEvent.click((await screen.findAllByRole("button", { name: "Update" }))[0]);
    await waitFor(() => expect(toastTexts()).toContain("curl updated — 1 package(s) still pending."));
    expect(screen.queryByText("curl")).toBeNull();
    expect(screen.getByText("openssl")).toBeInTheDocument();
  });

  it("warns when an update leaves everything pending", async () => {
    nav.tab = "updates";
    stubs.fns.checkUpdates = async () => pkgInfo({ count: 1, packages: pkgs("linux-image") });
    stubs.fns.upgradeAll = async () => ({ output: "kept back", exitCode: 0 });
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    await waitFor(() => expect(toasts.some((x) => x.type === "error" && /No packages were updated — 1 still pending/.test(x.message))).toBe(true));
  });

  it("when the update restarts Docker the card waits for the agent and re-checks instead of showing stale rows", async () => {
    nav.tab = "updates";
    patchTiming.intervalMs = 5;
    let phase: "before" | "down" | "up" = "before";
    let downChecks = 0;
    stubs.fns.checkUpdates = async () => {
      if (phase === "before") return pkgInfo({ count: 2, packages: pkgs("docker-ce", "containerd.io") });
      if (phase === "down" && ++downChecks < 3) throw err(503, "The agent is offline — try again once it reconnects.");
      return pkgInfo({ count: 0, packages: [] });
    };
    stubs.fns.upgradeAll = async () => { phase = "down"; throw err(503, "agent disconnected"); };
    mount();
    await clickCheck();
    expect(await screen.findByText("docker-ce")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    expect(await screen.findByText(/reconnecting/)).toBeInTheDocument();
    expect(screen.queryByText("docker-ce")).toBeNull(); // stale rows are not shown while waiting
    await waitFor(() => expect(toastTexts()).toContain("2 package(s) updated. The agent restarted during the update and is back online — the server is up to date."));
    expect(screen.getByText("Your server is up to date.")).toBeInTheDocument();
    expect(downChecks).toBe(3);
    expect(toasts.filter((x) => x.type === "error")).toHaveLength(0);
  });

  it("hides the stale list and says so when the re-check never gets an answer", async () => {
    nav.tab = "updates";
    patchTiming.intervalMs = 5;
    patchTiming.deadlineMs = 40;
    let after = false;
    stubs.fns.checkUpdates = async () => {
      if (!after) return pkgInfo({ rebootRequired: true });
      throw err(503, "offline");
    };
    stubs.fns.upgradeAll = async () => { after = true; return { output: "done", exitCode: 0 }; };
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    await waitFor(() => expect(toasts.some((x) => x.type === "error" && /could not be re-checked/.test(x.message))).toBe(true));
    expect(screen.queryByText("openssl")).toBeNull();
    expect(screen.queryByText("A reboot is required to finish applying updates.")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("press “Check for updates”");
    expect(toastTexts()).not.toContain("Updates applied");
  });

  it("a refused apply (4xx) toasts the error and leaves the list alone", async () => {
    nav.tab = "updates";
    let calls = 0;
    stubs.fns.checkUpdates = async () => { calls++; return pkgInfo(); };
    stubs.fns.upgradeAll = async () => { throw err(403, "no permission"); };
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    await waitFor(() => expect(toasts).toContainEqual({ message: "no permission", type: "error" }));
    expect(calls).toBe(1);
    expect(screen.getByText("openssl")).toBeInTheDocument();
  });

  it("a non-zero apply exit toasts a failure with counts instead of success", async () => {
    nav.tab = "updates";
    let calls = 0;
    stubs.fns.checkUpdates = async () => (++calls === 1 ? pkgInfo({ count: 2, packages: pkgs("a", "b") }) : pkgInfo({ count: 1, packages: pkgs("b") }));
    stubs.fns.upgradeAll = async () => ({ output: "E: broken", exitCode: 100 });
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    await waitFor(() => expect(toasts.some((x) => x.type === "error" && /did not finish cleanly — 1 package\(s\) updated, 1 still pending/.test(x.message))).toBe(true));
    expect(toastTexts()).not.toContain("Updates applied");
  });

  it("the per-package Update button shows loading on its own row", async () => {
    nav.tab = "updates";
    stubs.fns.checkUpdates = async () => pkgInfo();
    stubs.fns.upgradeOne = () => new Promise(() => {});
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    const busy = await screen.findByRole("button", { name: "Updating…" });
    expect(busy).toHaveAttribute("aria-busy", "true");
  });
});

describe("server overview: scan and Seal", () => {
  it("explains Seal with a one-line tooltip wired to its button", async () => {
    stubs.fns.getServer = async () => server({ seal: "abc" });
    mount();
    const btn = await screen.findByRole("button", { name: "About Seal" });
    const tip = screen.getByRole("tooltip");
    expect(btn.getAttribute("aria-describedby")).toBe(tip.id);
    expect(tip.textContent).toMatch(/identity key/);
  });

  it("shows the scan card on the overview and sends a suggested adoption to the Maintenance tab's adopt card", async () => {
    stubs.fns.getServerScan = async () => ({
      report: {
        v: 1, scannedAt: new Date().toISOString(), host: { status: "ok", reason: null },
        docker: { available: true, total: 1, running: 1, tugra: 0, truncated: false },
        software: [{ id: "redis", label: "Redis", kind: "database", logo: "redis", count: 1, containers: ["cache"] }],
        containers: [{ name: "cache", image: "redis:7", state: "running", project: null, service: null, software: "redis", managedBy: null, ports: [], adoptable: true }],
        composeProjects: [], pm2: [], sites: [], services: [], ports: [],
      },
    });
    mount();
    expect(await screen.findByText("What runs on this server")).toBeInTheDocument();
    expect(await screen.findByText("1 container can be adopted as a Tugra app.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Scan again" })).toBeInTheDocument();
  });
});

describe("server patching: Ubuntu phased updates", () => {
  const info = (o: Record<string, unknown> = {}) => ({
    supported: true, manager: "apt", checkFailed: false, rebootRequired: false, count: 0, dpkgInterrupted: null, applyRunning: false,
    packages: [], phased: [{ name: "snapd", current: "2.76.3", candidate: "2.78" }], ...o,
  });
  const clickCheck = async () => fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));

  it("shows a phased package in its own muted section, not in the count, with the explanation", async () => {
    nav.tab = "updates";
    stubs.fns.checkUpdates = async () => info();
    mount();
    await clickCheck();
    const section = await screen.findByTestId("phased-updates");
    expect(within(section).getByText("snapd")).toBeInTheDocument();
    expect(section).toHaveTextContent("Ubuntu is rolling this update out gradually; it installs automatically when this server's turn comes.");
    expect(within(section).getByRole("button", { name: "Install now" })).toBeEnabled();
    expect(screen.getByText("Your server is up to date.")).toBeInTheDocument();
    expect(screen.queryByText(/can be upgraded/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
  });

  it("no phased section when nothing is phased (also for a hub that does not send the field)", async () => {
    nav.tab = "updates";
    stubs.fns.checkUpdates = async () => info({ phased: undefined });
    mount();
    await clickCheck();
    expect(await screen.findByText("Your server is up to date.")).toBeInTheDocument();
    expect(screen.queryByTestId("phased-updates")).toBeNull();
  });

  it("Install now forces just that package through upgradePhased; Update all and Update never do", async () => {
    nav.tab = "updates";
    let calls = 0;
    const upgradePhased = vi.fn(async () => ({ output: "ok", exitCode: 0 }));
    const upgradeOne = vi.fn(async () => ({ output: "", exitCode: 0 }));
    const upgradeAll = vi.fn(async () => ({ output: "", exitCode: 0 }));
    stubs.fns.checkUpdates = async () => (++calls === 1 ? info({ count: 1, packages: [{ name: "vim", current: "1", candidate: "2" }] }) : info({ count: 1, packages: [{ name: "vim", current: "1", candidate: "2" }], phased: [] }));
    Object.assign(stubs.fns, { upgradePhased, upgradeOne, upgradeAll });
    mount();
    await clickCheck();
    fireEvent.click(await within(await screen.findByTestId("phased-updates")).findByRole("button", { name: "Install now" }));
    await waitFor(() => expect(toastTexts()).toContain("snapd updated — 1 package(s) still pending."));
    expect(upgradePhased).toHaveBeenCalledWith("s1", "snapd");
    expect(upgradeOne).not.toHaveBeenCalled();
    expect(upgradeAll).not.toHaveBeenCalled();
    expect(screen.queryByTestId("phased-updates")).toBeNull();
    expect(screen.getByText("vim")).toBeInTheDocument(); // the normal list is untouched
  });

  it("the normal update buttons never claim a phased package", async () => {
    nav.tab = "updates";
    const upgradePhased = vi.fn(async () => ({ output: "", exitCode: 0 }));
    const upgradeAll = vi.fn(async () => ({ output: "", exitCode: 0 }));
    stubs.fns.checkUpdates = async () => info({ count: 1, packages: [{ name: "vim", current: "1", candidate: "2" }] });
    Object.assign(stubs.fns, { upgradePhased, upgradeAll });
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    await waitFor(() => expect(upgradeAll).toHaveBeenCalledTimes(1));
    expect(upgradePhased).not.toHaveBeenCalled();
  });

  it("an update that apt still defers for phasing says so instead of 'held back'", async () => {
    nav.tab = "updates";
    let calls = 0;
    const pkg = { name: "snapd", current: "2.76.3", candidate: "2.78" };
    stubs.fns.checkUpdates = async () => (++calls === 1 ? info({ count: 1, packages: [pkg], phased: [] }) : info({ count: 0, packages: [], phased: [pkg] }));
    stubs.fns.upgradeAll = async () => ({ output: "The following upgrades have been deferred due to phasing:\n  snapd", exitCode: 0 });
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    await waitFor(() => expect(toasts.some((x) => /deferred by Ubuntu's phased rollout/.test(x.message))).toBe(true));
    expect(toasts.some((x) => /held back/.test(x.message))).toBe(false);
    expect(await screen.findByTestId("phased-updates")).toBeInTheDocument();
  });

  it("the generic 'held back' hint stays for a package that is still pending and not phased", async () => {
    nav.tab = "updates";
    const pkg = { name: "linux-image", current: "1", candidate: "2" };
    stubs.fns.checkUpdates = async () => info({ count: 1, packages: [pkg], phased: [] });
    stubs.fns.upgradeAll = async () => ({ output: "kept back", exitCode: 0 });
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    await waitFor(() => expect(toasts.some((x) => x.type === "error" && /held back/.test(x.message))).toBe(true));
  });
});

describe("server patching: interrupted dpkg and a still-running update", () => {
  const info = (o: Record<string, unknown> = {}) => ({
    supported: true, manager: "apt", checkFailed: false, rebootRequired: false, count: 1, dpkgInterrupted: null, applyRunning: false,
    packages: [{ name: "openssl", current: "1", candidate: "2" }], ...o,
  });
  const brokenEngine = { packages: [{ name: "docker-ce", state: "half-configured" }, { name: "containerd.io", state: "unpacked" }], containerEngine: true };
  const clickCheck = async () => fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));

  it("a check shows the half-configured engine as its own warning with the remedy — and only checks", async () => {
    nav.tab = "updates";
    const upgradeAll = vi.fn(async () => ({ output: "", exitCode: 0 }));
    stubs.fns.checkUpdates = async () => info({ dpkgInterrupted: brokenEngine });
    stubs.fns.upgradeAll = upgradeAll;
    mount();
    await clickCheck();
    const banner = await screen.findByTestId("dpkg-interrupted");
    expect(banner).toHaveTextContent("docker-ce (half-configured), containerd.io (unpacked)");
    expect(banner).toHaveTextContent("Checking never repairs this");
    expect(banner).toHaveTextContent("container engine");
    expect(banner).toHaveTextContent("restarts Docker");
    expect(banner).toHaveTextContent("“Update all (restarts apps)”");
    expect(upgradeAll).not.toHaveBeenCalled();
  });

  it("a non-engine interrupted package shows the remedy without the Docker-restart warning, and updating needs no extra confirmation", async () => {
    nav.tab = "updates";
    const upgradeAll = vi.fn(async () => ({ output: "", exitCode: 0 }));
    let calls = 0;
    stubs.fns.checkUpdates = async () => (++calls === 1 ? info({ dpkgInterrupted: { packages: [{ name: "man-db", state: "triggers-pending" }], containerEngine: false } }) : info({ count: 0, packages: [] }));
    stubs.fns.upgradeAll = upgradeAll;
    mount();
    await clickCheck();
    const banner = await screen.findByTestId("dpkg-interrupted");
    expect(banner).toHaveTextContent("man-db (triggers-pending)");
    expect(banner).not.toHaveTextContent("restarts Docker");
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    await waitFor(() => expect(upgradeAll).toHaveBeenCalledTimes(1));
  });

  it("updating with a half-configured engine asks first: cancel runs nothing, confirm runs the update", async () => {
    nav.tab = "updates";
    const upgradeAll = vi.fn(async () => ({ output: "", exitCode: 0 }));
    let calls = 0;
    stubs.fns.checkUpdates = async () => (++calls === 1 ? info({ dpkgInterrupted: brokenEngine }) : info({ count: 0, packages: [] }));
    stubs.fns.upgradeAll = upgradeAll;
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("docker-ce, containerd.io");
    expect(dialog).toHaveTextContent("restarts Docker");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(upgradeAll).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    fireEvent.click(await screen.findByRole("button", { name: "Update and restart Docker" }));
    await waitFor(() => expect(upgradeAll).toHaveBeenCalledTimes(1));
    expect(upgradeAll).toHaveBeenCalledWith("s1", "all"); // the except-engine run refuses a half-configured engine, so this one must not use it
  });

  it("nothing to upgrade but dpkg interrupted is NOT 'up to date': it offers to finish the update", async () => {
    nav.tab = "updates";
    stubs.fns.checkUpdates = async () => info({ count: 0, packages: [], dpkgInterrupted: { packages: [{ name: "vim", state: "half-configured" }], containerEngine: false } });
    mount();
    await clickCheck();
    expect(await screen.findByRole("button", { name: "Finish interrupted update" })).toBeEnabled();
    expect(screen.queryByText("Your server is up to date.")).toBeNull();
  });

  it("after an update the card keeps waiting while the host still reports the update running, then shows the result", async () => {
    nav.tab = "updates";
    patchTiming.intervalMs = 5;
    let phase: "before" | "running" | "done" = "before";
    let runningChecks = 0;
    let seen = false; // the host keeps reporting "running" until the test has seen the waiting state (no race under load)
    stubs.fns.checkUpdates = async () => {
      if (phase === "before") return info();
      if (phase === "running" && (!seen || runningChecks < 2)) { runningChecks++; return info({ applyRunning: true }); }
      return info({ count: 0, packages: [] });
    };
    stubs.fns.upgradeAll = async () => { phase = "running"; throw Object.assign(new Error("Bad Gateway"), { status: 502 }); }; // the hub went down with Docker
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    expect(await screen.findByText(/still running on this server/)).toBeInTheDocument();
    seen = true;
    await waitFor(() => expect(screen.getByText("Your server is up to date.")).toBeInTheDocument());
    expect(runningChecks).toBeGreaterThanOrEqual(2);
    expect(toasts.filter((x) => x.type === "error")).toHaveLength(0);
  });

  it("a check that finds an update running says so and disables the update buttons", async () => {
    nav.tab = "updates";
    stubs.fns.checkUpdates = async () => info({ applyRunning: true });
    mount();
    await clickCheck();
    expect(await screen.findByText(/update is running on this server right now/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update all" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Update" })).toBeDisabled();
  });
});

describe("delete server: destroying the VM is offered only for a VM Tugra provisioned", () => {
  const open = async () => {
    nav.tab = "maintenance";
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Delete server" }));
    await screen.findByRole("dialog");
  };

  it("a provisioned VM offers 'Also destroy the VM'", async () => {
    stubs.fns.getServer = async () => server({ provider: "hetzner", providerServerId: "42" });
    await open();
    expect(screen.getByText(/Also destroy the VM at hetzner/)).toBeInTheDocument();
  });

  const remove = async (result: unknown) => {
    stubs.fns.getServer = async () => server({ provider: "hetzner", providerServerId: "42" });
    stubs.fns.deleteServer = async () => result;
    await open();
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "box" } });
    fireEvent.click(dialog.getByRole("button", { name: "Delete server" }));
  };

  it("says the server is deleted", async () => {
    await remove({ ok: true, vmLeft: null, tunnelLeft: false });
    await waitFor(() => expect(toastTexts()).toContain("box is deleted"));
  });

  it("keeps the dialog open to name a VM and a tunnel that are left behind", async () => {
    await remove({ ok: true, vmLeft: { provider: "hetzner", id: "42" }, tunnelLeft: true });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/The VM at hetzner \(ID 42\) could not be destroyed/);
    expect(alert.textContent).toMatch(/Cloudflare Tunnel tugra-s1/);
    expect(screen.getByRole("button", { name: "Go to servers" })).toBeEnabled();
    expect(toastTexts()).not.toContain("box is deleted");
  });

  it("cannot be closed while the delete runs, so what is left behind is always shown", async () => {
    let release: (v: unknown) => void = () => {};
    await remove(new Promise((r) => { release = r; }));
    await screen.findByRole("button", { name: "Deleting…" });
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await act(async () => release({ ok: true, vmLeft: { provider: "hetzner", id: "42" }, tunnelLeft: false }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/The VM at hetzner \(ID 42\)/);
  });

  it("tells it in a toast when the page was left meanwhile", async () => {
    let release: (v: unknown) => void = () => {};
    await remove(new Promise((r) => { release = r; }));
    await screen.findByRole("button", { name: "Deleting…" });
    cleanup();
    await act(async () => release({ ok: true, vmLeft: { provider: "hetzner", id: "42" }, tunnelLeft: false }));
    await waitFor(() => expect(toastTexts().join()).toMatch(/box is deleted The VM at hetzner \(ID 42\)/));
  });

  it("a hand-linked VM (out-of-band only) never offers it", async () => {
    stubs.fns.getServer = async () => server({ provider: "hetzner", providerServerId: "42", providerManualLink: true });
    await open();
    expect(screen.queryByText(/Also destroy the VM/)).toBeNull();
  });
});

describe("docker cleanup card (default-on, what it does and does not delete)", () => {
  const stateText = async () => (await screen.findByTestId("cleanup-state")).textContent ?? "";

  it("default server: shows ON with the daily schedule and the disk trigger", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ cleanupEnabled: true, cleanupCron: "0 3 * * *", cleanupThresholdPct: 80 });
    mount();
    const text = await stateText();
    expect(text).toContain("Automatic cleanup is on");
    expect(text).toContain("Runs on schedule “0 3 * * *”");
    expect(text).toContain("whenever disk usage reaches 80% (at most once an hour)");
    expect(text).toContain("Not run yet");
  });

  it("a server's own build cache and journal limits are shown and saved; blank means the defaults", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ canWrite: true, cleanupEnabled: true, cleanupCron: "0 3 * * *", cleanupCacheKeepGb: 30, cleanupJournalKeepMb: null, cleanupImagesKeep: 3 });
    const set = vi.fn(async () => ({ ok: true }));
    stubs.fns.setCleanupConfig = set;
    mount();
    const cache = (await screen.findByLabelText("Build cache kept (GB)")) as HTMLInputElement;
    const journal = screen.getByLabelText("Journal kept (MB)") as HTMLInputElement;
    await waitFor(() => expect(cache.value).toBe("30"));
    expect(journal.value).toBe("");
    expect(journal.placeholder).toBe("500");
    const images = screen.getByLabelText("Rollback images kept per app") as HTMLInputElement;
    expect(images.value).toBe("3");
    expect(images.placeholder).toBe("5");
    fireEvent.change(images, { target: { value: "1" } }); // one to go back to is always kept
    fireEvent.change(journal, { target: { value: "2000" } });
    fireEvent.change(cache, { target: { value: "" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Save" }).find((b) => b.closest("#cleanup-card"))!);
    await waitFor(() => expect(set).toHaveBeenCalledWith("s1", expect.objectContaining({ cacheKeepGb: null, journalKeepMb: 2000, imagesKeep: 2 })));
  });

  it("an interval-only schedule and a missing threshold are described honestly", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ cleanupEnabled: true, cleanupIntervalHours: 6, cleanupThresholdPct: null });
    mount();
    const text = await stateText();
    expect(text).toContain("Runs every 6 h");
    expect(text).toContain("with no disk-usage trigger");
  });

  it("explicitly OFF is shown as off (no schedule claims) with the way back on", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ cleanupEnabled: false, cleanupCron: "0 3 * * *", cleanupThresholdPct: 80 });
    mount();
    const text = await stateText();
    expect(text).toContain("Automatic cleanup is off");
    expect(text).toContain("Nothing is pruned on this server unless you press “Clean up now”");
    expect(text).not.toContain("Runs on schedule");
  });

  it("states the defaults and what it deletes and never deletes", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ cleanupEnabled: true });
    mount();
    await stateText();
    expect(screen.getByText(/dangling image layers and build cache older than 7 days/)).toBeInTheDocument();
    expect(screen.getByText(/A cleanup never deletes app images \(including rollback versions\), stopped containers, networks and volumes/)).toBeInTheDocument();
    expect(screen.getByText("Defaults for every server: on, daily at 03:00, and also whenever disk usage reaches 80%.")).toBeInTheDocument();
  });

  it("the threshold field is labelled as an extra trigger, not a gate", async () => {
    nav.tab = "maintenance";
    stubs.fns.getServer = async () => server({ cleanupEnabled: true, cleanupThresholdPct: 80 });
    mount();
    await stateText();
    expect(screen.getByLabelText("Also at disk %")).toHaveValue(80);
    expect(screen.getByText(/also runs when this server's disk usage reaches this percentage/)).toBeInTheDocument();
  });
});

describe("server patching: update without restarting Docker", () => {
  const info = (o: Record<string, unknown> = {}) => ({
    supported: true, manager: "apt", checkFailed: false, rebootRequired: false, dpkgInterrupted: null, applyRunning: false, phased: [], ...o,
  });
  const pkg = (name: string, group: "engine" | "kernel" | "other") => ({ name, group, current: "1", candidate: "2" });
  const mixed = [pkg("docker-ce", "engine"), pkg("containerd.io", "engine"), pkg("linux-image-6.8.0-50-generic", "kernel"), pkg("openssl", "other")];
  const clickCheck = async () => fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
  const checkOnce = (first: Record<string, unknown>, then: Record<string, unknown>) => {
    let calls = 0;
    stubs.fns.checkUpdates = async () => (++calls === 1 ? first : then);
  };

  it("with the engine pending: two actions, the apps-keep-running one is the default, and the list is grouped", async () => {
    nav.tab = "updates";
    stubs.fns.checkUpdates = async () => info({ count: 4, packages: mixed });
    mount();
    await clickCheck();
    const keep = await screen.findByRole("button", { name: "Update (keep apps running)" });
    const all = screen.getByRole("button", { name: "Update all (restarts apps)" });
    expect(keep).toBeEnabled();
    expect(all).toBeEnabled();
    expect(keep.compareDocumentPosition(all) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // primary first
    expect(keep).toHaveAttribute("title", expect.stringContaining("keep running"));
    expect(screen.queryByRole("button", { name: "Update all" })).toBeNull();
    const engine = screen.getByTestId("patch-group-engine");
    const kernel = screen.getByTestId("patch-group-kernel");
    const other = screen.getByTestId("patch-group-other");
    expect(within(engine).getByText("Container engine")).toBeInTheDocument();
    expect(within(engine).getByText("docker-ce")).toBeInTheDocument();
    expect(within(engine).getByText("containerd.io")).toBeInTheDocument();
    expect(within(kernel).getByText("Kernel (needs reboot)")).toBeInTheDocument();
    expect(within(kernel).getByText("linux-image-6.8.0-50-generic")).toBeInTheDocument();
    expect(within(other).getByText("Other")).toBeInTheDocument();
    expect(within(other).getByText("openssl")).toBeInTheDocument();
    expect(within(other).queryByText("docker-ce")).toBeNull();
  });

  it("the default action runs without any confirmation, leaves the engine out, and says the apps kept running", async () => {
    nav.tab = "updates";
    const upgradeAll = vi.fn(async () => ({ output: "done", exitCode: 0 }));
    stubs.fns.upgradeAll = upgradeAll;
    checkOnce(info({ count: 3, packages: [pkg("docker-ce", "engine"), pkg("containerd.io", "engine"), pkg("openssl", "other")] }), info({ count: 2, packages: [pkg("docker-ce", "engine"), pkg("containerd.io", "engine")] }));
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByRole("button", { name: "Update (keep apps running)" }));
    await waitFor(() => expect(upgradeAll).toHaveBeenCalledWith("s1", "except-engine"));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(toastTexts()).toContain("1 package(s) updated. 2 container engine package(s) were left alone so your apps kept running."));
    expect(toasts.some((x) => x.type === "error")).toBe(false);
  });

  it("updating everything including the engine is confirmed first: cancel runs nothing, confirm runs scope all", async () => {
    nav.tab = "updates";
    const upgradeAll = vi.fn(async () => ({ output: "done", exitCode: 0 }));
    stubs.fns.upgradeAll = upgradeAll;
    checkOnce(info({ count: 4, packages: mixed }), info({ count: 0, packages: [] }));
    mount();
    await clickCheck();
    fireEvent.click(await screen.findByRole("button", { name: "Update all (restarts apps)" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("docker-ce, containerd.io");
    expect(dialog).toHaveTextContent("restarts and is briefly unavailable");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(upgradeAll).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Update all (restarts apps)" }));
    fireEvent.click(await screen.findByRole("button", { name: "Update all and restart apps" }));
    await waitFor(() => expect(upgradeAll).toHaveBeenCalledWith("s1", "all"));
  });

  it("updating a single engine package is confirmed too; a non-engine row runs straight away", async () => {
    nav.tab = "updates";
    const upgradeOne = vi.fn(async () => ({ output: "", exitCode: 0 }));
    stubs.fns.upgradeOne = upgradeOne;
    checkOnce(info({ count: 4, packages: mixed }), info({ count: 3, packages: mixed.slice(1) }));
    mount();
    await clickCheck();
    const engine = await screen.findByTestId("patch-group-engine");
    fireEvent.click(within(engine).getAllByRole("button", { name: "Update" })[0]);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Updating docker-ce restarts Docker");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(upgradeOne).not.toHaveBeenCalled();
    fireEvent.click(within(engine).getAllByRole("button", { name: "Update" })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Update all and restart apps" }));
    await waitFor(() => expect(upgradeOne).toHaveBeenCalledWith("s1", "docker-ce"));
    upgradeOne.mockClear();
    fireEvent.click(within(await screen.findByTestId("patch-group-other")).getByRole("button", { name: "Update" }));
    await waitFor(() => expect(upgradeOne).toHaveBeenCalledWith("s1", "openssl"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("without the engine pending there is one plain Update all (no restart wording), still leaving the engine out", async () => {
    nav.tab = "updates";
    const upgradeAll = vi.fn(async () => ({ output: "done", exitCode: 0 }));
    stubs.fns.upgradeAll = upgradeAll;
    checkOnce(info({ count: 1, packages: [pkg("openssl", "other")] }), info({ count: 0, packages: [] }));
    mount();
    await clickCheck();
    expect(screen.queryByRole("button", { name: "Update (keep apps running)" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update all (restarts apps)" })).toBeNull();
    expect(screen.queryByTestId("patch-group-engine")).toBeNull();
    expect(screen.queryByText("Other")).toBeNull(); // a single group needs no heading
    fireEvent.click(await screen.findByRole("button", { name: "Update all" }));
    await waitFor(() => expect(upgradeAll).toHaveBeenCalledWith("s1", "except-engine"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a pending kernel update shows the reboot banner with the existing reboot link (nothing reboots by itself)", async () => {
    nav.tab = "updates";
    stubs.fns.checkUpdates = async () => info({ count: 1, packages: [pkg("linux-image-6.8.0-50-generic", "kernel")], rebootRequired: true });
    const reboot = vi.fn();
    stubs.fns.requestServerReboot = reboot;
    mount();
    await clickCheck();
    expect(await screen.findByTestId("patch-group-kernel")).toHaveTextContent("Kernel (needs reboot)");
    expect(screen.getByText("A reboot is required to finish applying updates.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reboot this server…" }));
    expect(reboot).not.toHaveBeenCalled();
  });

  it("a half-configured engine blocks the keep-running action (finishing it restarts Docker) and says why", async () => {
    nav.tab = "updates";
    const brokenEngine = { packages: [{ name: "docker-ce", state: "half-configured" }], containerEngine: true };
    stubs.fns.checkUpdates = async () => info({ count: 2, packages: [pkg("docker-ce", "engine"), pkg("openssl", "other")], dpkgInterrupted: brokenEngine });
    mount();
    await clickCheck();
    expect(await screen.findByRole("button", { name: "Update (keep apps running)" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Update all (restarts apps)" })).toBeEnabled();
    expect(screen.getByText(/only “Update all \(restarts apps\)” can do it/)).toBeInTheDocument();
  });

  it("a package list from a hub that sends no group falls back to one ungrouped list", async () => {
    nav.tab = "updates";
    stubs.fns.checkUpdates = async () => info({ count: 2, packages: [{ name: "curl", current: "1", candidate: "2" }, { name: "vim", current: "1", candidate: "2" }] });
    mount();
    await clickCheck();
    expect(await screen.findByText("curl")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update all" })).toBeEnabled();
    expect(screen.queryByText("Kernel (needs reboot)")).toBeNull();
  });
});

describe("server header: a move from Coolify", () => {
  const status = (takeover: string) => async () => ({ servers: [{ serverId: "s1", takeover, coolify: false, isCoolifyHub: false }] });

  it("shows Coolify → Tugra while the takeover of this server is running", async () => {
    stubs.fns.listTeams = async () => [{ id: "t1", name: "Team", role: "OWNER" }];
    stubs.fns.coolifyMoveStatus = status("TESTING");
    mount();
    expect((await screen.findByTestId("managed-by")).textContent).toBe("Coolify → Tugra");
  });

  it("shows nothing once the takeover is verified", async () => {
    let asked = false;
    stubs.fns.listTeams = async () => [{ id: "t1", name: "Team", role: "OWNER" }];
    stubs.fns.coolifyMoveStatus = async () => {
      asked = true;
      return status("VERIFIED")();
    };
    mount();
    await waitFor(() => expect(asked).toBe(true));
    expect(screen.queryByTestId("managed-by")).toBeNull();
  });
});
