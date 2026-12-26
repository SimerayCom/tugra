import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { ConfirmProvider } from "./confirm";
import { ImportWizard } from "./import-wizard";
import { api, ApiError } from "../lib/api";
import { subscribeToast } from "../lib/toast-bus";
import { saveLaunchHandoff } from "../lib/launch-handoff";
import type { ImportPlan, ImportOperation } from "../lib/types";
import importMessages from "../i18n/locales/en/import.json";
import { readFileSync } from "node:fs";
import path from "node:path";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

afterEach(cleanup);

let qc: QueryClient;
const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ConfirmProvider>{ui}</ConfirmProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

// Coolify opens on the agent path unless an address was handed over or remembered; the token path is one click away.
// Tests of the token form call this: it opens the token form when the wizard did not already open on it, and returns the URL field.
const openToken = async () => {
  const btn = await screen.findByRole("button", { name: "Connect with an API token" });
  if (btn.getAttribute("aria-pressed") !== "true") fireEvent.click(btn);
  return screen.findByLabelText("Coolify URL");
};

const plan: ImportPlan = {
  sourceKind: "coolify",
  mode: "copy",
  planHash: "a".repeat(32),
  warnings: ["1 service needs a read:sensitive token"],
  totals: { apps: 1, databases: 0, volumes: 0, blockers: 1 },
  items: [
    { itemRef: "app:srv:web", kind: "app", name: "web-app", proposed: {}, risks: [], dependsOn: [] },
    { itemRef: "app:srv:api", kind: "app", name: "api-blocked", proposed: {}, risks: [{ level: "blocker", code: "x", message: "nothing to deploy" }], dependsOn: [] },
  ],
};

const settledOp: ImportOperation = {
  id: "op1",
  sourceKind: "coolify",
  serverId: "srv1",
  planHash: "a".repeat(32),
  status: "SUCCEEDED",
  cancelRequested: false,
  createdAt: "2026-10-18T00:00:00.000Z",
  totals: { total: 1, done: 1, failed: 0, skipped: 0, running: 0, pending: 0, cancelled: 0, rolledBack: 0 },
  tasks: [{ itemRef: "app:srv:web", kind: "app", name: "web-app", status: "DONE", resourceType: "application", resourceId: "a1", message: null, startedAt: null, finishedAt: null }],
  plan,
};

describe("ImportWizard", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/"); // the wizard mirrors the running op into ?op=
    window.localStorage.clear(); // the last connected address is remembered between visits
    window.sessionStorage.clear();
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The post-import cutover step reads these on mount once the timeline settles; default to "not set up yet".
    vi.spyOn(api, "getCutover").mockRejectedValue(new ApiError(404, "not found"));
    vi.spyOn(api, "listDnsCredentials").mockResolvedValue([]);
    vi.spyOn(api, "importEgressIp").mockResolvedValue({ ip: null, source: "unknown" });
    // The connection test fires as soon as a URL and token are filled; default to a source that cannot say more than "reachable".
    vi.spyOn(api, "importTest").mockResolvedValue({ ok: true, apps: null, databases: null, services: null, sensitive: null });
    vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Team One" }] as never);
    vi.spyOn(api, "listServers").mockResolvedValue([{ id: "srv1", name: "Server A", teamId: "t1", status: "ONLINE", clusterId: null, tags: [] }] as never);
    // The post-import MigrateDataCard reads this on mount once the timeline settles — default to "no live token".
    vi.spyOn(api, "getMigrateCommand").mockResolvedValue({ opId: "op1", active: false, expiresAt: null, commandTemplate: "run on the source host" });
    // The streamed-volume panel polls this once the timeline settles — default to "the hub has the stream off" (renders nothing).
    vi.spyOn(api, "getOpVolumes").mockResolvedValue({ volumes: [], tokenExpiresAt: null, enabled: false });
  });
  afterEach(() => vi.restoreAllMocks());

  it("connect → preview → apply onto a target → live timeline", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(plan);
    const applySpy = vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
    vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
    wrap(<ImportWizard />);

    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));

    await screen.findByText("Import preview");
    await screen.findByRole("option", { name: "Server A" }); // target picker populated
    expect(screen.getByText("nothing to deploy")).toBeTruthy(); // blocker risk surfaced

    fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
    await screen.findByText("Imported"); // the op query resolved + the task row rendered
    expect(applySpy).toHaveBeenCalledWith({ sourceKind: "coolify", sessionId: "s1", targetServerId: "srv1", planHash: "a".repeat(32) });
    expect(screen.getByText("web-app")).toBeTruthy();
    expect(screen.getByText(/Importing/)).toBeTruthy(); // timeline header
  });

  it("prefills the Coolify address from the same-tab handoff only, never from ?url=, and ignores anything that is not http(s)", async () => {
    window.history.replaceState(null, "", "/import?url=https%3A%2F%2Fattacker.example.com");
    const none = wrap(<ImportWizard />);
    expect(((await openToken()) as HTMLInputElement).value).toBe("");
    none.unmount();
    window.history.replaceState(null, "", "/import");
    window.sessionStorage.setItem("tugra.import.prefillUrl", "https://coolify.example.com");
    const first = wrap(<ImportWizard />);
    expect(((await screen.findByLabelText("Coolify URL")) as HTMLInputElement).value).toBe("https://coolify.example.com");
    expect(window.sessionStorage.getItem("tugra.import.prefillUrl")).toBeNull();
    first.unmount();
    window.sessionStorage.setItem("tugra.import.prefillUrl", "javascript:alert(1)");
    wrap(<ImportWizard />);
    expect(((await openToken()) as HTMLInputElement).value).toBe("");
  });

  const fillCoolify = async () => {
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
    fireEvent.blur(screen.getByLabelText("Coolify URL"));
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok-12345678" } });
  };
  const refusedByIpList = () => vi.spyOn(api, "importTest").mockResolvedValue({ ok: false, code: "allowed-ips", message: 'could not reach Coolify: Coolify API error 403: "You are not allowed to access the API."' });

  it("shows no Allowed IPs help up front, nor when the token simply works", async () => {
    wrap(<ImportWizard />);
    await openToken();
    expect(screen.queryByTestId("egress-ip")).toBeNull();
    await fillCoolify();
    await waitFor(() => expect(api.importTest).toHaveBeenCalled());
    await screen.findByTestId("connection-test");
    expect(screen.queryByTestId("egress-ip")).toBeNull();
  });

  it("shows the hub's egress IP only after Coolify names its Allowed IPs list, with a copy button and the proxy note", async () => {
    vi.spyOn(api, "importEgressIp").mockResolvedValue({ ip: "203.0.113.7", source: "server" });
    refusedByIpList();
    wrap(<ImportWizard />);
    await fillCoolify();
    const box = await screen.findByTestId("egress-ip");
    expect(within(box).getByText("203.0.113.7")).toBeTruthy();
    expect(within(box).getByRole("button", { name: "Copy address" })).toBeTruthy();
    expect(box.textContent).toMatch(/Allowed IPs/);
    expect(box.textContent).toMatch(/reverse proxy or Cloudflare/);
    expect(box.textContent).toMatch(/Taken from the public address of the server this hub runs on/);
    expect(screen.getByRole("alert").textContent).toBe("Coolify does not allow this hub's address.");
  });

  it("says plainly when the hub cannot tell its address, and when the operator set it", async () => {
    refusedByIpList();
    wrap(<ImportWizard />);
    await fillCoolify();
    const unknown = await screen.findByTestId("egress-ip");
    expect(unknown.textContent).toMatch(/the address Coolify sees this hub connect from/);
    expect(unknown.textContent).toMatch(/IMPORT_EGRESS_IP/);
    expect(within(unknown).queryByRole("button", { name: "Copy address" })).toBeNull();
    cleanup();
    vi.spyOn(api, "importEgressIp").mockResolvedValue({ ip: "198.51.100.4", source: "env" });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    wrap(<ImportWizard />);
    await fillCoolify();
    const env = await screen.findByTestId("egress-ip");
    expect(within(env).getByText("198.51.100.4")).toBeTruthy();
    expect(env.textContent).toMatch(/Set by the operator/);
  });

  it("a failed lookup does not block connecting and is not shown as an address", async () => {
    vi.spyOn(api, "importEgressIp").mockRejectedValue(new ApiError(500, "boom"));
    refusedByIpList();
    wrap(<ImportWizard />);
    await fillCoolify();
    const box = await screen.findByTestId("egress-ip");
    expect(box.textContent).toMatch(/could not be asked for its address/);
    expect(screen.getByRole("button", { name: "Connect & preview" })).toBeTruthy();
  });

  it("other refusals show their own single line and never the Allowed IPs box", async () => {
    for (const [code, line] of [
      ["api-disabled", "The Coolify API is off. Turn it on under Settings, Advanced."],
      ["scoped-token", "This token covers only some projects. Create one for the whole team."],
      ["rate-limited", "Coolify is limiting requests. Wait a minute and try again."],
      ["forbidden", "Coolify refused the token."],
    ] as const) {
      cleanup();
      qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      vi.spyOn(api, "importTest").mockResolvedValue({ ok: false, code, message: "raw" });
      wrap(<ImportWizard />);
      await fillCoolify();
      expect((await screen.findByRole("alert")).textContent).toBe(line);
      expect(screen.queryByTestId("egress-ip")).toBeNull();
    }
  }, 30_000);

  it("shows the one-line connection test and fills the source team label from the team, until the person types their own", async () => {
    vi.spyOn(api, "importTest").mockResolvedValue({ ok: true, team: "Acme Team", suggestedLabel: "acme-team", apps: 19, databases: 10, services: 0, sensitive: true });
    wrap(<ImportWizard />);
    await fillCoolify();
    const line = await screen.findByTestId("connection-test");
    expect(line.textContent).toBe("✓ Acme Team, 19 apps, 10 databases · read:sensitive");
    await waitFor(() => expect((screen.getByLabelText("Source team label") as HTMLInputElement).value).toBe("acme-team"));
    // a label the person typed is kept when the token is tested again
    fireEvent.change(screen.getByLabelText("Source team label"), { target: { value: "mine" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok-87654321" } });
    await waitFor(() => expect(api.importTest).toHaveBeenCalledTimes(2));
    await screen.findByTestId("connection-test");
    expect((screen.getByLabelText("Source team label") as HTMLInputElement).value).toBe("mine");
  });

  it("warns in one line when the token cannot read sensitive values", async () => {
    vi.spyOn(api, "importTest").mockResolvedValue({ ok: true, team: "Acme", apps: 1, databases: 0, services: 0, sensitive: false });
    wrap(<ImportWizard />);
    await fillCoolify();
    const line = await screen.findByTestId("connection-test");
    expect(line.textContent).toContain("✓ Acme, 1 app, 0 databases · no read:sensitive");
    expect(line.textContent).toContain("Create a token with read:sensitive");
  });

  it("does not test until a URL and a token are filled, and sends the token to the test endpoint only", async () => {
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
    await new Promise((r) => setTimeout(r, 900));
    expect(api.importTest).not.toHaveBeenCalled();
    // a token pasted before the address field was left is not sent to a half-typed address
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok-12345678" } });
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.exampl" } });
    await new Promise((r) => setTimeout(r, 900));
    expect(api.importTest).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
    fireEvent.blur(screen.getByLabelText("Coolify URL"));
    await waitFor(() => expect(api.importTest).toHaveBeenCalledWith({ sourceKind: "coolify", teamId: "t1", baseUrl: "https://coolify.example.com", token: "tok-12345678" }));
  });

  it("says up front what is needed, links the token page of the typed address, and links the servers page", async () => {
    wrap(<ImportWizard />);
    await openToken();
    expect(screen.getByTestId("import-needs").textContent).toBe("You need your Coolify address and an API token with read and read:sensitive.");
    expect(screen.queryByRole("link", { name: "Open the token page in Coolify" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com/some/path" } });
    expect(screen.getByRole("link", { name: "Open the token page in Coolify" }).getAttribute("href")).toBe("https://coolify.example.com/security/api-tokens");
    expect(screen.getByRole("link", { name: "Read this Coolify" }).getAttribute("href")).toBe("/import/coolify-host");
    expect(screen.getByRole("link", { name: "Open your servers" }).getAttribute("href")).toBe("/servers");
  });

  it("remembers the address of the last connection (never the token) and prefills it next time", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(plan);
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByText("Import preview");
    expect(window.localStorage.getItem("tugra.import.lastUrl.coolify")).toBe("https://coolify.example.com");
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain("tok-secret");
    cleanup();
    wrap(<ImportWizard />);
    expect(((await screen.findByLabelText("Coolify URL")) as HTMLInputElement).value).toBe("https://coolify.example.com");
  });

  it("opens on the source, address and server it was sent from, with a note about where the user came from", async () => {
    window.sessionStorage.setItem("tugra.import.focus", JSON.stringify({ kind: "dokploy", address: "https://dok.example.com", fromServerName: "Box 1" }));
    wrap(<ImportWizard />);
    expect(((await screen.findByLabelText("Dokploy URL")) as HTMLInputElement).value).toBe("https://dok.example.com");
    expect(screen.getByText("Moving what runs on Box 1. Pick it on the next step.")).toBeTruthy();
    expect(screen.getByTestId("import-needs").textContent).toMatch(/Dokploy address/);
    expect(window.sessionStorage.getItem("tugra.import.focus")).toBeNull(); // read once
  });

  it("starts the first step on the one source server it was sent to, already placed on the Tugra server it is connected as", async () => {
    const scoped: ImportPlan = {
      ...plan,
      items: [
        { itemRef: "app:srvA:web", kind: "app", name: "web-app", proposed: {}, risks: [], dependsOn: [] },
        { itemRef: "app:srvB:api", kind: "app", name: "api-app", proposed: {}, risks: [], dependsOn: [] },
      ],
      mapping: { features: ["mapping-v1"] },
      preflight: { hosts: [{ ref: "srvA", name: "Box A" }, { ref: "srvB", name: "Box B" }] },
    } as unknown as ImportPlan;
    window.sessionStorage.setItem("tugra.import.focus", JSON.stringify({ kind: "coolify", sourceServerUuid: "srvB", targetServerId: "srv1", targetTeamId: "t1" }));
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(scoped);
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    const boxB = (await screen.findByRole("checkbox", { name: /Box B/ })) as HTMLInputElement;
    expect(boxB.checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: /Box A/ }) as HTMLInputElement).checked).toBe(false);
  });

  describe("a focus that names a Tugra server", () => {
    const scoped = {
      ...plan,
      items: [
        { itemRef: "app:srvA:web", kind: "app", name: "web-app", proposed: {}, risks: [], dependsOn: [] },
        { itemRef: "app:srvB:api", kind: "app", name: "api-app", proposed: {}, risks: [], dependsOn: [] },
      ],
      mapping: { features: ["mapping-v1"] },
      preflight: { hosts: [{ ref: "srvA", name: "Box A" }, { ref: "srvB", name: "Box B" }], projects: [{ ref: "p1", name: "Shop", itemRefs: ["app:srvA:web"] }] },
    } as unknown as ImportPlan;
    const run = async (focus: Record<string, unknown>) => {
      window.sessionStorage.setItem("tugra.import.focus", JSON.stringify({ kind: "coolify", ...focus }));
      vi.spyOn(api, "listServers").mockResolvedValue([
        { id: "srv1", name: "Server A", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["database", "deploy"] },
        { id: "srv2", name: "Server B", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["database", "deploy"] },
        { id: "ro", name: "Read-only", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: false },
      ] as never);
      vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
      vi.spyOn(api, "importPlan").mockResolvedValue(scoped);
      wrap(<ImportWizard />);
      await openToken();
      await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
      await waitFor(() => expect(qc.getQueryData(["servers"])).toBeTruthy());
      fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
      fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
      fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
      await screen.findByText("What are you moving?");
    };

    it("opens placed on that server when the user can write to it", async () => {
      await run({ sourceServerUuid: "srvB", targetServerId: "srv2", targetTeamId: "t1" });
      expect((screen.getByLabelText(/Box B moves to/) as HTMLSelectElement).value).toBe("srv2");
      expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(false);
      expect(screen.getByTestId("scope-note").textContent).toBe("Started with Box B ticked. Untick what you do not want to move.");
    });

    it("opens unplaced, asking, when that server is read-only for the user", async () => {
      await run({ sourceServerUuid: "srvB", targetServerId: "ro", targetTeamId: "t1" });
      expect((screen.getByLabelText(/Box B moves to/) as HTMLSelectElement).value).toBe("");
      expect(screen.getByText("Choose a server for: Box B.")).toBeTruthy();
      expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("never defaults to the first server when a server is ticked but not connected", async () => {
      await run({ sourceServerUuid: "srvB" });
      expect((screen.getByLabelText(/Box B moves to/) as HTMLSelectElement).value).toBe("");
      expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("says what an item's Move ticked: its project, not its server", async () => {
      await run({ sourceProjectUuid: "p1", fromItemName: "web" });
      expect((screen.getByRole("checkbox", { name: /Shop/ }) as HTMLInputElement).checked).toBe(true);
      expect(screen.getByTestId("scope-note").textContent).toBe("You opened web. Its whole project, Shop, is ticked. Untick what you do not want to move.");
    });
  });

  it("keeps the token hint to one line and the rules behind More", async () => {
    wrap(<ImportWizard />);
    await openToken();
    expect(screen.getByText("Coolify, Keys & Tokens, API token with read and read:sensitive.")).toBeTruthy();
    const more = screen.getAllByText("More").map((m) => m.closest("details") as HTMLDetailsElement).find((d) => /team admin or owner/.test(d.textContent ?? "")) as HTMLDetailsElement;
    expect(more.open).toBe(false);
    expect(more.textContent).toMatch(/team admin or owner/);
    expect(more.textContent).toMatch(/200 requests a minute/);
  });

  it("shows the hub's refusal as one line with the single cause and keeps the raw message under Details", async () => {
    vi.spyOn(api, "importEgressIp").mockResolvedValue({ ip: "203.0.113.7", source: "server" });
    const msg = 'could not reach Coolify: Coolify API error 403: "You are not allowed to access the API."';
    vi.spyOn(api, "importConnect").mockRejectedValue(new ApiError(400, msg, "allowed-ips"));
    wrap(<ImportWizard />);
    await fillCoolify();
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Coolify does not allow this hub's address.");
    expect((await screen.findByTestId("egress-ip")).textContent).toContain("203.0.113.7");
    expect(screen.getByTestId("connection-failure").textContent).toContain("You are not allowed to access the API.");
  });

  it("the Allowed IPs help is Coolify only: switching to Dokploy drops it", async () => {
    refusedByIpList();
    wrap(<ImportWizard />);
    await fillCoolify();
    await screen.findByTestId("egress-ip");
    fireEvent.click(screen.getByRole("radio", { name: "Dokploy" }));
    await waitFor(() => expect(screen.queryByTestId("egress-ip")).toBeNull());
  });

  it("offers the guided run next to the manual apply, which stays", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(plan);
    wrap(<ImportWizard />);

    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByText("Import preview");

    // one start action at the top of the review and the same one pinned at its end (no dialog opens)
    expect(screen.getAllByRole("button", { name: /^(Start the guided move|Start moving|Move )/ })).toHaveLength(2);
    expect(screen.getByTestId("guided-start-end")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Import to Tugra" })).toBeTruthy(); // the manual flow is untouched
  });

  it("offers rollback on a settled op with a created app, and runs it after confirm", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(plan);
    vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
    vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
    const rb = vi.spyOn(api, "rollbackImport").mockResolvedValue({
      ...settledOp,
      tasks: [{ ...settledOp.tasks[0], status: "ROLLED_BACK" }],
    });
    wrap(<ImportWizard />);

    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByRole("option", { name: "Server A" });
    fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
    await screen.findByText("Imported");

    fireEvent.click(screen.getByRole("button", { name: "Roll back" })); // Timeline button
    await screen.findByText("Roll back this import?"); // confirm dialog
    fireEvent.click(screen.getByRole("button", { name: "Confirm" })); // dialog confirm
    await screen.findByText("Rolled back");
    expect(rb).toHaveBeenCalledWith("op1");
  });

  it("offers rollback when only databases were created (a databases-only import), and the confirm says what is and is not removed", async () => {
    const dbOnly: ImportOperation = { ...settledOp, tasks: [{ itemRef: "database:srv:pg", kind: "database", name: "pg", status: "DONE", resourceType: "database", resourceId: "d1", message: null, startedAt: null, finishedAt: null }] };
    window.history.replaceState(null, "", "/import?op=op1");
    vi.spyOn(api, "getImportOperation").mockResolvedValue(dbOnly);
    const rb = vi.spyOn(api, "rollbackImport").mockResolvedValue({ ...dbOnly, tasks: [{ ...dbOnly.tasks[0], status: "ROLLED_BACK" }] });
    const toasts: string[] = [];
    const off = subscribeToast((m) => toasts.push(m.message));
    wrap(<ImportWizard />);
    fireEvent.click(await screen.findByRole("button", { name: "Roll back" }));
    const body = await screen.findByText(/and the databases it created that are still empty/);
    expect(body.textContent).toContain("projects, git sources and settings the import made");
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText("Rolled back");
    expect(rb).toHaveBeenCalledWith("op1");
    await waitFor(() => expect(toasts).toContain("Rolled back."));
    off();
  });

  it("post-import: mints the data-migration command, and previews + applies the env remap", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(plan);
    vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
    vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
    const mintSpy = vi.spyOn(api, "mintMigrationToken").mockResolvedValue({ opId: "op1", token: "T", command: "tugra-migrate --token T --hub https://hub", expiresAt: "2026-02-01T00:00:00.000Z" });
    vi.spyOn(api, "remapEnvPlan").mockResolvedValue({
      opId: "op1", planHash: "p".repeat(32), databases: [], skipped: [],
      apps: [{ itemRef: "app:srv:web", appId: "a1", name: "web-app", unchangedCount: 0,
        changes: [{ key: "DATABASE_URL", rule: "url", targetItemRef: "db:1", targetName: "pg", targetKind: "database", oldMasked: "postgres://old", newMasked: "postgres://new", confidence: "high" }],
        needsManual: [], dbNetwork: { willLink: true, databases: ["db:1"], serverDbCount: 1, hasUnauthEngine: false } }],
      note: "preview",
    });
    const applySpy = vi.spyOn(api, "remapEnvApply").mockResolvedValue({ opId: "op1", applied: true, planHash: "p".repeat(32), apps: [{ appId: "a1", name: "web-app", written: 1, keys: ["DATABASE_URL"], needsRedeploy: true, linked: true }], failed: [], linkFailed: [], note: "done" });
    wrap(<ImportWizard />);

    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByText("Import preview");
    fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
    await screen.findByText("Imported");

    // Data migration: mint the one-liner (shown once).
    fireEvent.click(screen.getByRole("button", { name: "Generate migration command" }));
    await waitFor(() => expect(mintSpy).toHaveBeenCalledWith("op1"));
    await screen.findByText(/tugra-migrate --token T/);

    // Env remap: preview → apply with the planHash as the confirm token.
    fireEvent.click(screen.getByRole("button", { name: "Preview env changes" }));
    await screen.findByText("DATABASE_URL");
    fireEvent.click(screen.getByRole("button", { name: "Apply changes" }));
    await screen.findByText("Apply these env changes?"); // confirm dialog
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(applySpy).toHaveBeenCalledWith("op1", "p".repeat(32)));
  });

  // ── streamed volume copy: commands, toggles, PostgreSQL data mode ─────────────────────────────────────────
  const goToTimeline = async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(plan);
    vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
    vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByRole("option", { name: "Server A" });
    fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
    await screen.findByText("Imported");
  };
  const TOKEN = "tugra_mig_" + "x".repeat(43);
  const base = `curl -fsSL https://hub.example.com/install/migrator.sh | TUGRA_MIGRATION_TOKEN=${TOKEN} sh -s -- --hub https://hub.example.com`;

  it("move data: shows the dry-run, copy and resume commands; the toggles append their flags and warn plainly", async () => {
    vi.spyOn(api, "mintMigrationToken").mockResolvedValue({
      opId: "op1", token: TOKEN, command: base, expiresAt: "2026-02-01T00:00:00.000Z",
      commands: { dryRun: `${base} --arms all --dry-run`, run: `${base} --arms all`, resume: `${base} --arms all --hub-outage-wait 30m` },
    });
    await goToTimeline();
    fireEvent.click(screen.getByRole("button", { name: "Generate migration command" }));
    await screen.findByText("1. Dry run (changes nothing)");
    expect(screen.getByText("2. Copy")).toBeTruthy();
    expect(screen.getByText("3. Resume after an interruption")).toBeTruthy();
    expect(screen.getByText(`${base} --arms all --dry-run`)).toBeTruthy();
    // toggles: off by default, flags appear on ALL three commands when on
    expect(screen.queryByText(/--stop-source$/)).toBeNull();
    fireEvent.click(screen.getByLabelText(/Stop each source container for me/));
    expect(screen.getByText(`${base} --arms all --stop-source`)).toBeTruthy();
    expect(screen.getByText(`${base} --arms all --hub-outage-wait 30m --stop-source`)).toBeTruthy();
    expect(screen.getByText(/Stops ONLY the source container of each volume/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/Include host bind mounts/));
    expect(screen.getByText(`${base} --arms all --stop-source --allow-bind`)).toBeTruthy();
    expect(screen.getByText(/System, Docker and Coolify secret paths stay refused/)).toBeTruthy();
    // the token never rides an argv flag
    expect(document.body.textContent).not.toContain("--token");
  });

  it("move data: an already-minted token shows the placeholder commands, never a credential", async () => {
    vi.spyOn(api, "getMigrateCommand").mockResolvedValue({
      opId: "op1", active: true, expiresAt: "2026-02-01T00:00:00.000Z", commandTemplate: "legacy template <TOKEN>",
      commandsTemplate: { dryRun: "tpl <TOKEN> --arms all --dry-run", run: "tpl <TOKEN> --arms all", resume: "tpl <TOKEN> --arms all --hub-outage-wait 30m" },
    });
    await goToTimeline();
    await screen.findByText("tpl <TOKEN> --arms all --dry-run");
    expect(document.body.textContent).not.toContain("tugra_mig_");
  });

  describe("PostgreSQL data mode (Logical dump | Volume copy)", () => {
    const pgPlan: ImportPlan = {
      ...plan,
      totals: { apps: 1, databases: 1, volumes: 0, blockers: 0 },
      items: [
        plan.items[0],
        { itemRef: "database:srv:pg", kind: "database", name: "orders-db", proposed: { engine: "POSTGRES", version: "16", image: "postgres:16-alpine" }, risks: [], dependsOn: [] },
        { itemRef: "database:srv:my", kind: "database", name: "shop-db", proposed: { engine: "MYSQL" }, risks: [], dependsOn: [] },
      ],
    };
    const volPlan: ImportPlan = {
      ...pgPlan,
      planHash: "b".repeat(32),
      items: pgPlan.items.map((it) => (it.itemRef === "database:srv:pg" ? { ...it, proposed: { ...it.proposed, dataMode: "volume" } } : it)),
    };

    it("offers it for PostgreSQL only; choosing Volume copy re-plans with the choice, explains the locked values, and apply carries it", async () => {
      vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
      const planSpy = vi.spyOn(api, "importPlan").mockResolvedValueOnce(pgPlan).mockResolvedValue(volPlan);
      const applySpy = vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
      vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
      wrap(<ImportWizard />);
      await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
      fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
      fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
      fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
      const group = await screen.findByRole("radiogroup", { name: "Data mode: orders-db" });
      expect(screen.queryByRole("radiogroup", { name: "Data mode: shop-db" })).toBeNull(); // MySQL stays logical
      expect(within(group).getByRole("radio", { name: "Logical dump" }).getAttribute("aria-checked")).toBe("true");

      fireEvent.click(within(group).getByRole("radio", { name: "Volume copy" }));
      await waitFor(() => expect(planSpy).toHaveBeenLastCalledWith({ sourceKind: "coolify", sessionId: "s1", dbDataModes: { "database:srv:pg": "volume" } }));
      await screen.findByText(/Volume copy keeps the source image, its PostgreSQL major and the carried database and user names/);
      expect(screen.getByRole("radio", { name: "Volume copy" }).getAttribute("aria-checked")).toBe("true");

      fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
      await waitFor(() => expect(applySpy).toHaveBeenCalledWith({ sourceKind: "coolify", sessionId: "s1", targetServerId: "srv1", planHash: "b".repeat(32), dbDataModes: { "database:srv:pg": "volume" } }));
    });

    it("switching back to the logical dump drops the choice from the next plan request", async () => {
      vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
      const planSpy = vi.spyOn(api, "importPlan").mockResolvedValueOnce(pgPlan).mockResolvedValueOnce(volPlan).mockResolvedValue(pgPlan);
      wrap(<ImportWizard />);
      await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
      fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
      fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
      fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
      const group = await screen.findByRole("radiogroup", { name: "Data mode: orders-db" });
      fireEvent.click(within(group).getByRole("radio", { name: "Volume copy" }));
      await screen.findByText(/Volume copy keeps the source image/);
      fireEvent.click(screen.getByRole("radio", { name: "Logical dump" }));
      await waitFor(() => expect(planSpy).toHaveBeenLastCalledWith({ sourceKind: "coolify", sessionId: "s1" }));
    });
  });

  it("keeps the connect button disabled until url + token are filled", async () => {
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    const btn = screen.getByRole("button", { name: "Connect & preview" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  // ── G3-C: Dokploy source, coverage card, timeline "Not carried" ──────────────────────────────────────────
  const connectDokploy = async () => {
    await screen.findByRole("radio", { name: "Dokploy" }); // Dokploy has no agent path: picking it opens its own key form
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "Dokploy" }));
    fireEvent.change(screen.getByLabelText("Dokploy URL"), { target: { value: "https://dokploy.example.com" } });
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "dk" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
  };

  it("Dokploy: the same kind goes through connect, plan and apply; copy follows the source", async () => {
    const connectSpy = vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s2", expiresAt: "2026-01-01T00:00:00.000Z" });
    const planSpy = vi.spyOn(api, "importPlan").mockResolvedValue({ ...plan, sourceKind: "dokploy" });
    const applySpy = vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
    vi.spyOn(api, "getImportOperation").mockResolvedValue({ ...settledOp, sourceKind: "dokploy" });
    wrap(<ImportWizard />);
    await connectDokploy();
    await screen.findByText("Import preview");
    expect(connectSpy).toHaveBeenCalledWith({ sourceKind: "dokploy", teamId: "t1", baseUrl: "https://dokploy.example.com", token: "dk" });
    expect(planSpy).toHaveBeenCalledWith({ sourceKind: "dokploy", sessionId: "s2" });
    await screen.findByRole("option", { name: "Server A" });
    fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
    await screen.findByText("Imported");
    expect(applySpy).toHaveBeenCalledWith({ sourceKind: "dokploy", sessionId: "s2", targetServerId: "srv1", planHash: "a".repeat(32) });
    // post-import cards name the source
    expect(screen.getByText(/run it on your source \(Dokploy\) host/)).toBeTruthy();
    expect(screen.getByText(/instead of the old Dokploy one/)).toBeTruthy();
  });

  // ── CapRover source: dashboard password, no token page, no guided run, manual data note ─────────────────
  const connectCaprover = async () => {
    await screen.findByRole("radio", { name: "CapRover" });
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "CapRover" }));
    fireEvent.change(screen.getByLabelText("CapRover URL"), { target: { value: "https://captain.example.com" } });
    fireEvent.change(screen.getByLabelText("Dashboard password"), { target: { value: "dash-pw" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
  };

  it("CapRover: URL + password in a password field, no token page link, no agent path", async () => {
    wrap(<ImportWizard />);
    await screen.findByRole("radio", { name: "CapRover" });
    fireEvent.click(screen.getByRole("radio", { name: "CapRover" }));
    expect(screen.getByRole("radio", { name: "CapRover" }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByLabelText("Dashboard password") as HTMLInputElement).type).toBe("password");
    expect(screen.getByTestId("import-needs").textContent).toMatch(/CapRover dashboard address and its password/);
    expect(screen.getByText("Enter the dashboard password to see what will move.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect through the agent (recommended)" })).toBeNull();
    expect(screen.queryByText(/Open the key page/)).toBeNull();
  });

  it("CapRover: connect, plan and apply carry the kind; the password is cleared once the session exists; data copy is a note, not the migrator", async () => {
    const connectSpy = vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s3", expiresAt: "2026-01-01T00:00:00.000Z" });
    const planSpy = vi.spyOn(api, "importPlan").mockResolvedValue({ ...plan, sourceKind: "caprover" });
    const applySpy = vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
    vi.spyOn(api, "getImportOperation").mockResolvedValue({ ...settledOp, sourceKind: "caprover" });
    wrap(<ImportWizard />);
    await connectCaprover();
    await screen.findByText("Import preview");
    expect(connectSpy).toHaveBeenCalledWith({ sourceKind: "caprover", teamId: "t1", baseUrl: "https://captain.example.com", token: "dash-pw" });
    expect(planSpy).toHaveBeenCalledWith({ sourceKind: "caprover", sessionId: "s3" });
    await screen.findByRole("option", { name: "Server A" });
    expect(screen.queryByRole("button", { name: /guided/i })).toBeNull(); // guided runs are Coolify and Dokploy only
    fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
    await screen.findByText("Imported");
    expect(applySpy).toHaveBeenCalledWith({ sourceKind: "caprover", sessionId: "s3", targetServerId: "srv1", planHash: "a".repeat(32) });
    expect(screen.getByText("Copy database and volume data")).toBeTruthy();
    expect(screen.queryByText(/run it on your source/)).toBeNull();
    expect(screen.getByText(/instead of the old CapRover one/)).toBeTruthy();
  });

  it("CapRover: the password is never tried while it is typed, only on Connect", async () => {
    wrap(<ImportWizard />);
    await screen.findByRole("radio", { name: "CapRover" });
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "CapRover" }));
    fireEvent.change(screen.getByLabelText("CapRover URL"), { target: { value: "https://captain.example.com" } });
    fireEvent.blur(screen.getByLabelText("CapRover URL"));
    fireEvent.change(screen.getByLabelText("Dashboard password"), { target: { value: "dash-password-1" } });
    await new Promise((r) => setTimeout(r, 900));
    expect(api.importTest).not.toHaveBeenCalled();
  });

  it("CapRover: a refused password reads as a password problem, not a token to create", async () => {
    vi.spyOn(api, "importConnect").mockRejectedValue(new ApiError(400, "could not reach CapRover: CapRover API error 401", "unauthorized"));
    wrap(<ImportWizard />);
    await connectCaprover();
    await screen.findByText(/did not accept this password/);
    expect(screen.queryByText(/Create a new one/)).toBeNull();
  });

  it("CapRover: a wrong password shows the hub's refusal and leaves the form to retry", async () => {
    vi.spyOn(api, "importConnect").mockRejectedValue(new Error("could not reach CapRover: CapRover API error 401 (check the dashboard password)"));
    wrap(<ImportWizard />);
    await connectCaprover();
    await waitFor(() => expect(screen.getAllByText(/CapRover API error 401/).length).toBeGreaterThan(0));
    expect((screen.getByLabelText("Dashboard password") as HTMLInputElement).value).toBe("dash-pw");
  });

  // ── Portainer source: its own steps (choose, preview, blockers, start) and a report that repeats the reviewed list ──
  const SHOP = "service:env-1:stack-2";
  const BLOG = "service:env-1:stack-1";
  const stackPlan = {
    ...plan,
    sourceKind: "portainer",
    warnings: [],
    totals: { apps: 0, databases: 0, volumes: 0, blockers: 0 },
    items: [
      { itemRef: BLOG, kind: "service", name: "blog", proposed: {}, risks: [], dependsOn: [] },
      { itemRef: SHOP, kind: "service", name: "shop", proposed: {}, risks: [], dependsOn: [] },
    ],
    preflight: {
      databases: [],
      appsWithVolumeData: 0,
      hosts: [{ ref: "env-1", name: "main" }],
      services: [
        { name: "blog", itemRef: BLOG, members: 2, note: "", volumes: [{ key: "pgdata", dataPlane: "stream", bytes: 2048 }] },
        { name: "shop", itemRef: SHOP, members: 1, note: "", volumes: [] },
      ],
    },
    notMoved: [{ kind: "environment", name: "kube", reason: "a cluster is not read" }],
  } as unknown as ImportPlan;
  const stackCard = (itemRef: string, name: string, over: Record<string, unknown> = {}) => ({ itemRef, name, verdict: "ready", compat: "passthrough", members: [{ name: "web", status: "kept" }], env: { resolved: ["DB_PASSWORD"], missing: [], secretsAvailable: true }, domains: [], domainHints: [], volumes: [], ports: [{ service: "web", hostPort: 8080, protocol: "tcp" }], files: { needed: [], available: [] }, notCarried: [], blockers: [], floating: [], pinned: [], hold: false, ...over });
  const writable = (over: Record<string, unknown> = {}) => vi.spyOn(api, "listServers").mockResolvedValue([{ id: "srv1", name: "Server A", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, ...over }] as never);
  const openStacks = async () => {
    wrap(<ImportWizard />);
    await screen.findByRole("radio", { name: "Portainer" });
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "Portainer" }));
    fireEvent.change(screen.getByLabelText("Portainer URL"), { target: { value: "https://portainer.example.com:9443" } });
    fireEvent.change(screen.getByLabelText("Access token"), { target: { value: "ptr_abcdefgh" } });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    fireEvent.click(await screen.findByRole("button", { name: "Read stacks" }));
    await screen.findByText("Choose the stacks");
  };

  it("Portainer: choose, preview, blockers and start send exactly what was picked; the report repeats what is not moved", async () => {
    writable();
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s4", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(stackPlan);
    const previewSpy = vi.spyOn(api, "previewImportServices").mockResolvedValue({ services: [stackCard(BLOG, "blog"), stackCard(SHOP, "shop", { verdict: "skipped" })] } as never);
    const applySpy = vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
    vi.spyOn(api, "getImportOperation").mockResolvedValue({ ...settledOp, sourceKind: "portainer", plan: stackPlan, tasks: [{ ...settledOp.tasks[0], itemRef: BLOG, kind: "service", name: "blog" }, { ...settledOp.tasks[0], itemRef: SHOP, kind: "service", name: "shop", status: "SKIPPED", resourceId: null, resourceType: null }] } as never);
    await openStacks();
    fireEvent.click(screen.getByRole("checkbox", { name: /shop/ })); // leave it out
    await screen.findByRole("option", { name: "Server A" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const card = await screen.findByRole("article", { name: "blog" });
    expect(card.textContent).toContain("DB_PASSWORD");
    expect(card.textContent).toContain("8080");
    expect(screen.queryByRole("article", { name: "shop" })).toBeNull();
    const reviewed = screen.getByTestId("not-moved").textContent;
    expect(reviewed).toContain("kube");
    const choices = { [BLOG]: { targetServerId: "srv1" }, [SHOP]: { skip: true } };
    expect(previewSpy).toHaveBeenCalledWith({ sessionId: "s4", sourceKind: "portainer", choices, itemRefs: [BLOG, SHOP] });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("Nothing blocks the import.");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByText("The source is not deleted.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start import" }));
    await screen.findByText("Import report");
    expect(applySpy).toHaveBeenCalledWith({ sourceKind: "portainer", sessionId: "s4", targetServerId: "srv1", planHash: "a".repeat(32), serviceChoices: choices, ignoreStoredMapping: true });
    expect(screen.getByText("1 of 2 stacks created.")).toBeTruthy();
    expect(screen.getByTestId("report-not-created").textContent).toContain("shop");
    expect(screen.getByTestId("not-moved").textContent).toBe(reviewed);
    expect(await screen.findByText("Copy the volumes")).toBeTruthy(); // its data is in volumes: no word of databases made empty
    expect(screen.queryByText("Migrate database data")).toBeNull();
  });

  it("Portainer: a used port and an offline server are named and stop the start until they are gone", async () => {
    writable({ name: "fra-2", status: "OFFLINE" });
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s4", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(stackPlan);
    vi.spyOn(api, "previewImportServices").mockResolvedValue({ services: [stackCard(BLOG, "blog", { ports: [{ service: "web", hostPort: 443, protocol: "tcp", inUse: true, usedBy: "proxy" }] }), stackCard(SHOP, "shop")] } as never);
    await openStacks();
    await screen.findByRole("option", { name: "fra-2 (offline)" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByRole("article", { name: "blog" });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const list = await screen.findByTestId("stack-blockers");
    expect(list.textContent).toContain("The target server fra-2 is offline.");
    expect(list.textContent).toContain("Port 443 of blog is already used on fra-2 by proxy.");
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("Portainer: a refused token says so and offers no way on", async () => {
    vi.spyOn(api, "importTest").mockResolvedValue({ ok: false, code: "unauthorized", message: "could not reach Portainer: Portainer API error 401" });
    wrap(<ImportWizard />);
    await screen.findByRole("radio", { name: "Portainer" });
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "Portainer" }));
    fireEvent.change(screen.getByLabelText("Portainer URL"), { target: { value: "https://portainer.example.com:9443" } });
    fireEvent.change(screen.getByLabelText("Access token"), { target: { value: "ptr_abcdefgh" } });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(api.importTest).toHaveBeenCalled());
    expect((await screen.findByTestId("connection-failure")).textContent).toContain("Portainer did not accept this token.");
    expect(screen.getByRole("button", { name: "Test connection" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Read stacks" })).toBeNull();
  });

  it("Portainer: nothing to import is said plainly, with what stays behind", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s4", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue({ ...stackPlan, items: [] });
    wrap(<ImportWizard />);
    await screen.findByRole("radio", { name: "Portainer" });
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "Portainer" }));
    fireEvent.change(screen.getByLabelText("Portainer URL"), { target: { value: "https://portainer.example.com:9443" } });
    fireEvent.change(screen.getByLabelText("Access token"), { target: { value: "ptr_abcdefgh" } });
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    fireEvent.click(await screen.findByRole("button", { name: "Read stacks" }));
    await screen.findByText("Nothing to import");
    expect(screen.getByTestId("not-moved").textContent).toContain("kube");
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("Coolify post-import copy is unchanged", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(plan);
    vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
    vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByRole("option", { name: "Server A" });
    fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
    await screen.findByText("Imported");
    expect(screen.getByText("Your databases were recreated empty. Generate a one-time command and run it on your source (Coolify) host to copy their data. It works once and expires.")).toBeTruthy();
    expect(screen.getByText(/instead of the old Coolify one/)).toBeTruthy();
  });

  it("switching source clears the URL and token; the source picker is a radiogroup", async () => {
    vi.spyOn(api, "listServers").mockResolvedValue([{ id: "srv1", name: "Server A", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["database", "deploy"] }] as never);
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    expect(screen.getByRole("radiogroup")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Coolify" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "coolify-token" } });
    fireEvent.click(screen.getByRole("radio", { name: "Dokploy" }));
    expect(screen.getByRole("radio", { name: "Dokploy" }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByLabelText("Dokploy URL") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("Paste an API key to see what will move.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect through the agent (recommended)" })).toBeNull(); // Dokploy has no agent path
    // coming back to Coolify opens on the agent again, not on the token form
    fireEvent.click(screen.getByRole("radio", { name: "Coolify" }));
    await screen.findByLabelText("Tugra server where Coolify runs");
    expect(screen.queryByLabelText("Coolify URL")).toBeNull();
    expect(screen.getByRole("button", { name: "Connect through the agent (recommended)" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("Coolify with no handed-over or remembered address opens on the agent, with the agent hint and no token form", async () => {
    vi.spyOn(api, "listServers").mockResolvedValue([{ id: "srv1", name: "Server A", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["database", "deploy"] }] as never);
    wrap(<ImportWizard />);
    await screen.findByLabelText("Tugra server where Coolify runs");
    expect(screen.getByRole("button", { name: "Connect through the agent (recommended)" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Connect with an API token" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("See what will move before anything changes.")).toBeTruthy();
    expect(screen.queryByLabelText("Coolify URL")).toBeNull();
    expect(screen.queryByLabelText("API token")).toBeNull();
    // the agent option is listed before the token option
    const names = screen.getAllByRole("button").map((b) => b.textContent);
    expect(names.indexOf("Connect through the agent (recommended)")).toBeGreaterThanOrEqual(0);
    expect(names.indexOf("Connect through the agent (recommended)")).toBeLessThan(names.indexOf("Connect with an API token"));
  });

  it("a remembered address opens Coolify on the token form with the address filled, not the agent", async () => {
    window.localStorage.setItem("tugra.import.lastUrl.coolify", "https://coolify.example.com");
    wrap(<ImportWizard />);
    expect(((await screen.findByLabelText("Coolify URL")) as HTMLInputElement).value).toBe("https://coolify.example.com");
    expect(screen.getByRole("button", { name: "Connect with an API token" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByLabelText("Tugra server where Coolify runs")).toBeNull();
    expect(screen.queryByText("See what will move before anything changes.")).toBeNull();
  });

  it("an address handed over from another page opens Coolify on the token form, not the agent", async () => {
    window.sessionStorage.setItem("tugra.import.focus", JSON.stringify({ kind: "coolify", address: "https://handed.example.com" }));
    wrap(<ImportWizard />);
    expect(((await screen.findByLabelText("Coolify URL")) as HTMLInputElement).value).toBe("https://handed.example.com");
    expect(screen.getByRole("button", { name: "Connect with an API token" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByLabelText("Tugra server where Coolify runs")).toBeNull();
  });

  describe("the agent path (Through the Coolify server agent)", () => {
    const READ = { transport: "agent", agentServerId: "srv1", schemaVersion: null, coolifyImage: null, readAt: "2026-11-26T00:00:00Z", counts: { teams: 1, projects: 1, servers: 2, applications: 1, databases: 0, services: 0 } };
    const agentPlan = (): ImportPlan => ({
      ...plan,
      preflight: {
        databases: [],
        services: [],
        agentRead: READ,
        hosts: [
          { ref: "local", name: "localhost", controlPlane: true, tugra: { serverId: "srv1", name: "Server A", teamId: "t1", via: "public-ip", confidence: "certain" }, match: { status: "certain", linkedBy: "auto", evidence: [{ kind: "machine_id", equal: true }] }, agentOnline: true },
          { ref: "edge", name: "edge", match: { status: "ambiguous", linkedBy: null, evidence: [{ kind: "hostname", equal: true }] } },
        ],
      },
    }) as unknown as ImportPlan;
    beforeEach(() => {
      vi.spyOn(api, "listServers").mockResolvedValue([{ id: "srv1", name: "Server A", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["database", "deploy"] }] as never);
      vi.spyOn(api, "coolifyDetect").mockResolvedValue({ found: true, image: null });
    });

    it("is a second way next to the token: choosing it swaps the token form for the server picker, and back", async () => {
      wrap(<ImportWizard />);
      await openToken();
      expect(screen.getByRole("button", { name: "Connect with an API token" }).getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "Connect through the agent (recommended)" }));
      await screen.findByLabelText("Tugra server where Coolify runs");
      expect(screen.queryByLabelText("Coolify URL")).toBeNull();
      expect(screen.queryByLabelText("API token")).toBeNull();
      expect(screen.queryByTestId("import-needs")).toBeNull(); // the token instructions are not shown for the agent path
      fireEvent.click(screen.getByRole("button", { name: "Connect with an API token" }));
      await openToken();
    });

    it("read → continue → match the servers (the owner's answer included) → first step", async () => {
      const connect = vi.spyOn(api, "importConnectAgent").mockResolvedValue({ sessionId: "sess-a", expiresAt: "2026-01-01T00:00:00.000Z", read: READ } as never);
      const planSpy = vi.spyOn(api, "importPlan").mockResolvedValue(agentPlan());
      const link = vi.spyOn(api, "importHostLink").mockResolvedValue({ hostLinks: {} });
      wrap(<ImportWizard />);
      await screen.findByLabelText("Tugra server where Coolify runs"); // the agent path is the default
      await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
      fireEvent.change(await screen.findByLabelText("Tugra server where Coolify runs"), { target: { value: "srv1" } });
      await waitFor(() => expect((screen.getByRole("button", { name: "Read Coolify" }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByRole("button", { name: "Read Coolify" }));
      await screen.findByText("Found in Coolify");
      expect(connect).toHaveBeenCalledWith({ teamId: "t1", serverId: "srv1" });
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      // the match step comes before anything is placed
      await screen.findByText("Match servers");
      expect(planSpy).toHaveBeenCalledWith({ sourceKind: "coolify", sessionId: "sess-a" });
      expect(screen.getByText("1 to check")).toBeTruthy();
      expect(screen.getByText("Not sure")).toBeTruthy();
      fireEvent.change(screen.getByLabelText("Which Tugra server is it?"), { target: { value: "srv1" } });
      fireEvent.click(screen.getByRole("button", { name: "This is the same server" }));
      await waitFor(() => expect(link).toHaveBeenCalledWith("sess-a", { coolifyServerUuid: "edge", serverId: "srv1" }));
      await waitFor(() => expect(planSpy).toHaveBeenCalledTimes(2)); // the plan is read again with the answer
      fireEvent.click(screen.getByRole("button", { name: /^Continue/ }));
      await screen.findByText("Import preview");
      expect(screen.queryByText("Match servers")).toBeNull();
    });

    describe("a refresh on the agent path", () => {
      const SID = "sess-0123456789";
      const northwind = { ref: "1", name: "Northwind" };
      const other = { ref: "2", name: "Other" };
      const teamPlan = (teamMap: Record<string, string | null> | null = { "1": "t1", "2": null }): ImportPlan => ({
        ...plan,
        items: [
          { itemRef: "app:edge:web", kind: "app", name: "web-app", proposed: {}, risks: [], dependsOn: [] },
          { itemRef: "app:lab:api", kind: "app", name: "api-app", proposed: {}, risks: [], dependsOn: [] },
        ],
        preflight: {
          databases: [],
          services: [],
          agentRead: READ,
          sourceTeamRef: "1",
          ...(teamMap ? { teamMap } : {}),
          hosts: [
            { ref: "local", name: "localhost", controlPlane: true, team: northwind, tugra: { serverId: "srv1", name: "Server A", teamId: "t1", via: "public-ip", confidence: "certain" }, match: { status: "certain", linkedBy: "auto", evidence: [{ kind: "machine_id", equal: true }] }, agentOnline: true },
            { ref: "edge", name: "edge", team: northwind, match: { status: "ambiguous", linkedBy: null, evidence: [{ kind: "hostname", equal: true }] } },
            { ref: "lab", name: "lab-box", team: other, match: { status: "ambiguous", linkedBy: null, evidence: [{ kind: "hostname", equal: true }] } },
          ],
          projects: [
            { ref: "p1", name: "Web", itemRefs: ["app:edge:web"], team: northwind },
            { ref: "p2", name: "Lab", itemRefs: ["app:lab:api"], team: other },
          ],
        },
        mapping: { features: ["mapping-v1"], stored: null, storedVersion: null, scopeKey: "team-3" },
      }) as unknown as ImportPlan;
      const keep = (extra: Record<string, unknown> = {}) => window.sessionStorage.setItem("tugra.import.resume", JSON.stringify({ v: 1, kind: "coolify", baseUrl: "", sessionId: SID, dbModes: {}, ...extra }));

      it("resumes on the match step with a one-line note that can be dismissed, and the note is gone after Start over", async () => {
        keep();
        vi.spyOn(api, "importPlan").mockResolvedValue(teamPlan());
        vi.spyOn(api, "importRevoke").mockResolvedValue({ ok: true });
        wrap(<ImportWizard />);
        await screen.findByText("Match servers");
        expect(screen.getByTestId("resume-note").textContent).toContain("Picked up where you left off. Start over to begin again.");
        fireEvent.click(screen.getByRole("button", { name: "Dismiss this note" }));
        expect(screen.queryByTestId("resume-note")).toBeNull();
      });

      it("a fresh connect shows no resume note", async () => {
        vi.spyOn(api, "importConnectAgent").mockResolvedValue({ sessionId: SID, expiresAt: "2026-01-01T00:00:00.000Z", read: READ } as never);
        vi.spyOn(api, "importPlan").mockResolvedValue(teamPlan());
        wrap(<ImportWizard />);
        await screen.findByLabelText("Tugra server where Coolify runs"); // the agent path is the default
        await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
        fireEvent.change(await screen.findByLabelText("Tugra server where Coolify runs"), { target: { value: "srv1" } });
        await waitFor(() => expect((screen.getByRole("button", { name: "Read Coolify" }) as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(screen.getByRole("button", { name: "Read Coolify" }));
        await screen.findByText("Found in Coolify");
        fireEvent.click(screen.getByRole("button", { name: "Continue" }));
        await screen.findByText("Match servers");
        expect(screen.queryByTestId("resume-note")).toBeNull();
      });

      it("a finished match step is not asked again: the refresh resumes on the first step, with the note", async () => {
        keep({ matched: true });
        vi.spyOn(api, "importPlan").mockResolvedValue(teamPlan());
        wrap(<ImportWizard />);
        await screen.findByText("What are you moving?");
        expect(screen.queryByText("Match servers")).toBeNull();
        expect(screen.getByTestId("resume-note")).toBeTruthy();
      });

      it("with a team mapping saved, a team left out is never listed: there is no toggle to open it, on the match step or the first step", async () => {
        keep();
        vi.spyOn(api, "importPlan").mockResolvedValue(teamPlan()); // Coolify team 2 is left out
        wrap(<ImportWizard />);
        await screen.findByText("Match servers");
        expect(screen.getByTestId("match-edge")).toBeTruthy();
        expect(screen.queryByTestId("match-lab")).toBeNull();
        expect(screen.queryByRole("button", { name: /Show all teams/ })).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Continue with 1 to check" }));
        await screen.findByText("What are you moving?");
        expect(screen.queryByRole("button", { name: /Show all teams/ })).toBeNull();
        expect(screen.queryByRole("checkbox", { name: /lab-box/ })).toBeNull();
      });

      it("keeps the first step narrowed to the picked team after the match step", async () => {
        keep({ matched: true });
        vi.spyOn(api, "importPlan").mockResolvedValue(teamPlan());
        wrap(<ImportWizard />);
        await screen.findByText("What are you moving?");
        expect(screen.getByText("Northwind team: 1 of 2")).toBeTruthy();
        expect(screen.queryByRole("checkbox", { name: /lab-box/ })).toBeNull();
      });

      describe("the team mapping step", () => {
        beforeEach(() => {
          vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "northwind", role: "OWNER" }, { id: "t9", name: "Elsewhere", role: "OWNER" }] as never);
        });

        it("comes right after the read when the Coolify has several teams, before the servers are matched, and suggests the team of the same name", async () => {
          keep();
          vi.spyOn(api, "importPlan").mockResolvedValue(teamPlan(null));
          wrap(<ImportWizard />);
          await screen.findByText("Which team does each Coolify team go into?");
          expect(screen.queryByText("Match servers")).toBeNull();
          await waitFor(() => expect((within(screen.getByTestId("team-map-1")).getByRole("combobox") as HTMLSelectElement).value).toBe("t1"));
          expect((within(screen.getByTestId("team-map-2")).getByRole("combobox") as HTMLSelectElement).value).toBe(""); // no match: undecided, nothing created for them
        });

        it("suggests the team of the same name even when the team list arrives after the read", async () => {
          keep();
          let release: (v: never) => void = () => {};
          vi.spyOn(api, "listTeams").mockReturnValue(new Promise((r) => { release = r as never; }) as never);
          vi.spyOn(api, "importPlan").mockResolvedValue(teamPlan(null));
          wrap(<ImportWizard />);
          await screen.findByText("Which team does each Coolify team go into?");
          release([{ id: "t1", name: "northwind", role: "OWNER" }] as never);
          await waitFor(() => expect((within(screen.getByTestId("team-map-1")).getByRole("combobox") as HTMLSelectElement).value).toBe("t1"));
        });

        it("saving it goes on to the match step, narrowed to the mapped teams, and the hub keeps the mapping (a refresh does not ask again)", async () => {
          keep();
          vi.spyOn(api, "importPlan").mockResolvedValue(teamPlan(null));
          const save = vi.spyOn(api, "importTeamMap").mockResolvedValue({ teamMap: { "1": "t1", "2": null } });
          wrap(<ImportWizard />);
          await screen.findByText("Which team does each Coolify team go into?");
          await waitFor(() => expect((within(screen.getByTestId("team-map-1")).getByRole("combobox") as HTMLSelectElement).value).toBe("t1"));
          fireEvent.change(within(screen.getByTestId("team-map-2")).getByRole("combobox"), { target: { value: "__skip" } });
          fireEvent.click(screen.getByRole("button", { name: "Continue" }));
          await screen.findByText("Match servers");
          expect(save).toHaveBeenCalledWith(SID, [{ sourceTeamRef: "1", teamId: "t1" }, { sourceTeamRef: "2", teamId: null }]);
          expect(screen.getByTestId("match-edge")).toBeTruthy();
          expect(screen.queryByTestId("match-lab")).toBeNull();
          expect(screen.getByText("Northwind team: 1 of 2")).toBeTruthy();
        });

        it("the first step opens with nothing ticked after the mapping, and changing the mapping keeps the picks instead of ticking everything", async () => {
          keep({ matched: true });
          vi.spyOn(api, "importPlan").mockResolvedValue(teamPlan({ "1": "t1", "2": "t9" }));
          vi.spyOn(api, "importTeamMap").mockResolvedValue({ teamMap: { "1": "t1", "2": "t9" } });
          wrap(<ImportWizard />);
          await screen.findByText("What are you moving?");
          const ticked = () => screen.getAllByRole("checkbox").filter((b) => (b as HTMLInputElement).checked).length;
          expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(1);
          expect(ticked()).toBe(0);
          fireEvent.click(screen.getByRole("checkbox", { name: /edge/ }));
          expect(ticked()).toBe(1);
          fireEvent.click(screen.getByRole("button", { name: "Change team mapping" }));
          await screen.findByText("Which team does each Coolify team go into?");
          fireEvent.click(screen.getByRole("button", { name: "Continue" }));
          await screen.findByText("What are you moving?");
          expect((screen.getByRole("checkbox", { name: /edge/ }) as HTMLInputElement).checked).toBe(true);
          expect(ticked()).toBe(1);
        });

        it("'Change team mapping' can be left with Back: what was saved stays and the step the owner was on comes back", async () => {
          keep();
          vi.spyOn(api, "importPlan").mockResolvedValue(teamPlan({ "1": "t1", "2": "t9" }));
          const save = vi.spyOn(api, "importTeamMap");
          wrap(<ImportWizard />);
          await screen.findByText("Match servers");
          fireEvent.click(screen.getByRole("button", { name: "Change team mapping" }));
          await screen.findByText("Which team does each Coolify team go into?");
          fireEvent.click(screen.getByRole("button", { name: "Back" }));
          await screen.findByText("Match servers");
          expect(save).not.toHaveBeenCalled();
        });

        it("a plan that already carries the mapping skips the step, and 'Change team mapping' reopens it from what was saved", async () => {
          keep();
          vi.spyOn(api, "importPlan").mockResolvedValue(teamPlan({ "1": "t1", "2": "t9" }));
          wrap(<ImportWizard />);
          await screen.findByText("Match servers");
          fireEvent.click(screen.getByRole("button", { name: "Change team mapping" }));
          await screen.findByText("Which team does each Coolify team go into?");
          expect((within(screen.getByTestId("team-map-2")).getByRole("combobox") as HTMLSelectElement).value).toBe("t9");
        });
      });
    });

    describe("Take over in place from the checklist (a session made already)", () => {
      const inPlacePlan = (): ImportPlan => ({
        ...plan,
        items: [
          { itemRef: "app:edge:web", kind: "app", name: "web-app", proposed: {}, risks: [], dependsOn: [] },
          { itemRef: "app:local:hub-app", kind: "app", name: "hub-app", proposed: {}, risks: [], dependsOn: [] },
        ],
        mapping: { features: ["mapping-v1"] },
        preflight: {
          databases: [],
          services: [],
          agentRead: READ,
          hosts: [
            { ref: "local", name: "localhost", controlPlane: true, tugra: { serverId: "srv1", name: "Server A", teamId: "t1", via: "public-ip", confidence: "certain" }, match: { status: "certain", linkedBy: "auto", evidence: [{ kind: "machine_id", equal: true }] }, agentOnline: true },
            { ref: "edge", name: "edge", tugra: { serverId: "srv2", name: "Server B", teamId: "t1", via: "public-ip", confidence: "certain" }, match: { status: "certain", linkedBy: "auto", evidence: [{ kind: "machine_id", equal: true }] }, agentOnline: true },
          ],
        },
      }) as unknown as ImportPlan;
      beforeEach(() => {
        vi.spyOn(api, "listServers").mockResolvedValue([
          { id: "srv1", name: "Server A", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["database", "deploy"] },
          { id: "srv2", name: "Server B", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["database", "deploy"] },
        ] as never);
      });
      const open = async (focus: Record<string, unknown>) => {
        window.sessionStorage.setItem("tugra.import.focus", JSON.stringify({ kind: "coolify", agentSessionId: "sess-inplace1", fromServerName: "Server B", ...focus }));
        wrap(<ImportWizard />);
        await screen.findByText("Match servers");
        fireEvent.click(screen.getByRole("button", { name: /^Continue/ }));
        await screen.findByText("What are you moving?");
      };

      it("reads the plan of that session (no connect, no token form) and opens with the server ticked and placed on itself, to confirm", async () => {
        const planSpy = vi.spyOn(api, "importPlan").mockResolvedValue(inPlacePlan());
        const connect = vi.spyOn(api, "importConnectAgent");
        await open({ inPlaceServerId: "srv2" });
        expect(planSpy).toHaveBeenCalledWith({ sourceKind: "coolify", sessionId: "sess-inplace1" });
        expect(connect).not.toHaveBeenCalled();
        expect(screen.queryByLabelText("Coolify URL")).toBeNull();
        expect((screen.getByRole("checkbox", { name: /edge/ }) as HTMLInputElement).checked).toBe(true);
        expect((screen.getByRole("checkbox", { name: /localhost/ }) as HTMLInputElement).checked).toBe(false);
        expect((screen.getByLabelText(/edge moves to/) as HTMLSelectElement).value).toBe("srv2");
        expect(screen.getByTestId("scope-note").textContent).toBe("Taking edge over in place. Check where it goes below, then continue.");
        expect(window.sessionStorage.getItem("tugra.import.focus")).toBeNull(); // read once
      });

      it("for the Coolify host itself it picks nothing for the owner and says so: no same-machine swap is offered for it", async () => {
        vi.spyOn(api, "importPlan").mockResolvedValue(inPlacePlan());
        await open({ inPlaceServerId: "srv1", fromServerName: "Server A" });
        expect(screen.getByTestId("scope-note").textContent).toBe("Could not tell which of Coolify's servers is Server A. Pick what to move below.");
      });

      it("the owner can go back to the match step from the first step and correct an answer", async () => {
        vi.spyOn(api, "importPlan").mockResolvedValue(inPlacePlan());
        await open({ inPlaceServerId: "srv2" });
        fireEvent.click(screen.getByRole("button", { name: "Back to matching" }));
        await screen.findByText("Match servers");
        expect(screen.queryByText("What are you moving?")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: /^Continue/ }));
        await screen.findByText("What are you moving?");
      });

      it("'Check again' on the first step ticks the server a visit was waiting for once it is matched, instead of only changing the note", async () => {
        const withLab = (edgeMatched: boolean): ImportPlan => {
          const p = inPlacePlan();
          return {
            ...p,
            items: [...p.items, { itemRef: "app:lab:api", kind: "app", name: "api-app", proposed: {}, risks: [], dependsOn: [] }],
            preflight: {
              ...p.preflight!,
              hosts: [
                ...p.preflight!.hosts!.map((h) => (h.ref === "edge" && !edgeMatched ? { ref: "edge", name: "edge", match: { status: "none", linkedBy: null, evidence: [] } } : h)),
                { ref: "lab", name: "lab-box", match: { status: "none", linkedBy: null, evidence: [] } },
              ],
            },
          } as ImportPlan;
        };
        const planSpy = vi.spyOn(api, "importPlan").mockResolvedValue(withLab(false));
        await open({ inPlaceServerId: "srv2" });
        expect(screen.getByTestId("scope-note").textContent).toContain("Could not tell which");
        fireEvent.click(screen.getByRole("checkbox", { name: /lab-box/ })); // the owner looks at another server meanwhile; an unmatched one offers Check again
        planSpy.mockResolvedValue(withLab(true)); // the agent on that machine is now there and proves it is the same machine
        fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
        await waitFor(() => expect((screen.getByRole("checkbox", { name: /edge/ }) as HTMLInputElement).checked).toBe(true));
        expect(screen.getByTestId("scope-note").textContent).toBe("Taking edge over in place. Check where it goes below, then continue.");
        expect((screen.getByRole("checkbox", { name: /lab-box/ }) as HTMLInputElement).checked).toBe(false);
        expect((screen.getByLabelText(/edge moves to/) as HTMLSelectElement).value).toBe("srv2");
      });

      it("a servers list that cannot be read does not hold the plan back: it is read and the step asks", async () => {
        vi.spyOn(api, "listServers").mockRejectedValue(new ApiError(500, "x"));
        const planSpy = vi.spyOn(api, "importPlan").mockResolvedValue(inPlacePlan());
        window.sessionStorage.setItem("tugra.import.focus", JSON.stringify({ kind: "coolify", agentSessionId: "sess-inplace1", inPlaceServerId: "srv2" }));
        wrap(<ImportWizard />);
        await screen.findByText("Match servers");
        expect(planSpy).toHaveBeenCalledTimes(1);
      });

      it("an ended session (it lives an hour) goes back to the connect form with a note, and nothing is guessed", async () => {
        vi.spyOn(api, "importPlan").mockRejectedValue(new ApiError(404, "gone"));
        window.sessionStorage.setItem("tugra.import.focus", JSON.stringify({ kind: "coolify", agentSessionId: "sess-inplace1", inPlaceServerId: "srv2" }));
        wrap(<ImportWizard />);
        await screen.findByText(/session ended|expired/i);
        expect(screen.queryByText("Match servers")).toBeNull();
      });
    });

    describe("the consent for secret values where the apply is", () => {
      const noMatchPlan = (consent: boolean): ImportPlan => {
        const p = agentPlan();
        return { ...p, preflight: { ...p.preflight!, hosts: [], ...(consent ? { secretsConsent: { classes: ["env"] } } : {}) } } as ImportPlan;
      };
      const reachPreview = async () => {
        wrap(<ImportWizard />);
        await screen.findByLabelText("Tugra server where Coolify runs"); // the agent path is the default
        await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
        fireEvent.change(await screen.findByLabelText("Tugra server where Coolify runs"), { target: { value: "srv1" } });
        await waitFor(() => expect((screen.getByRole("button", { name: "Read Coolify" }) as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(screen.getByRole("button", { name: "Read Coolify" }));
        await screen.findByText("Found in Coolify");
        fireEvent.click(screen.getByRole("button", { name: "Continue" }));
        await screen.findByText("Import preview");
      };
      beforeEach(() => {
        vi.spyOn(api, "importConnectAgent").mockResolvedValue({ sessionId: "sess-a", expiresAt: "2026-01-01T00:00:00.000Z", read: READ } as never);
        vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
      });

      it("without a standing consent the preview asks for it and keeps Apply off (nothing is sent)", async () => {
        vi.spyOn(api, "importPlan").mockResolvedValue(noMatchPlan(false));
        const apply = vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
        await reachPreview();
        expect(screen.getByText(/Allow reading secret values below before you apply/)).toBeTruthy();
        expect(screen.getByLabelText("Type the Coolify server name to allow it")).toBeTruthy();
        // the box is not blank: the name to type is its placeholder, with a copy button beside it
        expect((screen.getByLabelText("Type the Coolify server name to allow it") as HTMLInputElement).placeholder).toBe("Server A");
        expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
        expect((screen.getByRole("button", { name: "Import to Tugra" }) as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
        expect(apply).not.toHaveBeenCalled();
      });

      it("allowing it in place reads the plan again, and then Apply works", async () => {
        const planSpy = vi.spyOn(api, "importPlan").mockResolvedValueOnce(noMatchPlan(false));
        vi.spyOn(api, "coolifySecretsGrant").mockResolvedValue({ id: "g1", serverId: "srv1", kind: "secrets", status: "active", classes: ["env"], expiresAt: "2026-12-01T00:00:00.000Z" } as never);
        const apply = vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
        await reachPreview();
        planSpy.mockResolvedValue(noMatchPlan(true));
        fireEvent.change(screen.getByLabelText("Type the Coolify server name to allow it"), { target: { value: "Server A" } });
        fireEvent.click(screen.getByRole("button", { name: "Allow" }));
        await waitFor(() => expect(planSpy).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.queryByText(/Allow reading secret values below before you apply/)).toBeNull());
        await waitFor(() => expect((screen.getByRole("button", { name: "Import to Tugra" }) as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
        await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
      });

      it("the settings card goes to the Tugra team the picked Coolify team was mapped to, and says so; a left-out team has none", async () => {
        const preview = vi.spyOn(api, "importSettingsPreview").mockResolvedValue({ supported: true, sections: [{ section: "tags", available: true, entries: [{ id: "tag:x", section: "tags", name: "x", selectable: true, defaultSelected: true, notes: [], detail: {} }] }] } as never);
        vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Team One" }, { id: "t9", name: "Northwind" }] as never);
        const p = noMatchPlan(true);
        vi.spyOn(api, "importPlan").mockResolvedValue({ ...p, preflight: { ...p.preflight!, sourceTeamRef: "1", teamMap: { "1": "t9" } } } as ImportPlan);
        await reachPreview();
        expect((await screen.findByTestId("settings-team")).textContent).toContain("Northwind");
        expect(preview).toHaveBeenCalledWith(expect.objectContaining({ teamId: "t9" }));
        cleanup();
        preview.mockClear();
        vi.spyOn(api, "importPlan").mockResolvedValue({ ...p, preflight: { ...p.preflight!, sourceTeamRef: "1", teamMap: { "1": null } } } as ImportPlan);
        await reachPreview();
        expect(await screen.findByTestId("settings-left-out")).toBeTruthy();
        expect(preview).not.toHaveBeenCalled();
      });

      it("an apply that finds the plan changed reads the source again and says so, instead of answering the same 409 on every retry", async () => {
        const toasts: string[] = [];
        const off = subscribeToast((m) => toasts.push(m.message));
        const planSpy = vi.spyOn(api, "importPlan").mockResolvedValueOnce(noMatchPlan(true));
        const apply = vi.spyOn(api, "importApply").mockRejectedValue(new ApiError(409, "the plan changed since it was previewed — re-run the plan and review again", "plan_changed"));
        await reachPreview();
        planSpy.mockResolvedValue({ ...noMatchPlan(true), planHash: "b".repeat(32) });
        fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
        await waitFor(() => expect(planSpy).toHaveBeenCalledTimes(2));
        expect(toasts.some((m) => m.startsWith("The source changed since you read it"))).toBe(true);
        expect(toasts.some((m) => m.includes("re-run the plan"))).toBe(false);
        // the retry carries the new hash
        apply.mockResolvedValue({ opId: "op1" });
        await waitFor(() => expect((screen.getByRole("button", { name: "Import to Tugra" }) as HTMLButtonElement).disabled).toBe(false));
        fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
        await waitFor(() => expect(apply).toHaveBeenLastCalledWith(expect.objectContaining({ planHash: "b".repeat(32) })));
        off();
      });

      it("an apply that finds the session ended goes back to the connect form, with the note", async () => {
        vi.spyOn(api, "importPlan").mockResolvedValueOnce(noMatchPlan(true));
        vi.spyOn(api, "importApply").mockRejectedValue(new ApiError(400, "import session expired or revoked — reconnect", "session_ended"));
        await reachPreview();
        fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
        await screen.findByText(/Your earlier import session ended/);
        expect(screen.queryByText("Import preview")).toBeNull();
      });

      it("'Read again' on the preview reads the source with progress, keeps the session and says what changed", async () => {
        const toasts: string[] = [];
        const off = subscribeToast((m) => toasts.push(m.message));
        const connect = vi.spyOn(api, "importConnectAgent");
        const first = noMatchPlan(true);
        const planSpy = vi.spyOn(api, "importPlan").mockResolvedValueOnce(first);
        await reachPreview();
        planSpy.mockResolvedValue({ ...first, items: [...first.items, { itemRef: "app:srv:new", kind: "app", name: "fresh-app", proposed: {}, risks: [], dependsOn: [] }] } as ImportPlan);
        fireEvent.click(screen.getByRole("button", { name: "Read again" }));
        await screen.findByText("fresh-app");
        expect(planSpy).toHaveBeenCalledTimes(2);
        expect(connect).toHaveBeenCalledTimes(1);
        expect(toasts).toContain("Read again. In the source: 1 new, 0 gone, 0 changed.");
        off();
      });

      it("a 403 consent_required from the hub reads the plan again and brings the consent card back (no dead end, no new session)", async () => {
        const connect = vi.spyOn(api, "importConnectAgent");
        const planSpy = vi.spyOn(api, "importPlan").mockResolvedValueOnce(noMatchPlan(true));
        vi.spyOn(api, "importApply").mockRejectedValue(new ApiError(403, "allow reading secret values for this import first", "consent_required"));
        await reachPreview();
        expect(screen.queryByText(/Allow reading secret values below before you apply/)).toBeNull();
        planSpy.mockResolvedValue(noMatchPlan(false)); // the consent has run out since the plan was read
        fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
        await screen.findByText(/Allow reading secret values below before you apply/);
        expect(planSpy).toHaveBeenCalledTimes(2);
        expect(connect).toHaveBeenCalledTimes(1); // the same session: no Start over
        expect((screen.getByRole("button", { name: "Import to Tugra" }) as HTMLButtonElement).disabled).toBe(true);
      });

      it("a 409 env_agent_update_required says in one fixed line that the agent must be updated (no raw message)", async () => {
        const toasts: string[] = [];
        const off = subscribeToast((m) => toasts.push(m.message));
        vi.spyOn(api, "importPlan").mockResolvedValue(noMatchPlan(true));
        vi.spyOn(api, "importApply").mockRejectedValue(new ApiError(409, "raw english agent", "env_agent_update_required"));
        await reachPreview();
        fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
        await waitFor(() => expect(toasts.some((m) => m.includes("Update the agent on the Coolify host"))).toBe(true));
        expect(toasts.some((m) => m.includes("raw english agent"))).toBe(false);
        off();
      });

      it("another refusal is not read as a missing consent: the plan is not read again", async () => {
        const planSpy = vi.spyOn(api, "importPlan").mockResolvedValue(noMatchPlan(true));
        vi.spyOn(api, "importApply").mockRejectedValue(new ApiError(403, "forbidden", "not_enabled"));
        await reachPreview();
        fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
        await waitFor(() => expect((screen.getByRole("button", { name: "Import to Tugra" }) as HTMLButtonElement).disabled).toBe(false));
        expect(planSpy).toHaveBeenCalledTimes(1);
      });

      it("a token session never asks for it", async () => {
        vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
        vi.spyOn(api, "importPlan").mockResolvedValue(plan);
        wrap(<ImportWizard />);
        await openToken();
        await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
        fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
        fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
        fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
        await screen.findByRole("option", { name: "Server A" });
        expect(screen.queryByText(/Allow reading secret values below before you apply/)).toBeNull();
      });
    });
  });

  it("start over keeps the chosen source", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s2", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue({ ...plan, sourceKind: "dokploy" });
    wrap(<ImportWizard />);
    await connectDokploy();
    await screen.findByText("Import preview");
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    await screen.findByLabelText("Dokploy URL");
    expect(screen.getByRole("radio", { name: "Dokploy" }).getAttribute("aria-checked")).toBe("true");
  });

  it("Start over on the preview ends the hub session too (and with it the consent for secret values), like on every other step", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s2", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue({ ...plan, sourceKind: "dokploy" });
    const revoke = vi.spyOn(api, "importRevoke").mockResolvedValue({ ok: true });
    wrap(<ImportWizard />);
    await connectDokploy();
    await screen.findByText("Import preview");
    expect(revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    expect(revoke).toHaveBeenCalledWith("s2");
    await screen.findByLabelText("Dokploy URL");
  });

  it("renders a Dokploy project info risk on its item", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s2", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue({
      ...plan,
      sourceKind: "dokploy",
      items: [{ itemRef: "app:_:web", kind: "app", name: "web-app", proposed: {}, risks: [{ level: "info", code: "app.project", message: 'lands in project "Shop" / production' }], dependsOn: [] }],
    });
    wrap(<ImportWizard />);
    await connectDokploy();
    await screen.findByText('lands in project "Shop" / production');
  });

  it("shows the coverage card (collapsed, warn + info rows with text cues) only when the plan has coverage", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    const covered: ImportPlan = {
      ...plan,
      preflight: {
        databases: [], services: [], appsWithVolumeData: 0,
        coverage: { apps: [{ itemRef: "app:srv:web", name: "web-app", notCarried: [
          { field: "basicAuth", level: "warn", reason: "the source gated this app with HTTP basic auth" },
          { field: "limits", level: "info", reason: "resource limits are not carried from Coolify yet" },
          { field: "customLabels", level: "info", reason: "read when you apply", reasonCode: "custom_labels_deferred" },
        ] }] },
      },
    };
    const planSpy = vi.spyOn(api, "importPlan").mockResolvedValue(covered);
    const first = wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByText("What isn't carried over");
    expect(screen.getByText("Not carried (3)")).toBeTruthy();
    expect((screen.getByText("Not carried (3)").closest("details") as HTMLDetailsElement).open).toBe(false); // collapsed
    expect(screen.getByText("Review")).toBeTruthy(); // warn row: text cue, not colour alone
    expect(screen.getAllByText("Note")).toHaveLength(2);
    expect(screen.getByText(/the source gated this app with HTTP basic auth/)).toBeTruthy(); // no code: the hub's English text is the fallback
    expect(screen.getByText(/read when you apply: Tugra-safe labels are carried/)).toBeTruthy(); // a code: the translated text
    expect(screen.getByText("Custom labels and Dockerfile text are read when you apply.")).toBeTruthy();
    first.unmount();

    planSpy.mockResolvedValue(plan);
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByText("Import preview");
    expect(screen.queryByText("What isn't carried over")).toBeNull();
  });

  it("the 'read when you apply' note is not shown for a plan without a deferred row (a Dokploy plan has none)", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue({
      ...plan,
      sourceKind: "dokploy",
      preflight: {
        databases: [], services: [], appsWithVolumeData: 0,
        coverage: { apps: [{ itemRef: "app:srv:web", name: "web-app", notCarried: [{ field: "customLabels", level: "info", reason: "x", reasonCode: "dokploy_swarm_labels" }] }] },
      },
    });
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByText("What isn't carried over");
    expect(screen.getByText(/Dokploy Swarm service labels are not carried/)).toBeTruthy();
    expect(screen.queryByText("Custom labels and Dockerfile text are read when you apply.")).toBeNull();
  });

  it("timeline: a task with postCreate/ingress unmapped shows 'Not carried (n)' + Applied; a task without renders no disclosure", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(plan);
    vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
    vi.spyOn(api, "getImportOperation").mockResolvedValue({
      ...settledOp,
      totals: { ...settledOp.totals, total: 2, done: 2 },
      tasks: [
        { ...settledOp.tasks[0], postCreate: { applied: ["build", "customLabels"], unmapped: [{ field: "customLabel:traefik.enable", reason: "in the reserved traefik.* namespace", reasonCode: "label_reserved_traefik" }] }, ingress: { applied: [], unmapped: [{ field: "ports", reason: "Tugra allows at most 20 extra published ports", reasonCode: "ports_limit", reasonParams: { max: 20 } }] } },
        { ...settledOp.tasks[0], itemRef: "app:srv:plain", name: "plain-app" },
      ],
    });
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByRole("option", { name: "Server A" });
    fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
    await screen.findByText("Not carried (2)");
    expect(screen.getByText(/customLabel:traefik\.enable/)).toBeTruthy();
    expect(screen.getByText("Applied: build, customLabels")).toBeTruthy();
    expect(screen.getByText(/in the reserved traefik\.\* namespace \(owned by Tugra's ingress routing/)).toBeTruthy(); // translated by code
    expect(screen.getByText(/Tugra allows at most 20 extra published ports/)).toBeTruthy(); // params substituted
    expect(screen.getAllByText(/^Not carried \(/)).toHaveLength(1); // only the task with something unmapped
  });
  it("a settled op with a created app shows the SSL/DNS cutover step, and ?op= reopens the timeline after a reload", async () => {
    vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
    window.history.replaceState(null, "", "/?op=op1");
    wrap(<ImportWizard />);
    await screen.findByText("web-app");
    await screen.findByText("SSL & DNS cutover");
    expect(await screen.findByRole("button", { name: "Set up cutover" })).toBeTruthy(); // getCutover 404 → not set up yet
  });
});

describe("ImportWizard — editable mapping", () => {
  beforeEach(() => {
    window.sessionStorage.clear(); // a previous test's resume record would reopen its step
    window.history.replaceState(null, "", "/"); // the wizard mirrors the running op into ?op=
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.spyOn(api, "getCutover").mockRejectedValue(new ApiError(404, "not found"));
    vi.spyOn(api, "listDnsCredentials").mockResolvedValue([]);
    vi.spyOn(api, "listTeams").mockResolvedValue([{ id: "t1", name: "Team One" }, { id: "t2", name: "Team Two" }] as never);
    vi.spyOn(api, "listServers").mockResolvedValue([
      { id: "srv1", name: "Server A", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["database", "deploy"] },
      { id: "srv2", name: "Server B", teamId: "t2", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["database", "deploy"] },
      { id: "srv3", name: "Read-only", teamId: "t2", status: "ONLINE", clusterId: null, tags: [], canWrite: false },
    ] as never);
    vi.spyOn(api, "getMigrateCommand").mockResolvedValue({ opId: "op1", active: false, expiresAt: null, commandTemplate: "run on the source host" });
  });
  afterEach(() => vi.restoreAllMocks());

  /** The first step asks for a target for each source server (nothing is chosen for the user, and the team is not asked: servers of every team are offered): pick it. */
  const chooseTarget = async (host: string, server = "srv1") => {
    fireEvent.change(await screen.findByLabelText(`${host} moves to`), { target: { value: server } });
  };

  const withMapping: ImportPlan = { ...plan, mapping: { features: ["mapping-v1"], stored: null, storedVersion: null, scopeKey: "team-3" } };

  it("sends the optional source team label on connect; a hub that offers mapping shows 'Review & rename' (no direct apply)", async () => {
    const connectSpy = vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(withMapping);
    const resolveSpy = vi.spyOn(api, "importResolve").mockResolvedValue({ version: 1, effective: [], projects: [], gitSources: [], conflicts: [], orphans: [], mappingHash: "m".repeat(32), counts: { renamed: 0, moved: 0, excluded: 0, aliased: 0, newProjects: 0, newEnvironments: 0 } });
    vi.spyOn(api, "importMappingGet").mockResolvedValue({ doc: null, version: null, label: null, lastAppliedAt: null });
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://coolify.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.change(screen.getByLabelText("Source team label"), { target: { value: "Team-3" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await chooseTarget("srv"); // the first step: What are you moving? (one source server: Everything)
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    await screen.findByText("Import preview");
    expect(connectSpy).toHaveBeenCalledWith({ sourceKind: "coolify", teamId: "t1", baseUrl: "https://coolify.example.com", token: "tok", scopeLabel: "team-3" });
    expect(screen.queryByRole("button", { name: "Import to Tugra" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review & rename" }));
    await screen.findByText("Target team: Team One (derived from the server)");
    // every writable server on every team, grouped by team; the read-only one is not offered
    expect(screen.getByRole("option", { name: "Server B" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Read-only" })).toBeNull();
    await waitFor(() => expect(resolveSpy).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Back to preview" }));
    await screen.findByText("Import preview");
  });

  it("the plan step's env acks and Volume-copy data modes survive into the review step's resolve and apply; Continue stays disabled until the blocker is acknowledged", async () => {
    const ENV = "app:srv:envapp";
    const mappingBlock = { features: ["mapping-v1"], stored: null, storedVersion: null, scopeKey: "team-3" };
    const base: ImportPlan = {
      ...plan,
      totals: { apps: 1, databases: 1, volumes: 0, blockers: 1 },
      items: [
        { itemRef: ENV, kind: "app", name: "envapp", proposed: {}, risks: [{ level: "blocker", code: "app.env.unresolved", message: "1 variable cannot be read" }], dependsOn: [] },
        { itemRef: "database:srv:pg", kind: "database", name: "orders-db", proposed: { engine: "POSTGRES", version: "16", image: "postgres:16-alpine" }, risks: [], dependsOn: [] },
      ],
      mapping: mappingBlock,
    };
    const volPlan: ImportPlan = { ...base, planHash: "b".repeat(32), items: base.items.map((it) => (it.kind === "database" ? { ...it, proposed: { ...it.proposed, dataMode: "volume" } } : it)) };
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValueOnce(base).mockResolvedValue(volPlan);
    vi.spyOn(api, "importMappingGet").mockResolvedValue({ doc: null, version: null, label: null, lastAppliedAt: null });
    const eff = (itemRef: string, kind: "app" | "database", name: string) => ({ itemRef, kind, sourceName: name, include: true, name, project: null, environment: null, origin: { name: "source" as const, placement: "default" as const }, status: "pending" as const, changed: [] });
    const resolveSpy = vi.spyOn(api, "importResolve").mockResolvedValue({ version: 1, effective: [eff(ENV, "app", "envapp"), eff("database:srv:pg", "database", "orders-db")], projects: [], gitSources: [], conflicts: [], orphans: [], mappingHash: "m".repeat(32), counts: { renamed: 0, moved: 0, excluded: 0, aliased: 0, newProjects: 0, newEnvironments: 0 } });
    const applySpy = vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1", mappingApplied: true });
    vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await chooseTarget("srv");
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    const group = await screen.findByRole("radiogroup", { name: "Data mode: orders-db" });
    fireEvent.click(within(group).getByRole("radio", { name: "Volume copy" }));
    await screen.findByText(/Volume copy keeps the source image/);
    // the un-acked ackable blocker gates Continue (like the legacy Apply)
    const cont = screen.getByRole("button", { name: "Review & rename" }) as HTMLButtonElement;
    expect(cont.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Create envapp without these variables" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Review & rename" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Review & rename" }));
    const apply = await screen.findByRole("button", { name: /^Apply 1 apps/ });
    await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
    expect(resolveSpy).toHaveBeenLastCalledWith(expect.objectContaining({ planHash: "b".repeat(32), acks: [{ code: "app.env.unresolved", itemRef: ENV }], dbDataModes: { "database:srv:pg": "volume" } }));
    fireEvent.click(apply);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(applySpy).toHaveBeenCalledTimes(1));
    expect(applySpy.mock.calls[0][0]).toMatchObject({ planHash: "b".repeat(32), acks: [{ code: "app.env.unresolved", itemRef: ENV }], dbDataModes: { "database:srv:pg": "volume" }, mapping: expect.anything(), mappingHash: "m".repeat(32) });
  }, 15000);

  it("no Team picker on the connect screen; the first step picks a source server, the preview then shows only that server and the guided run steps aside", async () => {
    const multi: ImportPlan = {
      ...plan,
      totals: { apps: 2, databases: 0, volumes: 0, blockers: 0 },
      items: [
        { itemRef: "app:s1:web", kind: "app", name: "web-app", proposed: {}, risks: [], dependsOn: [] },
        { itemRef: "app:s2:api", kind: "app", name: "api-app", proposed: {}, risks: [], dependsOn: [] },
      ],
      preflight: { databases: [], services: [], appsWithVolumeData: 0, hosts: [{ ref: "s1", name: "Box One" }, { ref: "s2", name: "Box Two" }] },
      mapping: { features: ["mapping-v1"], stored: null, storedVersion: null, scopeKey: "team-3" },
    };
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(multi);
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    expect(screen.queryByLabelText("Team")).toBeNull();
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByText("What are you moving?");
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: /Box Two/ }));
    await chooseTarget("Box Two");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("Import preview");
    expect(screen.getByText("api-app")).toBeTruthy();
    expect(screen.queryByText("web-app")).toBeNull();
    // one start action at the top of the review and the same one pinned at its end (no dialog opens)
    expect(screen.getAllByRole("button", { name: /^(Start the guided move|Start moving|Move )/ })).toHaveLength(2);
    expect(screen.getByTestId("guided-start-end")).toBeTruthy();
    // Change reopens the first step as it was left
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    await screen.findByText("What are you moving?");
    expect((screen.getByRole("checkbox", { name: /Box Two/ }) as HTMLInputElement).checked).toBe(true);
  });

  describe("the preview follows where each server goes", () => {
    const MIGRATOR = "migrator-assisted: run the migrator on the source host; a database of any size moves";
    const VOLNOTE = "empty volumes are declared on the new apps; the migrator streams their DATA";
    // Box One is the same machine as Server A (a sure match: it stays in place); Box Two has no match (it moves to another server)
    const placed: ImportPlan = {
      ...plan,
      totals: { apps: 2, databases: 2, volumes: 0, blockers: 0 },
      items: [
        { itemRef: "app:s1:web", kind: "app", name: "web-app", proposed: {}, risks: [], dependsOn: [] },
        { itemRef: "database:s1:pg1", kind: "database", name: "stays-db", proposed: { engine: "POSTGRES", version: "16", image: "postgres:16-alpine" }, risks: [], dependsOn: [] },
        { itemRef: "app:s2:api", kind: "app", name: "api-app", proposed: {}, risks: [], dependsOn: [] },
        { itemRef: "database:s2:pg2", kind: "database", name: "moves-db", proposed: { engine: "POSTGRES", version: "16", image: "postgres:16-alpine" }, risks: [], dependsOn: [] },
      ],
      preflight: {
        databases: [
          { name: "stays-db", engine: "POSTGRES", dataPlane: "one-click", reason: MIGRATOR },
          { name: "moves-db", engine: "POSTGRES", dataPlane: "one-click", reason: MIGRATOR },
        ],
        services: [],
        appsWithVolumeData: 2,
        volumeDataNote: VOLNOTE,
        volumes: [
          { app: "web-app", mountPath: "/data", dataPlane: "stream", reason: "streamed" },
          { app: "api-app", mountPath: "/data", dataPlane: "stream", reason: "streamed" },
        ],
        hosts: [
          { ref: "s1", name: "Box One", tugra: { serverId: "srv1", name: "Server A", teamId: "t1", via: "public-ip", confidence: "certain" } },
          { ref: "s2", name: "Box Two" },
        ],
      },
      mapping: { features: ["mapping-v1"], stored: null, storedVersion: null, scopeKey: "team-3" },
    };
    const toPreview = async (hosts: string[], target?: string, sessionId = "s1") => {
      vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId, expiresAt: "2026-01-01T00:00:00.000Z" });
      vi.spyOn(api, "importPlan").mockResolvedValue(placed);
      wrap(<ImportWizard />);
      await openToken();
      await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
      fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
      fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
      fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
      await screen.findByText("What are you moving?");
      // a server the hub is sure about is already ticked: bring each box to the wanted state
      for (const h of ["Box One", "Box Two"]) {
        const box = screen.getByRole("checkbox", { name: new RegExp(h) }) as HTMLInputElement;
        if (box.checked !== hosts.includes(h)) fireEvent.click(box);
      }
      if (target) await chooseTarget("Box Two", target);
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Import preview");
    };

    it("a data mode chosen for a database the first step then leaves out is still part of the plan hash: apply sends it, or the hub would see a changed plan for good", async () => {
      const volPlan: ImportPlan = { ...placed, planHash: "b".repeat(32), items: placed.items.map((it) => (it.itemRef === "database:s2:pg2" ? { ...it, proposed: { ...it.proposed, dataMode: "volume" } } : it)) };
      vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
      vi.spyOn(api, "importPlan").mockResolvedValueOnce(placed).mockResolvedValue(volPlan);
      vi.spyOn(api, "importMappingGet").mockResolvedValue({ doc: null, version: null, label: null, lastAppliedAt: null });
      const resolveSpy = vi.spyOn(api, "importResolve").mockResolvedValue({ version: 1, effective: [], projects: [], gitSources: [], conflicts: [], orphans: [], mappingHash: "m".repeat(32), counts: { renamed: 0, moved: 0, excluded: 0, aliased: 0, newProjects: 0, newEnvironments: 0 } });
      wrap(<ImportWizard />);
      await openToken();
      await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
      fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
      fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
      fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
      await screen.findByText("What are you moving?");
      for (const h of ["Box One", "Box Two"]) {
        const box = screen.getByRole("checkbox", { name: new RegExp(h) }) as HTMLInputElement;
        if (box.checked !== (h === "Box Two")) fireEvent.click(box);
      }
      await chooseTarget("Box Two", "srv2");
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Import preview");
      fireEvent.click(within(screen.getByRole("radiogroup", { name: "Data mode: moves-db" })).getByRole("radio", { name: "Volume copy" }));
      await screen.findByText(/Volume copy keeps the source image/);
      // change the pick: Box Two (and its database) is left out, Box One moves to another server
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      await screen.findByText("What are you moving?");
      for (const h of ["Box One", "Box Two"]) {
        const box = screen.getByRole("checkbox", { name: new RegExp(h) }) as HTMLInputElement;
        if (box.checked !== (h === "Box One")) fireEvent.click(box);
      }
      await chooseTarget("Box One", "srv2");
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await screen.findByText("Import preview");
      expect(screen.queryByRole("radiogroup", { name: "Data mode: moves-db" })).toBeNull(); // the owner cannot clear it here
      fireEvent.click(screen.getByRole("button", { name: "Review & rename" }));
      await waitFor(() => expect(resolveSpy).toHaveBeenCalled());
      expect(resolveSpy.mock.calls[0][0]).toMatchObject({ planHash: "b".repeat(32), dbDataModes: { "database:s2:pg2": "volume" } });
    });

    it("only servers that stay on their own machine: the data stays, and no migrator text, no data mode, no volume paragraph", async () => {
      await toPreview(["Box One"]);
      expect(screen.getByTestId("in-place-data").textContent).toContain("the data stays where it is");
      expect(screen.getByTestId("in-place-data").textContent).toContain("no migrator");
      expect(screen.queryByText(/migrator-assisted/)).toBeNull();
      expect(screen.queryByRole("radiogroup", { name: /Data mode/ })).toBeNull();
      expect(screen.queryByTestId("data-mode-tradeoff")).toBeNull();
      expect(screen.queryByText(/empty volumes are declared/)).toBeNull();
    });

    it("a server that stays on its own machine is taken over by the guided run only: the plain Review & rename is withheld, with the reason", async () => {
      await toPreview(["Box One"]);
      expect(screen.queryByRole("button", { name: "Review & rename" })).toBeNull();
      expect(screen.getByTestId("in-place-guided").textContent).toContain("taken over by the guided run");
      // one start action at the top of the review and the same one pinned at its end (no dialog opens)
      expect(screen.getAllByRole("button", { name: /^(Start the guided move|Start moving|Move )/ })).toHaveLength(2);
      expect(screen.getByTestId("guided-start-end")).toBeTruthy();
    });

    it("the start action is the primary button, says what it moves, and opens the launch page with the choices instead of a dialog", async () => {
      push.mockReset();
      window.sessionStorage.removeItem("tugra.import.launch");
      await toPreview(["Box One"], undefined, "session-abc12345");
      const [top] = screen.getAllByRole("button", { name: "Move this server in place" }) as HTMLButtonElement[];
      expect(top.className).not.toContain("ghost");
      fireEvent.click(top);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(push).toHaveBeenCalledWith("/import/guided/new?s=session-abc12345");
      const saved = JSON.parse(window.sessionStorage.getItem("tugra.import.launch") ?? "{}");
      expect(saved).toMatchObject({ sessionId: "session-abc12345", kind: "coolify", planHash: placed.planHash });
      expect(saved.scope.placementKind).toEqual({ s1: "in-place" });
    });

    it("the start action is also the last thing on the long review, pinned to the bottom", async () => {
      await toPreview(["Box One"]);
      const bar = screen.getByTestId("guided-start-bar");
      expect(bar.style.position).toBe("sticky");
      expect(within(bar).getByRole("button", { name: "Move this server in place" })).toBeTruthy();
      // nothing is left of the old heading block in the middle of the card
      expect(screen.queryByText("Let the hub drive the whole move, with approvals along the way. The manual apply above stays available.")).toBeNull();
    });

    it("a mix of in-place and moved servers is guided only too", async () => {
      await toPreview(["Box One", "Box Two"], "srv2");
      expect(screen.queryByRole("button", { name: "Review & rename" })).toBeNull();
      expect(document.querySelector('[data-testid$="-guided"]')).not.toBeNull(); // in place and moved (here also into another team): one guided run
      // one start action at the top of the review and the same one pinned at its end (no dialog opens)
      expect(screen.getAllByRole("button", { name: /^(Start the guided move|Start moving|Move )/ })).toHaveLength(2);
      expect(screen.getByTestId("guided-start-end")).toBeTruthy();
    });

    it("servers that only move keep the plain Review & rename", async () => {
      await toPreview(["Box Two"], "srv2");
      expect(screen.getByRole("button", { name: "Review & rename" })).toBeTruthy();
      expect(screen.queryByTestId("in-place-guided")).toBeNull();
    });

    it("only servers that move: the migrator row, the data mode picker with one line per trade-off, and the volume paragraph stay", async () => {
      await toPreview(["Box Two"], "srv2");
      expect(screen.queryByTestId("in-place-data")).toBeNull();
      expect(screen.getByText(/migrator-assisted/)).toBeTruthy();
      expect(screen.getByRole("radiogroup", { name: "Data mode: moves-db" })).toBeTruthy();
      const tradeoff = screen.getByTestId("data-mode-tradeoff").textContent ?? "";
      expect(tradeoff).toContain("Logical dump (the default): works across versions and images, any size through the checked stream.");
      expect(tradeoff).toContain("Volume copy: PostgreSQL only, needs the same image and major, copies the data directory as it is, fastest for big databases.");
      expect(screen.getByText(/empty volumes are declared/)).toBeTruthy();
    });

    it("service stacks on a server that stays say the stack and its data stay; the copy-path lines and Review notes show only for a stack that moves", async () => {
      const COPY = "imported as a stopped compose app; volume data is copied separately and you deploy it yourself";
      const svc = (ref: string, name: string) => ({ itemRef: ref, kind: "service" as const, name, proposed: { verdict: "importable" }, risks: [], dependsOn: [] });
      const keep = { items: placed.items, preflight: placed.preflight, totals: placed.totals };
      placed.items = [...placed.items, svc("service:s1:meili", "shop-search"), svc("service:s1:minio", "shop-storage-minio"), svc("service:s2:meili", "moved-meilisearch"), svc("service:s2:minio", "moved-minio")];
      placed.totals = { ...placed.totals, services: 4 };
      placed.preflight = {
        ...placed.preflight!,
        services: [
          { name: "shop-search", itemRef: "service:s1:meili", members: 1, note: COPY, verdict: "importable" },
          { name: "shop-storage-minio", itemRef: "service:s1:minio", members: 1, note: "object data is not copied by this import - use Object migration", objectStore: true, verdict: "importable" },
          { name: "moved-meilisearch", itemRef: "service:s2:meili", members: 1, note: COPY, verdict: "importable" },
          { name: "moved-minio", itemRef: "service:s2:minio", members: 1, note: "object data is not copied by this import - use Object migration", objectStore: true, verdict: "importable" },
        ],
        coverage: {
          apps: [
            { itemRef: "service:s1:minio", name: "shop-storage-minio", notCarried: [{ field: "objectData", reason: "the store's data volume is not streamed with the service", level: "warn" }, { field: "volume:minio-data", reason: "a host folder bind is carried as a named volume; the host path is not mounted on the target", level: "warn" }] },
            { itemRef: "service:s2:minio", name: "moved-minio", notCarried: [{ field: "objectData", reason: "the store's data volume is not streamed with the service", level: "warn" }, { field: "volume:minio-data", reason: "a host folder bind is carried as a named volume; the host path is not mounted on the target", level: "warn" }] },
          ],
        } as never,
      };
      try {
        vi.spyOn(api, "previewImportServices").mockResolvedValue({ services: [] });
        await toPreview(["Box One", "Box Two"], "srv2");
        const stays = screen.getByTestId("in-place-services");
        expect(stays.textContent).toContain("2 service stacks stay on their own machine");
        expect(stays.textContent).toContain("shop-search");
        expect(stays.textContent).toContain("shop-storage-minio");
        expect(stays.textContent).toContain("the stack and its data stay where they are");
        // the copy path is said once per stack that MOVES, never for the ones that stay
        expect(screen.getAllByText(/volume data is copied separately/)).toHaveLength(1);
        expect(screen.getByText(/moved-meilisearch/)).toBeTruthy();
        expect(screen.getAllByText(/use Object migration/)).toHaveLength(1);
        expect(screen.getAllByRole("link", { name: "Migrate objects" })).toHaveLength(1);
        expect(screen.getAllByText(/the store's data volume is not streamed/)).toHaveLength(1);
        expect(screen.getAllByText(/a host folder bind is carried as a named volume/)).toHaveLength(1);
        expect(screen.getByText("moved-minio")).toBeTruthy(); // its Review note stays
        expect(screen.queryByText("shop-storage-minio")).toBeNull(); // no Review note for the stack that stays (its line of the stays list reads "name (1)")
      } finally {
        Object.assign(placed, keep);
      }
    });

    it("a mix: the stay-in-place server says so, and only the moved database gets the migrator row and a data mode", async () => {
      await toPreview(["Box One", "Box Two"], "srv2");
      expect(screen.getByTestId("in-place-data").textContent).toContain("Box One");
      expect(screen.getAllByText(/migrator-assisted/)).toHaveLength(1);
      expect(screen.getByText(/moves-db \(POSTGRES\)/)).toBeTruthy();
      expect(screen.queryByText(/stays-db \(POSTGRES\)/)).toBeNull();
      expect(screen.getByRole("radiogroup", { name: "Data mode: moves-db" })).toBeTruthy();
      expect(screen.queryByRole("radiogroup", { name: "Data mode: stays-db" })).toBeNull();
    });
  });

  it("servers of two teams: the first step goes on, and the preview offers only the guided run (one campaign per team), never a one-team apply that would fail", async () => {
    const multi: ImportPlan = {
      ...plan,
      totals: { apps: 2, databases: 0, volumes: 0, blockers: 0 },
      items: [
        { itemRef: "app:s1:web", kind: "app", name: "web-app", proposed: {}, risks: [], dependsOn: [] },
        { itemRef: "app:s2:api", kind: "app", name: "api-app", proposed: {}, risks: [], dependsOn: [] },
      ],
      preflight: { databases: [], services: [], appsWithVolumeData: 0, hosts: [{ ref: "s1", name: "Box One" }, { ref: "s2", name: "Box Two" }] },
      mapping: { features: ["mapping-v1"], stored: null, storedVersion: null, scopeKey: "team-3" },
    };
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(multi);
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByText("What are you moving?");
    fireEvent.click(screen.getByRole("checkbox", { name: /Box One/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Box Two/ }));
    await chooseTarget("Box One", "srv1");
    await chooseTarget("Box Two", "srv2");
    expect(screen.getByTestId("multi-team-note").textContent).toContain("2 teams");
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("Import preview");
    expect(screen.getByTestId("multi-team-guided")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Review & rename" })).toBeNull();
    // one start action at the top of the review and the same one pinned at its end (no dialog opens)
    expect(screen.getAllByRole("button", { name: /^(Start the guided move|Start moving|Move )/ })).toHaveLength(2);
    expect(screen.getByTestId("guided-start-end")).toBeTruthy();
  });

  describe("a refresh resumes the first step", () => {
    const multi: ImportPlan = {
      ...plan,
      items: [
        { itemRef: "app:s1:web", kind: "app", name: "web-app", proposed: {}, risks: [], dependsOn: [] },
        { itemRef: "app:s2:api", kind: "app", name: "api-app", proposed: {}, risks: [], dependsOn: [] },
      ],
      preflight: { databases: [], services: [], appsWithVolumeData: 0, hosts: [{ ref: "s1", name: "Box One" }, { ref: "s2", name: "Box Two" }] },
      mapping: { features: ["mapping-v1"], stored: null, storedVersion: null, scopeKey: "team-3" },
    };
    const SID = "sess-0123456789";
    beforeEach(() => window.sessionStorage.clear());

    it("keeps the session and the picked servers in sessionStorage (never the token), and a reload reopens the first step as it was left", async () => {
      vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: SID, expiresAt: "2026-01-01T00:00:00.000Z" });
      const planSpy = vi.spyOn(api, "importPlan").mockResolvedValue(multi);
      const first = wrap(<ImportWizard />);
      await openToken();
      await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
      fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
      fireEvent.change(screen.getByLabelText("API token"), { target: { value: "super-secret-token" } });
      fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
      await screen.findByText("What are you moving?");
      fireEvent.click(screen.getByRole("checkbox", { name: /Box Two/ }));
      const stored = window.sessionStorage.getItem("tugra.import.resume")!;
      expect(stored).toContain(SID);
      expect(stored).not.toContain("super-secret-token");
      first.unmount();
      cleanup();
      qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      wrap(<ImportWizard />);
      await screen.findByText("What are you moving?");
      expect(planSpy).toHaveBeenLastCalledWith({ sourceKind: "coolify", sessionId: SID });
      expect((screen.getByRole("checkbox", { name: /Box Two/ }) as HTMLInputElement).checked).toBe(true);
      expect((screen.getByRole("checkbox", { name: /Box One/ }) as HTMLInputElement).checked).toBe(false);
    });

    it("coming back from the launch page opens the review as it was (the choices are in the session), and 'Change' forgets them", async () => {
      const scope = {
        selection: { mode: "servers" as const, hosts: new Set(["s2"]), projects: new Set<string>(), extra: new Set<string>(), placement: { s2: "srv2" } },
        inScope: new Set(["app:s2:api"]),
        narrowed: true,
        defaultServerId: "srv2",
        serverMap: undefined,
        placed: { s2: "srv2" },
        placementKind: { s2: "other-server" as const },
      };
      window.sessionStorage.setItem("tugra.import.resume", JSON.stringify({ v: 1, kind: "coolify", baseUrl: "", sessionId: SID, dbModes: {} }));
      saveLaunchHandoff({ kind: "coolify", sessionId: SID, planHash: multi.planHash, extras: {}, scope });
      vi.spyOn(api, "importPlan").mockResolvedValue(multi);
      wrap(<ImportWizard />);
      await screen.findByText("Import preview");
      expect(screen.getByText("api-app")).toBeTruthy();
      expect(screen.queryByText("web-app")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      await screen.findByText("What are you moving?");
      expect(window.sessionStorage.getItem("tugra.import.launch")).toBeNull();
    });

    it("a source that changed while the owner was away does not bring the old choices back", async () => {
      window.sessionStorage.setItem("tugra.import.resume", JSON.stringify({ v: 1, kind: "coolify", baseUrl: "", sessionId: SID, dbModes: {} }));
      saveLaunchHandoff({ kind: "coolify", sessionId: SID, planHash: "c".repeat(32), extras: {}, scope: { selection: { mode: "everything", hosts: new Set(), projects: new Set(), extra: new Set(), placement: {} }, inScope: new Set(["app:s2:api"]), narrowed: true, defaultServerId: "srv2", serverMap: undefined, placed: { s2: "srv2" }, placementKind: { s2: "other-server" } } });
      vi.spyOn(api, "importPlan").mockResolvedValue(multi);
      wrap(<ImportWizard />);
      await screen.findByText("What are you moving?");
    });

    it("an ended hub session falls back to the connect form with the address kept and says why", async () => {
      window.sessionStorage.setItem("tugra.import.resume", JSON.stringify({ v: 1, kind: "coolify", baseUrl: "https://c.example.com", sessionId: SID, dbModes: {} }));
      vi.spyOn(api, "importPlan").mockRejectedValue(new ApiError(400, "import session expired or revoked — reconnect", "session_ended"));
      wrap(<ImportWizard />);
      await screen.findByText(/Your earlier import session ended/);
      expect((await screen.findByLabelText("Coolify URL") as HTMLInputElement).value).toBe("https://c.example.com");
      expect((screen.getByLabelText("API token") as HTMLInputElement).value).toBe("");
      expect(window.sessionStorage.getItem("tugra.import.resume")).toBeNull();
    });

    it("a reload during an outage keeps the live session: it says why, keeps the resume record, and a retry brings the step back", async () => {
      const record = JSON.stringify({ v: 1, kind: "coolify", baseUrl: "https://c.example.com", sessionId: SID, dbModes: {} });
      window.sessionStorage.setItem("tugra.import.resume", record);
      const spy = vi.spyOn(api, "importPlan").mockRejectedValueOnce(new ApiError(409, "The agent on the Coolify server is offline", "agent_offline"));
      wrap(<ImportWizard />);
      const failure = await screen.findByTestId("resume-failure");
      expect(failure.textContent).toContain("The agent is offline");
      expect(screen.queryByText(/Your earlier import session ended/)).toBeNull();
      expect(window.sessionStorage.getItem("tugra.import.resume")).not.toBeNull();
      spy.mockResolvedValue(plan);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByRole("option", { name: "Server A" });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy.mock.calls[1][0]).toMatchObject({ sessionId: SID });
    });

    it("a 5xx or a network failure on a reload is not an ended session either", async () => {
      for (const err of [new ApiError(500, "boom"), new TypeError("Failed to fetch")]) {
        cleanup();
        window.sessionStorage.setItem("tugra.import.resume", JSON.stringify({ v: 1, kind: "coolify", baseUrl: "https://c.example.com", sessionId: SID, dbModes: {} }));
        vi.restoreAllMocks();
        vi.spyOn(api, "importPlan").mockRejectedValue(err);
        wrap(<ImportWizard />);
        await screen.findByTestId("resume-failure");
        expect(screen.queryByText(/Your earlier import session ended/)).toBeNull();
        expect(window.sessionStorage.getItem("tugra.import.resume")).not.toBeNull();
      }
    });

    it("a session the hub no longer knows (404) falls back to the connect form", async () => {
      window.sessionStorage.setItem("tugra.import.resume", JSON.stringify({ v: 1, kind: "coolify", baseUrl: "https://c.example.com", sessionId: SID, dbModes: {} }));
      vi.spyOn(api, "importPlan").mockRejectedValue(new ApiError(404, "import session not found"));
      wrap(<ImportWizard />);
      await screen.findByText(/Your earlier import session ended/);
    });

    it("starting an apply drops the resume record, so a later visit does not reopen the spent picks", async () => {
      window.sessionStorage.setItem("tugra.import.resume", JSON.stringify({ v: 1, kind: "coolify", baseUrl: "https://c.example.com", sessionId: SID, dbModes: {} }));
      vi.spyOn(api, "importPlan").mockResolvedValue(plan); // legacy one-click plan
      vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
      vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
      wrap(<ImportWizard />);
      await screen.findByRole("option", { name: "Server A" });
      expect(window.sessionStorage.getItem("tugra.import.resume")).not.toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
      await screen.findByText("Imported");
      expect(window.sessionStorage.getItem("tugra.import.resume")).toBeNull();
    });

    it("opening a running op through ?op= drops a stale resume record", async () => {
      window.sessionStorage.setItem("tugra.import.resume", JSON.stringify({ v: 1, kind: "coolify", baseUrl: "https://c.example.com", sessionId: SID, dbModes: {} }));
      window.history.replaceState(null, "", "/import?op=op1");
      vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
      wrap(<ImportWizard />);
      await screen.findByText("Imported");
      expect(window.sessionStorage.getItem("tugra.import.resume")).toBeNull();
    });

    it("Start over ends the hub session and forgets the resume state", async () => {
      window.sessionStorage.setItem("tugra.import.resume", JSON.stringify({ v: 1, kind: "coolify", baseUrl: "https://c.example.com", sessionId: SID, dbModes: {} }));
      vi.spyOn(api, "importPlan").mockResolvedValue(multi);
      const revoke = vi.spyOn(api, "importRevoke").mockResolvedValue({ ok: true });
      wrap(<ImportWizard />);
      await screen.findByText("What are you moving?");
      fireEvent.click(screen.getByRole("button", { name: "Start over" }));
      expect(revoke).toHaveBeenCalledWith(SID);
      await openToken();
      expect(window.sessionStorage.getItem("tugra.import.resume")).toBeNull();
    });
  });

  it("an older hub (no mapping feature flag) keeps the legacy one-click apply and never sends mapping fields", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(plan); // no `mapping` block
    const applySpy = vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
    vi.spyOn(api, "getImportOperation").mockResolvedValue(settledOp);
    const resolveSpy = vi.spyOn(api, "importResolve");
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByRole("option", { name: "Server A" });
    expect(screen.queryByRole("button", { name: "Review & rename" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
    await screen.findByText("Imported");
    expect(applySpy).toHaveBeenCalledWith({ sourceKind: "coolify", sessionId: "s1", targetServerId: "srv1", planHash: "a".repeat(32) });
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it("the timeline shows the source name next to a mapped, renamed task", async () => {
    vi.spyOn(api, "importConnect").mockResolvedValue({ sessionId: "s1", expiresAt: "2026-01-01T00:00:00.000Z" });
    vi.spyOn(api, "importPlan").mockResolvedValue(plan);
    vi.spyOn(api, "importApply").mockResolvedValue({ opId: "op1" });
    vi.spyOn(api, "getImportOperation").mockResolvedValue({ ...settledOp, tasks: [{ ...settledOp.tasks[0], name: "Storefront", sourceName: "web-app", mapped: true }] });
    wrap(<ImportWizard />);
    await openToken();
    await waitFor(() => expect(qc.getQueryData(["teams"])).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Coolify URL"), { target: { value: "https://c.example.com" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect & preview" }));
    await screen.findByRole("option", { name: "Server A" });
    fireEvent.click(screen.getByRole("button", { name: "Import to Tugra" }));
    await screen.findByText("Imported");
    expect(screen.getByText("Storefront")).toBeTruthy();
    expect(screen.getByText("was: web-app")).toBeTruthy();
  });
});

describe("import wizard i18n", () => {
  const lookup = (k: string): unknown => k.split(".").slice(1).reduce<unknown>((n, p) => (n && typeof n === "object" ? (n as Record<string, unknown>)[p] : undefined), importMessages);
  it("every literal import.* key used by the wizard resolves to a string in en/import.json", () => {
    const src = readFileSync(path.resolve(__dirname, "import-wizard.tsx"), "utf8");
    const used = new Set([...src.matchAll(/["'`](import\.[A-Za-z0-9_]+)["'`]/g)].map((m) => m[1]));
    expect(used.size).toBeGreaterThan(40);
    const missing = [...used].filter((k) => typeof lookup(k) !== "string");
    expect(missing).toEqual([]);
  });
  it("includes every key of the Dokploy source and the coverage report", () => {
    for (const k of ["sourcePicker", "sourceCoolifyOption", "sourceDokployOption", "sourceDokploy", "sourceDokployHint", "baseUrlDokploy", "baseUrlPlaceholderDokploy", "tokenDokploy", "tokenHintDokploy", "connectFailedDokploy", "coverageTitle", "coverageWarn", "coverageInfo", "coverageDeferred", "notCarriedCount", "appliedList", "sourceNameCoolify", "sourceNameDokploy"]) {
      expect(typeof lookup(`import.${k}`), k).toBe("string");
    }
  });
});
