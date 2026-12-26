import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import type { CleanupView } from "@tugra/shared";
import { I18nProvider } from "../i18n/provider";
import { api, ApiError } from "../lib/api";
import { subscribeToast } from "../lib/toast-bus";
import { ConfirmProvider } from "./confirm";
import { CoolifyCleanupCard } from "./coolify-cleanup-card";

afterEach(cleanup);
const HASH = "ab".repeat(32);
const view = (over: Partial<CleanupView> = {}): CleanupView => ({
  id: "c1",
  serverId: "s1",
  status: "READY",
  completeness: [
    { kind: "application", coolify: 2, tugra: 2, missing: [] },
    { kind: "volume", coolify: 1, tugra: 1, missing: [] },
    { kind: "notification", coolify: 1, tugra: 0, missing: [], notCarried: ["pushover"] },
  ],
  remnants: [
    { kind: "container", name: "coolify-proxy", sizeBytes: null },
    { kind: "image", name: "ghcr.io/coollabsio/sentinel:1", sizeBytes: 5 * 1024 * 1024 },
    { kind: "directory", name: "/data/coolify/backups", sizeBytes: 2048, keep: true, reason: "user_data" },
  ],
  listHash: HASH,
  results: [],
  complete: true,
  failureCode: null,
  confirmedAt: null,
  cleanedAt: null,
  createdAt: "2026-11-26T00:00:00Z",
  ...over,
});

let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.restoreAllMocks();
});
const show = (props: Partial<React.ComponentProps<typeof CoolifyCleanupCard>> = {}) =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ConfirmProvider>
          <CoolifyCleanupCard serverId="s1" serverName="edge-box" online {...props} />
        </ConfirmProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

describe("CoolifyCleanupCard: only where Coolify left a trace", () => {
  const status = (coolify: boolean) => ({ hub: { serverId: "hub1", readAt: new Date().toISOString() }, servers: [{ serverId: "s1", name: "edge-box", agentOnline: true, coolify, isCoolifyHub: false, takeover: "none" }] });
  const scan = (managedBy: string | null) => ({ report: { containers: managedBy ? [{ name: "web-abc", managedBy }] : [] } });

  it("a server Coolify never touched has no cleanup card", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null);
    vi.spyOn(api, "coolifyMoveStatus").mockResolvedValue(status(false) as never);
    const sc = vi.spyOn(api, "getServerScan").mockResolvedValue(scan(null) as never);
    const { container } = show({ teamId: "t1" });
    await waitFor(() => expect(sc).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe("");
  });

  it("a server whose scan sees Coolify's containers has it, even before any Coolify read", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null);
    vi.spyOn(api, "coolifyMoveStatus").mockResolvedValue(status(false) as never);
    vi.spyOn(api, "getServerScan").mockResolvedValue(scan("coolify") as never);
    show({ teamId: "t1" });
    await screen.findByRole("button", { name: "Check this server" });
  });

  it("a server Coolify manages has it", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null);
    vi.spyOn(api, "coolifyMoveStatus").mockResolvedValue(status(true) as never);
    vi.spyOn(api, "getServerScan").mockResolvedValue(scan(null) as never);
    show({ teamId: "t1" });
    await screen.findByRole("button", { name: "Check this server" });
  });
});

describe("CoolifyCleanupCard", () => {
  it("before any check it offers the check and nothing that removes", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null);
    show();
    await screen.findByRole("button", { name: "Check this server" });
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.getByText(/Docker volumes are never listed for removal/)).toBeTruthy();
  });

  it("is disabled while the server is offline", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null);
    show({ online: false });
    expect(((await screen.findByRole("button", { name: "Check this server" })) as HTMLButtonElement).disabled).toBe(true);
  });

  it("checking shows the checklist, what will be removed and what is kept with why", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null);
    const check = vi.spyOn(api, "coolifyCleanupCheck").mockResolvedValue(view());
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Check this server" }));
    await screen.findByText("Everything Coolify had is in Tugra.");
    expect(check).toHaveBeenCalledWith("s1", []);
    expect(screen.getByText("Ready to clean")).toBeTruthy();
    expect(within(screen.getByTestId("cleanup-row-notification")).getByText("Tugra cannot send these: pushover")).toBeTruthy();
    expect(screen.getByText("coolify-proxy")).toBeTruthy();
    expect(screen.getByText("5.0 MB")).toBeTruthy();
    expect(screen.getByText("/data/coolify/backups")).toBeTruthy();
    expect(screen.getByText("May hold your data")).toBeTruthy();
    expect(screen.getByText("Kept (not removed)")).toBeTruthy();
  });

  it("an incomplete checklist names what is missing and offers no removal", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(
      view({ status: "INCOMPLETE", complete: false, completeness: [{ kind: "domain", coolify: 2, tugra: 1, missing: ["www.example.com"] }, { kind: "volume", coolify: 0, tugra: 0, missing: [], unreadable: true }] }),
    );
    show();
    await screen.findByText("Missing in Tugra: www.example.com");
    expect(screen.getByText("This Coolify read does not say, so it cannot count as complete.")).toBeTruthy();
    expect(screen.getByText("Fix what is missing first. Cleaning stays closed until the list is complete.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("removal needs the server's name typed and quotes the list the owner saw", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view());
    const confirm = vi.spyOn(api, "coolifyCleanupConfirm").mockResolvedValue(view({ status: "CLEANING" }));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    const go = within(dialog).getByRole("button", { name: "Remove from edge-box" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    expect(within(dialog).getByText(/removes the 2 items listed/)).toBeTruthy();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "edge-box" } });
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(confirm).toHaveBeenCalledWith("c1", { confirm: "edge-box", listHash: HASH }));
  });

  it("while the removal call runs the Remove button shows progress and a toast says when the server is clean", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view());
    let finish: (v: CleanupView) => void = () => undefined;
    vi.spyOn(api, "coolifyCleanupConfirm").mockImplementation(() => new Promise((r) => { finish = r; }));
    const toasts: string[] = [];
    const off = subscribeToast((x) => toasts.push(x.message));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "edge-box" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from edge-box" }));
    const busy = await screen.findByRole("button", { name: "Removing…" });
    expect(busy.getAttribute("aria-busy")).toBe("true");
    finish(view({ status: "CLEANED" }));
    await waitFor(() => expect(toasts).toContain("Coolify leftovers removed from edge-box."));
    off();
  });

  it("a cleaned server folds away what was checked and removed; before that everything is open", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view({ status: "CLEANED" }));
    show();
    const details = (await screen.findByTestId("cleanup-details")) as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector("ul")).toBeTruthy();
    expect(details.querySelector('[data-testid="coolify-retire"]')).toBeNull();
    // what is still on the server, and the warning about Coolify's own delete, stay in view
    expect(details.textContent).not.toContain("/data/coolify/backups");
    expect(screen.getByText("/data/coolify/backups")).toBeTruthy();
    expect(screen.getByText(/Tugra runs on/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
    cleanup();
    qc.clear();
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view());
    show();
    await screen.findByRole("button", { name: "Remove" });
    expect(screen.queryByTestId("cleanup-details")).toBeNull();
  });

  it("cancelling the dialog sends nothing", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view());
    const confirm = vi.spyOn(api, "coolifyCleanupConfirm").mockResolvedValue(view());
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(confirm).not.toHaveBeenCalled();
  });

  it("a list that changed is explained, in words, not as a raw code", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view());
    vi.spyOn(api, "coolifyCleanupConfirm").mockRejectedValue(new ApiError(409, "the list changed", "list_changed"));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "edge-box" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from edge-box" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The list changed. Look at it again.");
  });

  it("shows each removal's result and a failure in words", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(
      view({ status: "FAILED", failureCode: "partial", results: [{ kind: "container", name: "coolify-proxy", code: "ok" }, { kind: "network", name: "coolify", code: "in_use" }] }),
    );
    show();
    await screen.findByText("Removed");
    expect(screen.getByText("Still in use")).toBeTruthy();
    expect(screen.getByText("Some of it could not be removed. Look at the list.")).toBeTruthy();
  });

  it("a check stored as failed only because no Coolify read knows the server is not shown as Failed", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view({ status: "FAILED", failureCode: "no_coolify_link", completeness: [], remnants: [], listHash: null, complete: false }));
    show();
    const note = await screen.findByTestId("cleanup-needs-read");
    expect(note.textContent).toContain("Read the Coolify first: no stored read knows this server.");
    expect(within(note).getByRole("link", { name: "Read this Coolify" }).getAttribute("href")).toBe("/import/coolify-host");
    expect(screen.getByText("Read the Coolify first")).toBeTruthy(); // the badge
    expect(screen.queryByText("Failed")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("the read link names the Coolify host when the move-off status knows it", async () => {
    vi.spyOn(api, "coolifyMoveStatus").mockResolvedValue({ teamId: "t1", hub: { serverId: "hub1", teamId: "t1", name: "Coolify host", readAt: new Date().toISOString() }, servers: [{ serverId: "s1", name: "edge-box", agentOnline: true, coolify: true, isCoolifyHub: false, takeover: "none", cleanup: "none", stage: "takeover" }], campaigns: [], projectMoves: {}, steps: [] } as never);
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view({ status: "FAILED", failureCode: "no_coolify_link", completeness: [], remnants: [], listHash: null, complete: false }));
    show({ teamId: "t1" });
    const note = await screen.findByTestId("cleanup-needs-read");
    expect(within(note).getByRole("link", { name: "Read this Coolify" }).getAttribute("href")).toBe("/import/coolify-host?server=hub1");
  });

  it("a check refused with no_coolify_link answers with the read, not a red error", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null);
    vi.spyOn(api, "coolifyCleanupCheck").mockRejectedValue(new ApiError(409, "x", "no_coolify_link"));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Check this server" }));
    const note = await screen.findByTestId("cleanup-needs-read");
    expect(within(note).getByRole("link", { name: "Read this Coolify" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a server that runs Coolify itself is refused with a plain line", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null);
    vi.spyOn(api, "coolifyCleanupCheck").mockRejectedValue(new ApiError(409, "x", "control_plane"));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Check this server" }));
    expect((await screen.findByRole("alert")).textContent).toBe("This server runs Coolify itself. It is retired separately.");
  });
});

describe("what the hub would refuse is said before the check", () => {
  const status = (over: Record<string, unknown> = {}) =>
    ({ teamId: "t1", hub: { serverId: "hub1", teamId: "t1", name: "Coolify host", readAt: new Date().toISOString() }, servers: [{ serverId: "s1", name: "edge-box", agentOnline: true, coolify: true, isCoolifyHub: false, takeover: "none", cleanup: "none", stage: "takeover" }], campaigns: [], projectMoves: {}, steps: [], ...over }) as never;
  const checkBtn = () => screen.getByRole("button", { name: /Check/ }) as HTMLButtonElement;

  it("the Coolify host itself is retired separately: no check is offered", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null as never);
    vi.spyOn(api, "coolifyMoveStatus").mockResolvedValue(status({ servers: [{ serverId: "s1", name: "edge-box", agentOnline: true, coolify: true, isCoolifyHub: true, takeover: "none", cleanup: "none", stage: "hub" }] }));
    show({ teamId: "t1" });
    expect((await screen.findByTestId("cleanup-guard")).textContent).toContain("runs Coolify itself");
    expect(checkBtn().disabled).toBe(true);
  });

  it("a server no Coolify read knows points at the move-off page", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null as never);
    vi.spyOn(api, "coolifyMoveStatus").mockResolvedValue(status({ servers: [{ serverId: "s1", name: "edge-box", agentOnline: true, coolify: false, isCoolifyHub: false, takeover: "none", cleanup: "none", stage: "not_coolify" }] }));
    // the card is there because the scan sees Coolify's containers; no read knows the server yet
    vi.spyOn(api, "getServerScan").mockResolvedValue({ report: { containers: [{ name: "web-abc", managedBy: "coolify" }] } } as never);
    show({ teamId: "t1" });
    const note = await screen.findByTestId("cleanup-guard");
    expect(within(note).getByRole("link", { name: "Open Move off Coolify" }).getAttribute("href")).toBe("/import/move-off-coolify");
    expect(checkBtn().disabled).toBe(true);
  });

  it("an old read must be taken again, with the link to the Coolify host", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null as never);
    vi.spyOn(api, "coolifyMoveStatus").mockResolvedValue(status({ hub: { serverId: "hub1", teamId: "t1", name: "Coolify host", readAt: "2020-01-01T00:00:00Z" } }));
    show({ teamId: "t1" });
    const note = await screen.findByTestId("cleanup-guard");
    expect(note.textContent).toContain("too old");
    expect(within(note).getByRole("link", { name: "Read the Coolify again" }).getAttribute("href")).toBe("/import/coolify-host?server=hub1");
  });

  it("a recent read of a known server leaves the check open", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(null as never);
    const m = vi.spyOn(api, "coolifyMoveStatus").mockResolvedValue(status());
    show({ teamId: "t1" });
    await waitFor(() => expect(m).toHaveBeenCalled());
    // the card is drawn once the status has said Coolify runs something here
    await screen.findByRole("button", { name: /Check/ });
    expect(screen.queryByTestId("cleanup-guard")).toBeNull();
    expect(checkBtn().disabled).toBe(false);
  });

  it("a missing notification channel can be left out on purpose: the check runs again with it waived", async () => {
    const row = { kind: "notification", coolify: 2, tugra: 1, missing: ["email"] };
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view({ status: "INCOMPLETE", completeness: [row as never], complete: false }));
    const check = vi.spyOn(api, "coolifyCleanupCheck").mockResolvedValue(view({ completeness: [{ ...row, tugra: 2, missing: [], waived: ["email"] } as never] }));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Leave out on purpose" }));
    await waitFor(() => expect(check).toHaveBeenCalledWith("s1", ["notification:email"]));
    expect(await screen.findByText("Left out on purpose: email")).toBeTruthy();
  });

  it("a service kept for its Docker socket is shown as kept, not missing", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view({ completeness: [{ kind: "service", coolify: 0, tugra: 0, missing: [], socketKept: ["beszel-agent"] } as never] }));
    show();
    expect(await screen.findByText("Tugra does not take over the Docker socket; the container keeps running as is: beszel-agent")).toBeTruthy();
  });
});

describe("CoolifyCleanupCard: the last Coolify folders", () => {
  it("after a cleanup, archives and removes them only with a destination and the typed server name", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view({ status: "CLEANED" }));
    // another team's destination comes first and must not be picked: the hub would refuse it
    vi.spyOn(api, "listDestinations").mockResolvedValue([{ id: "d0", name: "theirs", type: "S3", teamId: "t2", encryptionEnabled: true }, { id: "d1", name: "offsite", type: "S3", teamId: "t1", encryptionEnabled: true }] as never);
    vi.spyOn(api, "coolifyMoveStatus").mockResolvedValue({ teamId: "t1", hub: null, servers: [], campaigns: [], projectMoves: {}, steps: [] } as never);
    vi.spyOn(api, "getServerScan").mockResolvedValue({ report: { containers: [] } } as never);
    const run = vi.spyOn(api, "coolifyCleanupLeftovers").mockResolvedValue(view({ status: "CLEANING" }));
    show({ teamId: "t1" });
    const box = await screen.findByTestId("coolify-leftovers");
    const button = within(box).getByRole("button", { name: "Archive and remove" }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog");
    expect(run).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "edge-box" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Archive and remove" }));
    await waitFor(() => expect(run).toHaveBeenCalledWith("c1", { confirm: "edge-box", destinationId: "d1" }));
  });

  it("still offers them after a later check that found nothing else to remove, and names every archive", async () => {
    const kept = view().remnants.filter((r) => r.keep);
    const results = ["one", "two"].map((n) => ({ kind: "directory" as const, name: `/data/coolify/${n}`, code: "ok" as const, archive: `b/${n}.tar.gz.gpg` }));
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view({ remnants: kept, results }));
    vi.spyOn(api, "listDestinations").mockResolvedValue([]);
    vi.spyOn(api, "getServerScan").mockResolvedValue({ report: { containers: [] } } as never);
    show({ teamId: "t1" });
    const box = await screen.findByTestId("coolify-leftovers");
    expect(within(box).getByText(/one\.tar\.gz\.gpg/)).toBeTruthy();
    expect(within(box).getByText(/two\.tar\.gz\.gpg/)).toBeTruthy();
  });

  it("shows a moving bar while a cleanup runs, and none once it is through", async () => {
    vi.spyOn(api, "coolifyCleanupLatest").mockResolvedValue(view({ status: "CLEANING", confirmedAt: new Date().toISOString() }));
    show();
    expect((await screen.findByRole("progressbar", { name: "Removing…" })).getAttribute("aria-valuenow")).toBeNull();
  });
});
