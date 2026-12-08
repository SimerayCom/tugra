import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { APP_MOVE_ACKS, APP_MOVE_ACK_BLOCKERS, type ProjectMoveView } from "@tugra/shared";
import en from "../i18n/locales/en";
import { MOVE_ACKS } from "../lib/project-server-move";
import { I18nProvider } from "../i18n/provider";
import { api, ApiError, type ProjectMovePreviewView } from "../lib/api";
import type { ServerView } from "../lib/types";
import { ConfirmProvider } from "./confirm";
import { ProjectMovePanel } from "./project-move-panel";

afterEach(cleanup);

const servers = [
  { id: "s1", name: "old-box", teamId: "t1", status: "ONLINE" },
  { id: "s2", name: "new-box", teamId: "t1", status: "ONLINE" },
  { id: "s3", name: "down-box", teamId: "t1", status: "OFFLINE" },
] as unknown as ServerView[];

const PREVIEW: ProjectMovePreviewView = {
  projectName: "Acme",
  sourceServerId: "s1",
  targetServerId: "s2",
  items: [
    { kind: "database", refId: "d1", name: "main-db", configOnly: false },
    { kind: "application", refId: "a1", name: "web", configOnly: false },
  ],
  blockers: [],
  warnings: [{ code: "app_redeploy_after_relink", ref: "web" }],
};

const move = (over: Partial<ProjectMoveView> = {}): ProjectMoveView => ({
  id: "m1", projectId: "p1", sourceServerId: "s1", targetServerId: "s2", phase: "MOVING",
  items: [
    { kind: "database", refId: "d1", name: "main-db", childId: "c", phase: "moved", tempAddress: null },
    { kind: "application", refId: "a1", name: "web", childId: "mv", phase: "moving", tempAddress: null },
  ],
  retainDays: 7, archiveUntil: null, failureCode: null, report: null, createdAt: "2026-11-26T00:00:00Z", finishedAt: null, ...over,
});

let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.restoreAllMocks();
  vi.spyOn(api, "listServers").mockResolvedValue(servers);
  vi.spyOn(api, "projectMoveList").mockResolvedValue([]);
});
const show = () =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ConfirmProvider>
          <ProjectMovePanel projectId="p1" projectName="Acme" teamId="t1" excludeServerNames={["old-box"]} />
        </ConfirmProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
const choose = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Move to another server" }));
  const select = await screen.findByRole("combobox", { name: "Move to" });
  await waitFor(() => expect(within(select).getAllByRole("option").map((o) => o.textContent)).toContain("new-box"));
  fireEvent.change(select, { target: { value: "s2" } });
};

describe("ProjectMovePanel: before a move", () => {
  it("offers only the team's online servers other than the one the project is on", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Move to another server" }));
    const select = await screen.findByRole("combobox", { name: "Move to" });
    await waitFor(() => expect(within(select).getAllByRole("option").map((o) => o.textContent)).toContain("new-box"));
    const names = within(select).getAllByRole("option").map((o) => o.textContent);
    expect(names).not.toContain("old-box");
    expect(names).not.toContain("down-box");
  });

  it("previews what moves and what is worth knowing; nothing starts yet", async () => {
    const preview = vi.spyOn(api, "projectMovePreview").mockResolvedValue(PREVIEW);
    const start = vi.spyOn(api, "projectMoveStart");
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    await screen.findByText("Nothing stops this move.");
    expect(preview).toHaveBeenCalledWith({ projectId: "p1", targetServerId: "s2", acknowledge: {} });
    expect(screen.getByText("main-db")).toBeTruthy();
    expect(screen.getByText("web is redeployed after it is linked to its new database.")).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
  });

  it("a blocker is shown in words and keeps the start disabled", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue({ ...PREVIEW, blockers: [{ code: "db_needs_s3_destination", ref: "main-db" }, { code: "app_preflight_failed", ref: "web", codes: ["target_volume_exists"] }] });
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    await screen.findByText("This cannot start yet");
    expect(screen.getByText("A database needs a backup destination (S3) that both servers can reach.")).toBeTruthy();
    expect(screen.getByText("An app cannot move yet: target_volume_exists")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Start the move" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("starting needs the project's name typed, then sends the choices", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue(PREVIEW);
    const start = vi.spyOn(api, "projectMoveStart").mockResolvedValue({ moveId: "m1", phase: "QUEUED" });
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    await screen.findByText("Nothing stops this move.");
    fireEvent.click(screen.getByRole("checkbox", { name: "Point the DNS records at the new server too" }));
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "14" } });
    fireEvent.click(screen.getByRole("button", { name: "Start the move" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/moves the project to new-box\. The old copy stays for 14 days/)).toBeTruthy();
    const go = within(dialog).getByRole("button", { name: "Start the move" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Acme" } });
    fireEvent.click(go);
    await waitFor(() => expect(start).toHaveBeenCalledWith({ projectId: "p1", targetServerId: "s2", acknowledge: {}, repointDns: true, retainDays: 14, confirmName: "Acme" }));
  });

  it("a start the hub refuses shows the blockers it sent", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue(PREVIEW);
    vi.spyOn(api, "projectMoveStart").mockRejectedValue(new ApiError(409, "x", "preflight_failed", { blockers: [{ code: "agent_offline_target", ref: "s2" }] }));
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    await screen.findByText("Nothing stops this move.");
    fireEvent.click(screen.getByRole("button", { name: "Start the move" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Acme" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Start the move" }));
    await screen.findByText("The agent on the target server is offline.");
  });
});

const needsAck = (ref: string, codes: string[]): ProjectMovePreviewView["blockers"][number] => ({ code: "app_preflight_failed", ref, codes });

describe("ProjectMovePanel: acknowledgements", () => {
  const preview = (over: Partial<ProjectMovePreviewView> = {}): ProjectMovePreviewView => ({ ...PREVIEW, ...over });
  const check = async () => {
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
  };
  const startBtn = () => screen.getByRole("button", { name: "Start the move" }) as HTMLButtonElement;

  it("an app's acceptable consequence is a checkbox with its plain explanation and the apps it concerns, not a dead end; Start waits for it", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue(preview({ blockers: [needsAck("web", ["domain_changes", "host_port_changed"]), needsAck("api", ["domain_changes"])] }));
    show();
    await check();
    const box = await screen.findByRole("checkbox", { name: "I understand the app's domain(s) change or must be pointed at the new server." });
    expect((box as HTMLInputElement).checked).toBe(false);
    expect(screen.getByRole("checkbox", { name: "I accept that the host port changes to a free one on the new server." })).toBeTruthy();
    expect(screen.getByText("The app's generated domain changes with the server address, or your custom domain must be pointed at the new server.")).toBeTruthy();
    expect(screen.getByText("Concerns: web, api")).toBeTruthy();
    expect(screen.getByText("Concerns: web")).toBeTruthy();
    // nothing here is a hard blocker: no "cannot start" list, no raw code, but also no "nothing stops this move" yet
    expect(screen.queryByText("This cannot start yet")).toBeNull();
    expect(screen.queryByText(/An app cannot move yet/)).toBeNull();
    expect(screen.queryByText("Nothing stops this move.")).toBeNull();
    expect(startBtn().disabled).toBe(true);
  });

  it("ticking re-runs the preview with the ticked keys; once nothing else stops it Start is enabled and sends the same keys", async () => {
    const previewApi = vi.spyOn(api, "projectMovePreview")
      .mockResolvedValueOnce(preview({ blockers: [needsAck("web", ["domain_changes", "host_mounts"])] }))
      .mockResolvedValueOnce(preview({ blockers: [needsAck("web", ["host_mounts"])] }))
      .mockResolvedValueOnce(preview({ blockers: [] }));
    const start = vi.spyOn(api, "projectMoveStart").mockResolvedValue({ moveId: "m1", phase: "QUEUED" });
    show();
    await check();
    fireEvent.click(await screen.findByRole("checkbox", { name: "I understand the app's domain(s) change or must be pointed at the new server." }));
    await waitFor(() => expect(previewApi).toHaveBeenLastCalledWith({ projectId: "p1", targetServerId: "s2", acknowledge: { domainChanges: true } }));
    // the hub no longer lists the ticked one: the box stays, ticked; the other still holds Start back
    await waitFor(() => expect((screen.getByRole("checkbox", { name: "I understand the app's domain(s) change or must be pointed at the new server." }) as HTMLInputElement).checked).toBe(true));
    await waitFor(() => expect((screen.getByRole("checkbox", { name: "I understand that data in host bind mounts is NOT copied." }) as HTMLInputElement).disabled).toBe(false));
    expect(startBtn().disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "I understand that data in host bind mounts is NOT copied." }));
    await waitFor(() => expect(previewApi).toHaveBeenLastCalledWith({ projectId: "p1", targetServerId: "s2", acknowledge: { domainChanges: true, hostMounts: true } }));
    await screen.findByText("Nothing stops this move.");
    expect(startBtn().disabled).toBe(false);
    fireEvent.click(startBtn());
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Acme" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Start the move" }));
    await waitFor(() => expect(start).toHaveBeenCalledWith({ projectId: "p1", targetServerId: "s2", acknowledge: { domainChanges: true, hostMounts: true }, repointDns: false, retainDays: 7, confirmName: "Acme" }));
  });

  it("Start stays disabled while the re-check runs", async () => {
    let finish: (v: ProjectMovePreviewView) => void = () => undefined;
    vi.spyOn(api, "projectMovePreview")
      .mockResolvedValueOnce(preview({ blockers: [needsAck("web", ["host_port_changed"])] }))
      .mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    show();
    await check();
    fireEvent.click(await screen.findByRole("checkbox", { name: "I accept that the host port changes to a free one on the new server." }));
    await waitFor(() => expect(startBtn().disabled).toBe(true));
    finish(preview());
    await screen.findByText("Nothing stops this move.");
    expect(startBtn().disabled).toBe(false);
  });

  it("a code that is not an acknowledgement still blocks, next to the checkbox for the one that is", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue(preview({ blockers: [needsAck("web", ["host_mounts", "target_volume_exists"])] }));
    show();
    await check();
    expect(await screen.findByRole("checkbox", { name: "I understand that data in host bind mounts is NOT copied." })).toBeTruthy();
    expect(screen.getByText("An app cannot move yet: target_volume_exists")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "I understand that data in host bind mounts is NOT copied." }));
    await waitFor(() => expect(startBtn().disabled).toBe(true));
  });

  it("unticking brings the consequence back: the hub lists it again and Start is disabled", async () => {
    vi.spyOn(api, "projectMovePreview")
      .mockResolvedValueOnce(preview({ blockers: [needsAck("web", ["cpuset_exceeds"])] }))
      .mockResolvedValueOnce(preview())
      .mockResolvedValueOnce(preview({ blockers: [needsAck("web", ["cpuset_exceeds"])] }));
    show();
    await check();
    const name = "I allow resetting the CPU pinning (the new server has fewer cores).";
    fireEvent.click(await screen.findByRole("checkbox", { name }));
    await waitFor(() => expect(startBtn().disabled).toBe(false));
    fireEvent.click(screen.getByRole("checkbox", { name }));
    await waitFor(() => expect(startBtn().disabled).toBe(true));
    expect((screen.getByRole("checkbox", { name }) as HTMLInputElement).checked).toBe(false);
  });

  it("choosing another server starts over: nothing stays ticked", async () => {
    vi.spyOn(api, "listServers").mockResolvedValue([...servers, { id: "s4", name: "third-box", teamId: "t1", status: "ONLINE" } as unknown as ServerView]);
    const previewApi = vi.spyOn(api, "projectMovePreview").mockResolvedValue(preview({ blockers: [needsAck("web", ["gpus_unavailable"])] }));
    show();
    await check();
    fireEvent.click(await screen.findByRole("checkbox", { name: "I allow dropping the GPU request (the new server is not ready for it)." }));
    await waitFor(() => expect(previewApi).toHaveBeenCalledTimes(2));
    const select = screen.getByRole("combobox", { name: "Move to" });
    await waitFor(() => expect(within(select).getAllByRole("option").map((o) => o.textContent)).toContain("third-box"));
    fireEvent.change(select, { target: { value: "s4" } });
    await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    await waitFor(() => expect(previewApi).toHaveBeenLastCalledWith({ projectId: "p1", targetServerId: "s4", acknowledge: {} }));
  });

  it("a start the hub refuses for a consequence nobody ticked shows it as a checkbox to tick", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue(preview());
    vi.spyOn(api, "projectMoveStart").mockRejectedValue(new ApiError(409, "x", "preflight_failed", { blockers: [needsAck("web", ["external_volume"])] }));
    show();
    await check();
    await screen.findByText("Nothing stops this move.");
    fireEvent.click(startBtn());
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Acme" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Start the move" }));
    expect(await screen.findByRole("checkbox", { name: /external \/ named compose volumes are NOT copied/ })).toBeTruthy();
    expect(startBtn().disabled).toBe(true);
  });

  it("every acknowledgement the hub can ask for has its checkbox line and its explanation in the English files", () => {
    const lookup = (k: string): unknown => k.split(".").reduce<unknown>((n, p) => (n && typeof n === "object" ? (n as Record<string, unknown>)[p] : undefined), en);
    expect(MOVE_ACKS.map((a) => a.ack).sort()).toEqual([...APP_MOVE_ACKS].sort());
    for (const a of MOVE_ACKS) {
      expect(typeof lookup(a.label), a.label).toBe("string");
      expect(typeof lookup(a.text), a.text).toBe("string");
    }
    // each acknowledgeable blocker code maps to exactly one of them
    expect(Object.values(APP_MOVE_ACK_BLOCKERS).every((k) => MOVE_ACKS.some((a) => a.ack === k))).toBe(true);
  });
});

describe("ProjectMovePanel: a move in progress and after it", () => {
  it("shows each item's step and the temporary address; no new move can start; cancel is offered before the cut-over", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ items: [{ kind: "application", refId: "a1", name: "web", childId: "mv", phase: "moved", tempAddress: "web.5-6-7-8.sslip.io" }, { kind: "database", refId: "d1", name: "main-db", childId: null, phase: "copying", tempAddress: null }] })]);
    const cancel = vi.spyOn(api, "projectMoveCancel").mockResolvedValue({ ok: true });
    show();
    await screen.findByText("Moving");
    expect(screen.getByText("Answers at web.5-6-7-8.sslip.io until DNS changes")).toBeTruthy();
    expect(screen.getByText("Copying data")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Move to another server" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel the move" }));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith("m1"));
  });

  it("opening the move says the team's servers are loading until they arrive", async () => {
    let finish: (s: ServerView[]) => void = () => undefined;
    vi.spyOn(api, "listServers").mockImplementation(() => new Promise((r) => { finish = r; }));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Move to another server" }));
    await screen.findByText("Loading the servers of this team…");
    finish(servers);
    await waitFor(() => expect(screen.queryByText("Loading the servers of this team…")).toBeNull());
  });

  it("while the cancel call runs the button shows progress and cannot be pressed again", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move()]);
    let finish: (v: { ok: true }) => void = () => undefined;
    const cancel = vi.spyOn(api, "projectMoveCancel").mockImplementation(() => new Promise((r) => { finish = r; }));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel the move" }));
    const busy = await waitFor(() => {
      const b = screen.getByRole("button", { name: "Cancel the move" });
      expect(b.getAttribute("aria-busy")).toBe("true");
      return b as HTMLButtonElement;
    });
    expect(busy.disabled).toBe(true);
    fireEvent.click(busy);
    expect(cancel).toHaveBeenCalledTimes(1);
    finish({ ok: true as const });
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel the move" }).getAttribute("aria-busy")).toBeNull());
  });

  it("no cancel once verifying", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "VERIFYING" })]);
    show();
    await screen.findByText("Verifying");
    expect(screen.queryByRole("button", { name: "Cancel the move" })).toBeNull();
  });

  it("a finished move shows the report, the DNS step, the safety date, and removing the old copy asks first", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([
      move({
        phase: "COMPLETED",
        archiveUntil: "2026-12-03T00:00:00Z",
        report: {
          checks: [{ code: "app_running", itemRef: "a1", name: "web", ok: true }, { code: "db_restored", itemRef: "d1", name: "main-db", ok: true }],
          dns: [{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: false }],
          warnings: ["pitr_not_carried:main-db"],
        },
      }),
    ]);
    const purge = vi.spyOn(api, "projectMovePurge").mockResolvedValue({ removed: 1, kept: 0 });
    show();
    await screen.findByText("Done");
    expect(screen.getByText("The app is running on the new server")).toBeTruthy();
    expect(screen.getByText("The data was restored")).toBeTruthy();
    expect(screen.getByText("Point web.example.com at 5.6.7.8")).toBeTruthy();
    expect(screen.getByText("main-db: point-in-time recovery is not carried to the new database.")).toBeTruthy();
    expect(screen.getByText(/The old copy is kept until/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove the old copy now" }));
    const dialog = await screen.findByRole("dialog");
    expect(purge).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove the old copy now" }));
    await waitFor(() => expect(purge).toHaveBeenCalledWith("m1"));
    await screen.findByText("Removed 1, kept 0");
  });

  it("a failed move says why, in words, and a failed check is flagged", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "FAILED", failureCode: "verify_failed", report: { checks: [{ code: "app_running", itemRef: "a1", name: "web", ok: false }], dns: [], warnings: [] } })]);
    show();
    expect((await screen.findByRole("alert")).textContent).toBe("The move finished but the check found a problem. See the report.");
    expect(screen.getByText("!")).toBeTruthy();
    // a finished move can be followed by a new one
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("a failed move that changed something offers to undo it; the project's name is typed first; the call carries it", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "FAILED", failureCode: "partial_move", rollbackAvailable: true })]);
    const rollback = vi.spyOn(api, "projectMoveRollback").mockResolvedValue({ moveId: "m1", phase: "ROLLING_BACK" });
    show();
    expect((await screen.findByRole("alert")).textContent).toBe("Some items moved and some did not. Nothing was undone for you.");
    fireEvent.click(screen.getByRole("button", { name: "Undo this move" }));
    const dialog = await screen.findByRole("dialog");
    expect(rollback).not.toHaveBeenCalled();
    const go = within(dialog).getByRole("button", { name: "Undo this move" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/Acme/), { target: { value: "Acme" } });
    fireEvent.click(go);
    await waitFor(() => expect(rollback).toHaveBeenCalledWith("m1", "Acme"));
  });

  it("no undo for a failed move that changed nothing, for a running or finished move, or while it is already rolling back", async () => {
    for (const m of [move({ phase: "FAILED", failureCode: "agent_offline", rollbackAvailable: false }), move({ phase: "MOVING", rollbackAvailable: true }), move({ phase: "COMPLETED", archiveUntil: null, rollbackAvailable: true }), move({ phase: "ROLLING_BACK" })]) {
      vi.spyOn(api, "projectMoveList").mockResolvedValue([m]);
      show();
      await screen.findByTestId("project-move-progress");
      expect(screen.queryByRole("button", { name: "Undo this move" })).toBeNull();
      cleanup();
    }
  });

  it("a refused undo says why in words", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "FAILED", failureCode: "partial_move", rollbackAvailable: true })]);
    vi.spyOn(api, "projectMoveRollback").mockRejectedValue(new ApiError(409, "child_move_active", "child_move_active"));
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Undo this move" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(/Acme/), { target: { value: "Acme" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Undo this move" }));
    expect(await screen.findByText("An app move of this project is still running. Wait for it to finish.")).toBeTruthy();
  });

  it("the undone move says so in words", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "ROLLED_BACK", failureCode: "rolled_back_by_owner" })]);
    show();
    expect((await screen.findByRole("alert")).textContent).toBe("You undid this move. The apps are back on the old server.");
  });
});

describe("ProjectMovePanel: entry point", () => {
  it("says there is no move yet in one line, without the old Coolify checklist link", async () => {
    show();
    expect((await screen.findByTestId("project-move-none")).textContent).toBe("No move yet. Nothing changes until you start one.");
    expect(screen.queryByText(/Move off Coolify, step C/)).toBeNull();
  });

  it("asks to leave DNS alone while moving, and to repoint it only once the move is verified", async () => {
    const report = { checks: [], dns: [{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: false }], warnings: [] };
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "VERIFYING", report })]);
    show();
    await screen.findByTestId("project-move-dns-wait");
    expect(screen.queryByTestId("project-move-dns-now")).toBeNull();
    cleanup();
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "COMPLETED", report })]);
    show();
    expect((await screen.findByTestId("project-move-dns-now")).textContent).toContain("Now repoint DNS");
    expect(screen.queryByTestId("project-move-dns-wait")).toBeNull();
  });

  it("the DNS list is actionable: per name the records (type, name, old and new value), the proxied flag, one copy button, and the facts proven", async () => {
    const T = "2026-12-12T10:00:00.000Z";
    const rec = { type: "A" as const, name: "web.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: true, ttl: 1 };
    const stale = { type: "AAAA" as const, name: "web.example.com", oldValue: "2001:db8::1", newValue: null, proxied: null, ttl: null };
    const report = {
      checks: [],
      warnings: [],
      dns: [
        { hostname: "web.example.com", targetIp: "5.6.7.8", repointed: false, outcome: "manual" as const, reason: "no_provider" as const, records: [rec, stale], early: true },
        { hostname: "api.example.com", targetIp: "5.6.7.8", repointed: true, outcome: "repointed" as const, records: [{ ...rec, name: "api.example.com" }],
          temp: { address: "5.6.7.8", status: 502, baselineStatus: 200, verdict: "differs" as const, code: "status", checkedAt: T },
          cert: { state: "pending" as const, reason: "challenge_blocked" as const, attempts: 2, attemptTimes: [T], nextAttemptAt: T, lastCheckedAt: T, probe: { status: 403 } } },
      ],
    };
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "COMPLETED", report })]);
    show();
    const steps = await screen.findAllByTestId("project-move-dns-step");
    expect(steps).toHaveLength(2);
    const first = within(steps[0]);
    expect(first.getByText("Change it yourself")).toBeTruthy();
    expect(first.getByText("No DNS provider is connected for this name.")).toBeTruthy();
    expect(first.getByText("This name already pointed at the new server before the move finished.")).toBeTruthy();
    expect(first.getAllByTestId("project-move-dns-record").map((r) => r.textContent)).toEqual(["A web.example.com: 1.2.3.4 to 5.6.7.8proxiedTTL auto", "AAAA web.example.com: remove 2001:db8::1"]);
    const second = within(steps[1]);
    expect(second.getByTestId("project-move-dns-temp").textContent).toContain("Status 502 (before the move: 200)");
    expect(second.getByTestId("project-move-dns-temp").textContent).toContain("Different from before the move");
    expect(second.getByTestId("project-move-dns-cert").textContent).toContain("blocked");
    expect(second.getByTestId("project-move-dns-cert").textContent).toContain("The check address answered 403");
    expect(second.getByTestId("project-move-dns-cert").textContent).toContain("Asked 2 times");
    // one copy button, for the names that need action only
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    fireEvent.click(within(screen.getByTestId("project-move-dns-copy")).getByRole("button", { name: "Copy the records" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("A web.example.com 1.2.3.4 -> 5.6.7.8\nAAAA web.example.com 2001:db8::1 -> remove"));
  });

  it("a move that ended badly says which names still point at the new server, with the records to put back", async () => {
    const rec = { type: "A" as const, name: "web.example.com", oldValue: "5.6.7.8", newValue: "1.2.3.4", proxied: false, ttl: 300 };
    const report = { checks: [], warnings: [], dns: [{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: false, outcome: "points_at_target" as const, records: [rec], early: true }] };
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "ROLLED_BACK", failureCode: "app_move_rolled_back", report })]);
    show();
    expect((await screen.findByTestId("project-move-dns-back")).textContent).toContain("These names still point at the new server");
    expect(screen.getByText("Still points at the new server")).toBeTruthy();
    expect(screen.getByTestId("project-move-dns-record").textContent).toContain("A web.example.com: 5.6.7.8 to 1.2.3.4");
    expect(screen.queryByTestId("project-move-dns-now")).toBeNull();
  });

  it("item 4/8: a name left for review is explained, shows what was seen, and is NOT in the clipboard; action required shows with the DNS list while the move is completed", async () => {
    const rec = { type: "A" as const, name: "web.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: null, ttl: null };
    const report = {
      checks: [{ code: "dns_repointed" as const, itemRef: "a1", name: "api.example.com", ok: false, advisory: true }],
      warnings: [],
      actionRequired: true,
      dns: [
        { hostname: "web.example.com", targetIp: "5.6.7.8", repointed: false, outcome: "manual" as const, reason: "no_provider" as const, records: [rec] },
        { hostname: "shop.example.com", targetIp: "5.6.7.8", repointed: false, outcome: "review" as const, reason: "points_elsewhere" as const, records: [], observed: ["9.9.9.9"] },
        { hostname: "bare.example.com", targetIp: "5.6.7.8", repointed: false, outcome: "review" as const, reason: "alias" as const, records: [] },
        { hostname: "api.example.com", targetIp: "5.6.7.8", repointed: false, outcome: "failed" as const, reason: "provider_error" as const, records: [] },
      ],
    };
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "COMPLETED", report })]);
    show();
    expect((await screen.findByTestId("project-move-action-required")).textContent).toContain("Action required: DNS");
    expect(screen.queryByTestId("project-move-dns-now")).toBeNull();
    const steps = screen.getAllByTestId("project-move-dns-step");
    expect(steps).toHaveLength(4);
    expect(within(steps[1]).getByText("Seen: 9.9.9.9")).toBeTruthy();
    expect(within(steps[1]).getByText(/points somewhere other than your old server|somewhere other than your old server/)).toBeTruthy();
    expect(within(steps[2]).getByText(/other half of a www and root pair/)).toBeTruthy();
    expect(within(steps[1]).queryAllByTestId("project-move-dns-record")).toHaveLength(0);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    fireEvent.click(within(screen.getByTestId("project-move-dns-copy")).getByRole("button", { name: "Copy the records" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("A web.example.com 1.2.3.4 -> 5.6.7.8"));
  });

  it("item 8: after an undo the names say they point back at the old server", async () => {
    const rec = { type: "A" as const, name: "web.example.com", oldValue: "5.6.7.8", newValue: "1.2.3.4", proxied: null, ttl: null };
    const report = { checks: [], warnings: [], dns: [{ hostname: "web.example.com", targetIp: "1.2.3.4", repointed: false, outcome: "manual" as const, direction: "reverse" as const, records: [rec] }] };
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "ROLLED_BACK", report })]);
    show();
    const step = await screen.findByTestId("project-move-dns-step");
    expect(within(step).getByText("Points the name back at the old server")).toBeTruthy();
    expect(within(step).getByTestId("project-move-dns-record").textContent).toContain("A web.example.com: 5.6.7.8 to 1.2.3.4");
  });

  it("a report written before names were followed still reads as before", async () => {
    const report = { checks: [], dns: [{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: true }], warnings: [] };
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "COMPLETED", report })]);
    show();
    expect(await screen.findByText("web.example.com was pointed at 5.6.7.8")).toBeTruthy();
    expect(screen.queryByTestId("project-move-dns-copy")).toBeNull();
  });

  it("after a failed move the start form stays closed behind one Try again", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "ROLLED_BACK", failureCode: "prebuild_failed" })]);
    show();
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.queryByRole("button", { name: "Start the move" })).toBeNull();
    fireEvent.click(again);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("a rolled-back move names what failed and never shows an item as still copying", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([
      move({
        phase: "ROLLED_BACK",
        failureCode: "db_restore_failed",
        failureDetail: { app: "tgzen-redis", detail: "restore: exec: WaitDelay expired" },
        items: [{ kind: "database", refId: "d1", name: "tgzen-redis", childId: null, phase: "rolled_back", tempAddress: null }],
      }),
    ]);
    show();
    expect(await screen.findByText("tgzen-redis: restore: exec: WaitDelay expired")).toBeTruthy();
    expect(screen.getByText("Put back")).toBeTruthy();
    expect(screen.queryByText("Copying data")).toBeNull();
  });

  it("does not say there is no move once one exists", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "COMPLETED", finishedAt: "2026-11-26T01:00:00Z" })]);
    show();
    await screen.findByTestId("project-move-progress");
    expect(screen.queryByTestId("project-move-none")).toBeNull();
  });
});
