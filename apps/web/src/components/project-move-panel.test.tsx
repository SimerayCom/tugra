import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { APP_MOVE_ACKS, APP_MOVE_ACK_BLOCKERS, PROJECT_MOVE_ACKS, PROJECT_MOVE_ACK_BLOCKERS, type ProjectMoveView } from "@tugra/shared";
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

  it("the findings behind an app's blocker are shown one by one with their own numbers and names", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue({
      ...PREVIEW,
      blockers: [
        { code: "app_preflight_failed", ref: "web", codes: ["previews_exist", "no_tool"], items: [{ code: "previews_exist", details: { prs: [4, 9], count: 2 } }, { code: "no_tool", details: { server: "new-box", side: "target", tools: ["gunzip", "awk"] } }] },
        { code: "host_check_failed", ref: "new-box", items: [{ code: "docker_too_old", details: { server: "new-box", version: "19.3.0", minVersion: "20.10.0" } }] },
        { code: "target_disk_insufficient", ref: "new-box", details: { needBytes: 12 * 1024 ** 3, freeBytes: 512 * 1024 ** 2, area: "docker" } },
      ],
    });
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    await screen.findByText("This cannot start yet");
    expect(screen.getByText(/has 2 preview deployments \(pull requests 4, 9\)/)).toBeTruthy();
    expect(screen.getByText("new-box is missing tools the move needs: gunzip, awk. Install them on that server.")).toBeTruthy();
    expect(screen.getByText("Docker on new-box is 19.3.0; a move needs 20.10.0 or newer.")).toBeTruthy();
    expect(screen.getByText("The target does not have enough free disk for the whole project: it needs 12 GiB and 512 MiB is free.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Start the move" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("a swarm service and an image that is built again are said in the preview, not hidden", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue({
      ...PREVIEW,
      warnings: [
        { code: "swarm_service_not_moved", ref: "svc" },
        { code: "app_notice", ref: "web", items: [{ code: "image_will_be_built", details: { reason: "not_running", commit: "abc1234" } }] },
      ],
    });
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    await screen.findByText("Nothing stops this move.");
    expect(screen.getByText("svc is a swarm service: its cluster decides where it runs, so it is not moved and stays where it is.")).toBeTruthy();
    expect(screen.getByText("web: No container of the app is running, so the new server builds it from the repository (commit abc1234).")).toBeTruthy();
  });

  it("an extension the new image lacks is a blocker that names the database and the extension", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue({ ...PREVIEW, blockers: [{ code: "db_extension_unavailable", ref: "main-db", codes: ["vector", "postgis"] }], warnings: [{ code: "db_extensions_unverified", ref: "other-db" }] });
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    await screen.findByText("This cannot start yet");
    expect(screen.getByText(/does not ship every extension it uses: vector, postgis/)).toBeTruthy();
    expect(screen.getByText(/other-db: its extensions could not be checked/)).toBeTruthy();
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
    const box = await screen.findByRole("checkbox", { name: "I understand the app's domains change or must be pointed at the new server." });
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
    fireEvent.click(await screen.findByRole("checkbox", { name: "I understand the app's domains change or must be pointed at the new server." }));
    await waitFor(() => expect(previewApi).toHaveBeenLastCalledWith({ projectId: "p1", targetServerId: "s2", acknowledge: { domainChanges: true } }));
    // the hub no longer lists the ticked one: the box stays, ticked; the other still holds Start back
    await waitFor(() => expect((screen.getByRole("checkbox", { name: "I understand the app's domains change or must be pointed at the new server." }) as HTMLInputElement).checked).toBe(true));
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
    expect(await screen.findByRole("checkbox", { name: /external \/ named compose volumes and volumes named in the Docker options are NOT copied/ })).toBeTruthy();
    expect(startBtn().disabled).toBe(true);
  });

  it("a MongoDB replica set asks for its own OK; ticking it re-checks with the acknowledgement and the warning that stays says what happens", async () => {
    const previewApi = vi.spyOn(api, "projectMovePreview")
      .mockResolvedValueOnce(preview({ blockers: [{ code: "db_replica_set", ref: "shop-mongo" }] }))
      .mockResolvedValue(preview({ warnings: [{ code: "db_replica_set_single_node", ref: "shop-mongo" }] }));
    show();
    await check();
    const box = await screen.findByRole("checkbox", { name: "I understand the MongoDB replica set becomes a single node on the new server." });
    expect(screen.getByText("Concerns: shop-mongo")).toBeTruthy();
    expect(screen.queryByText("Nothing stops this move.")).toBeNull();
    fireEvent.click(box);
    await waitFor(() => expect(previewApi).toHaveBeenLastCalledWith({ projectId: "p1", targetServerId: "s2", acknowledge: { mongoReplicaSet: true } }));
    expect(await screen.findByText("shop-mongo is a replica set and becomes a single node on the new server: its member list and set name are not carried.")).toBeTruthy();
  });

  it("a copy that would run an older server than the source stops the move, with no box to tick", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue(preview({ blockers: [{ code: "db_version_downgrade", ref: "shop-mongo" }] }));
    show();
    await check();
    expect(await screen.findByText(/The copy would run an older server than the one that made the data/)).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /I understand|I allow/ })).toBeNull();
    expect(startBtn().disabled).toBe(true);
  });

  it("every acknowledgement the hub can ask for has its checkbox line and its explanation in the English files", () => {
    const lookup = (k: string): unknown => k.split(".").reduce<unknown>((n, p) => (n && typeof n === "object" ? (n as Record<string, unknown>)[p] : undefined), en);
    expect(MOVE_ACKS.map((a) => a.ack).sort()).toEqual([...APP_MOVE_ACKS, ...PROJECT_MOVE_ACKS].sort());
    for (const a of MOVE_ACKS) {
      expect(typeof lookup(a.label), a.label).toBe("string");
      expect(typeof lookup(a.text), a.text).toBe("string");
    }
    // each acknowledgeable blocker code maps to exactly one of them
    expect([...Object.values(APP_MOVE_ACK_BLOCKERS), ...Object.values(PROJECT_MOVE_ACK_BLOCKERS)].every((k) => MOVE_ACKS.some((a) => a.ack === k))).toBe(true);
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

  it("a database being dumped or restored shows the bytes moved so far, as bytes (never a percentage), and nothing when the server cannot count", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([
      move({
        items: [
          { kind: "database", refId: "d1", name: "main-db", childId: null, phase: "backing_up", tempAddress: null, bytes: { stage: "backup", done: 2.5 * 1024 ** 3 } },
          { kind: "database", refId: "d2", name: "cache-db", childId: null, phase: "restoring", tempAddress: null, bytes: { stage: "restore", done: 3 * 1024 ** 2 } },
          { kind: "database", refId: "d3", name: "other-db", childId: null, phase: "backing_up", tempAddress: null },
        ],
      }),
    ]);
    show();
    await screen.findByText("Moving");
    expect(screen.getByText("Backed up so far: 2.5 GB")).toBeTruthy();
    expect(screen.getByText("Restored so far: 3 MB")).toBeTruthy();
    expect(screen.queryByText(/%/)).toBeNull();
    expect(screen.getAllByText(/so far/)).toHaveLength(2);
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
    expect(screen.getByText("main-db: point-in-time recovery is switched on again for the new database after the data is restored, with a fresh base backup. The report says if it could not be.")).toBeTruthy();
    expect(screen.getByText(/The old copy is kept until/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove the old copy now" }));
    const dialog = await screen.findByRole("dialog");
    expect(purge).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove the old copy now" }));
    await waitFor(() => expect(purge).toHaveBeenCalledWith("m1"));
    await screen.findByText("Removed 1, kept 0");
  });

  it("thanks once under a move that finished well on a Community instance", async () => {
    localStorage.clear();
    vi.spyOn(api, "getInstanceStatus").mockResolvedValue({ edition: "community" } as Awaited<ReturnType<typeof api.getInstanceStatus>>);
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "COMPLETED" })]);
    show();
    expect(await screen.findByTestId("sponsor-thanks")).toBeTruthy();
    localStorage.clear();
  });

  it("the report says what the copy of a database was compared with: exact counts, estimates (labelled), accounts, rewritten definers", async () => {
    const base = { objects: 5, exactObjects: 5, estimatedObjects: 0, rows: 1234, schemaChecked: true, usersChecked: true, users: 3, definersRewritten: 0 };
    const report = (c: typeof base) => ({
      checks: [
        { code: "db_counts_match" as const, itemRef: "d1", name: "main-db", ok: true, consistency: c },
        { code: "db_schema_match" as const, itemRef: "d1", name: "main-db", ok: true, consistency: c },
        { code: "db_users_match" as const, itemRef: "d1", name: "main-db", ok: true, consistency: c },
      ],
      dns: [],
      warnings: [],
    });
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "COMPLETED", report: report({ ...base, definersRewritten: 2 }) })]);
    show();
    await screen.findByText("Done");
    expect(screen.getByText("The copy holds the same rows")).toBeTruthy();
    expect(screen.getByText("The copy has the same tables, columns, indexes, views and routines")).toBeTruthy();
    expect(screen.getByText("The copy has the same accounts and grants")).toBeTruthy();
    expect(screen.getByText("5 compared, 1234 rows counted one by one")).toBeTruthy();
    expect(screen.getByText("3 accounts")).toBeTruthy();
    expect(screen.getByText("2 objects were defined by an account the new server does not have: they now belong to its administrator.")).toBeTruthy();
    cleanup();
    qc.clear();
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "COMPLETED", report: report({ ...base, exactObjects: 3, estimatedObjects: 2, rows: 40 }) })]);
    show();
    await screen.findByText("Done");
    expect(screen.getByText("5 compared: 3 counted one by one (40 rows), 2 large ones by estimate (estimated)")).toBeTruthy();
    cleanup();
    qc.clear();
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "COMPLETED", report: report({ ...base, exactObjects: 0, estimatedObjects: 5, rows: 0 }) })]);
    show();
    await screen.findByText("Done");
    expect(screen.getByText("5 compared by estimate (estimated)")).toBeTruthy();
  });

  it("row R1: a Redis copy's report names the keys each logical database held; a published port with writers is said with its number", async () => {
    const c = { objects: 3, exactObjects: 3, estimatedObjects: 0, rows: 7, schemaChecked: false, usersChecked: true, users: 1, definersRewritten: 0, keyspaces: [{ db: 0, keys: 2 }, { db: 3, keys: 1 }, { db: 7, keys: 4 }] };
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "COMPLETED", report: { checks: [{ code: "db_counts_match" as const, itemRef: "d1", name: "cache", ok: true, consistency: c }], dns: [], warnings: ["db_published_port_writers:cache|6482|3"] } })]);
    show();
    await screen.findByText("Done");
    expect(screen.getByText("3 compared, 7 rows counted one by one Databases: db0: 2, db3: 1, db7: 4.")).toBeTruthy();
    expect(screen.getByText(/cache: it publishes port 6482 and had open client connections when this was checked: 3\./)).toBeTruthy();
  });

  it("a move that stopped because the copy did not match says so in words", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "ROLLED_BACK", failureCode: "db_data_mismatch", failureDetail: { app: "main-db", detail: "check: table orders: 12 rows on the source, 11 on the copy" } })]);
    show();
    expect((await screen.findByRole("alert")).textContent).toContain("The restored copy of a database does not hold what the source holds.");
    expect(screen.getByText("main-db: check: table orders: 12 rows on the source, 11 on the copy")).toBeTruthy();
  });

  it("the report says the variable counts and flags a log drain left behind without calling the move failed", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([
      move({
        phase: "COMPLETED",
        report: {
          checks: [
            { code: "env_integrity", itemRef: "a1", name: "web", ok: true, detail: { before: 12, after: 12 } },
            { code: "log_drains_moved", itemRef: "a1", name: "web", ok: false, blocking: false, detail: { before: 2, after: 1 } },
            { code: "monitor_target", itemRef: "a1", name: "web", ok: true },
          ],
          dns: [],
          warnings: [],
        },
      }),
    ]);
    show();
    await screen.findByText("Done");
    expect(screen.getByText("All variables are on the new server")).toBeTruthy();
    expect(screen.getByText("12 before, 12 after")).toBeTruthy();
    expect(screen.getByText("2 before, 1 after")).toBeTruthy();
    expect(screen.getByText("The app's log drains send from the new server")).toBeTruthy();
    expect(screen.getByText("The uptime monitor watches the app's current address")).toBeTruthy();
    const flagged = screen.getByText("The app's log drains send from the new server").closest("li")!;
    expect(flagged.textContent).toContain("!");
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

describe("ProjectMovePanel: a published database port that is taken on the new server", () => {
  const taken = { databaseId: "d1", name: "main-db", port: 5432, conflict: true, suggestedPort: 20001, choice: "keep" as const, final: 5432 };
  const blocked: ProjectMovePreviewView = { ...PREVIEW, blockers: [{ code: "db_port_conflict", ref: "main-db", codes: ["5432"] }], dbPorts: [taken] };

  it("stops the move and asks what to do: nothing is chosen for the owner, a free port and internal-only are offered", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue(blocked);
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    await screen.findByText("This cannot start yet");
    expect(screen.getByText(/it publishes port 5432, which is taken on the new server/)).toBeTruthy();
    const select = screen.getByRole("combobox", { name: "What to do with the port of main-db" }) as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(expect.arrayContaining(["Publish port 20001 instead", "Publish no port (internal only)"]));
    expect((screen.getByRole("button", { name: "Start the move" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("the choice re-checks the move with it and goes along with the start", async () => {
    const settled: ProjectMovePreviewView = { ...PREVIEW, blockers: [], warnings: [{ code: "db_port_changed", ref: "main-db" }], dbPorts: [{ ...taken, choice: "port", final: 20001 }] };
    const pv = vi.spyOn(api, "projectMovePreview").mockResolvedValueOnce(blocked).mockResolvedValue(settled);
    const start = vi.spyOn(api, "projectMoveStart").mockResolvedValue({ moveId: "m1", phase: "QUEUED" });
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    const select = await screen.findByRole("combobox", { name: "What to do with the port of main-db" });
    fireEvent.change(select, { target: { value: "port:20001" } });
    await waitFor(() => expect(pv).toHaveBeenLastCalledWith({ projectId: "p1", targetServerId: "s2", acknowledge: {}, dbPorts: { d1: { mode: "port", port: 20001 } } }));
    await screen.findByText("Nothing stops this move.");
    expect(screen.getByText(/it will publish the port you chose instead/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start the move" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Acme" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Start the move" }));
    await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ dbPorts: { d1: { mode: "port", port: 20001 } }, confirmName: "Acme" })));
  });

  it("internal-only is a choice of its own", async () => {
    const pv = vi.spyOn(api, "projectMovePreview").mockResolvedValueOnce(blocked).mockResolvedValue({ ...PREVIEW, dbPorts: [{ ...taken, choice: "internal", final: null }] });
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    fireEvent.change(await screen.findByRole("combobox", { name: "What to do with the port of main-db" }), { target: { value: "internal" } });
    await waitFor(() => expect(pv).toHaveBeenLastCalledWith(expect.objectContaining({ dbPorts: { d1: { mode: "internal" } } })));
  });

  it("a port that stays as it is needs no choice", async () => {
    vi.spyOn(api, "projectMovePreview").mockResolvedValue({ ...PREVIEW, warnings: [{ code: "db_port_kept", ref: "main-db" }], dbPorts: [{ ...taken, conflict: false }] });
    show();
    await choose();
    fireEvent.click(screen.getByRole("button", { name: "Check what will move" }));
    await screen.findByText("Nothing stops this move.");
    expect(screen.queryByTestId("project-move-db-ports")).toBeNull();
    expect(screen.getByText(/its published port stays the same/)).toBeTruthy();
  });
});

describe("ProjectMovePanel: a database's dump and restore show their bytes", () => {
  const moving = (progress: { step: "backup" | "restore"; bytes: number; total: number | null; scope?: "main_database" }, phase: string) =>
    move({ items: [{ kind: "database", refId: "d1", name: "main-db", childId: "c", phase, tempAddress: null, progress }, { kind: "application", refId: "a1", name: "web", childId: null, phase: "pending", tempAddress: null }] });

  it("a dump shows the bytes written so far and never a percentage", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([moving({ step: "backup", bytes: 3.5 * 1024 ** 3, total: null }, "backing_up")]);
    show();
    expect((await screen.findByTestId("project-move-progress-d1")).textContent).toBe("3.5 GiB written so far");
    expect(screen.getByTestId("project-move-progress-d1").textContent).not.toContain("%");
  });

  it("a restore shows the bytes of the main object and says the other databases of the cluster follow", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([moving({ step: "restore", bytes: 512 * 1024 ** 2, total: 2 * 1024 ** 3, scope: "main_database" }, "restoring")]);
    show();
    expect((await screen.findByTestId("project-move-progress-d1")).textContent).toBe("Main database: 512 MiB of 2.0 GiB loaded; the cluster's other databases follow");
  });

  it("an app's image on its way shows its percentage, parts and bytes, the rate and the time left", async () => {
    const startedAt = new Date(Date.now() - 20_000).toISOString();
    const progress = { step: "image" as const, bytes: 200 * 1024 ** 2, total: null, parts: { done: 2, total: 8 }, startedAt };
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ items: [{ kind: "application", refId: "a1", name: "web", childId: null, phase: "preparing", tempAddress: null, progress }] })]);
    show();
    const text = (await screen.findByTestId("project-move-progress-a1")).textContent ?? "";
    // the render reads the clock a few ms after the start was written: 200 MiB in a little over 20 s, six parts left at that pace
    expect(text).toMatch(/^Image: 25% \(2 of 8 parts, 200 MiB\) · (10|10\.0|9\.9) MiB\/s, about 60 s left$/);
  });

  it("an image whose parts have all arrived says it is being loaded on the target", async () => {
    const progress = { step: "image" as const, bytes: 3 * 1024 ** 3, total: null, parts: { done: 4, total: 4 }, startedAt: new Date(Date.now() - 60_000).toISOString() };
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ items: [{ kind: "database", refId: "d1", name: "main-db", childId: "c", phase: "creating", tempAddress: null, progress }] })]);
    show();
    expect((await screen.findByTestId("project-move-progress-d1")).textContent).toBe("Image sent (3.0 GiB); loading it on the target server");
  });

  it("an app whose image is being made before anything stops says so, with how long it has taken, instead of a plain waiting", async () => {
    const progress = { step: "build" as const, bytes: 0, total: null, startedAt: new Date(Date.now() - 150_000).toISOString() };
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ items: [{ kind: "application", refId: "a1", name: "web", childId: null, phase: "preparing", tempAddress: null, progress }] })]);
    show();
    expect((await screen.findByTestId("project-move-progress-a1")).textContent).toBe("Making the image for the commit it runs before anything stops (3 min so far)");
  });

  it("an item without progress shows none", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move()]);
    show();
    await screen.findByTestId("project-move-progress");
    expect(screen.queryByTestId("project-move-progress-d1")).toBeNull();
  });

  it("shows the measured downtime of a finished move, and of a rolled-back one that has no other report", async () => {
    const T = "2026-12-15T10:00:00.000Z";
    const downtime = { apps: [{ itemRef: "a1", name: "web", stoppedAt: T, servedAt: T, seconds: 42 }], totalSeconds: 42, databaseFreeze: { startedAt: T, endedAt: T, seconds: 47 } };
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "ROLLED_BACK", report: { checks: [], dns: [], warnings: [], downtime } })]);
    show();
    expect((await screen.findByTestId("project-move-downtime-a1")).textContent).toContain("web: down for 42 s");
    expect(screen.getByTestId("project-move-downtime-freeze").textContent).toContain("47 s");
    expect(screen.queryByText("Report")).toBeNull();
  });

  it("shows the temporary-address check of an app with the HTTP status it answered (row 72)", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([
      move({ phase: "COMPLETED", report: { checks: [{ code: "temp_address", itemRef: "a1", name: "web", ok: true, blocking: false, status: 200 }, { code: "temp_address", itemRef: "a2", name: "api", ok: false, blocking: false, status: 502 }, { code: "temp_address", itemRef: "a3", name: "job", ok: false, blocking: false, status: null }], dns: [], warnings: [] } }),
    ]);
    show();
    await screen.findByText("Done");
    expect(screen.getAllByText("The app answers through the new server's temporary address, before DNS changes")).toHaveLength(3);
    expect(screen.getByText("HTTP 200")).toBeTruthy();
    expect(screen.getByText("HTTP 502")).toBeTruthy();
    expect(screen.getByText("No answer")).toBeTruthy();
  });
});

describe("ProjectMovePanel: earlier moves", () => {
  it("lists every earlier move of the project with its date, the servers, how it ended and its report", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([
      move({ id: "m3", phase: "COMPLETED", createdAt: "2026-12-10T09:00:00Z", finishedAt: "2026-12-10T09:20:00Z", sourceServerId: "s2", targetServerId: "s1" }),
      move({ id: "m2", phase: "ROLLED_BACK", failureCode: "db_restore_failed", createdAt: "2026-12-05T08:00:00Z", finishedAt: "2026-12-05T08:10:00Z" }),
      move({ id: "m1", phase: "COMPLETED", createdAt: "2026-11-26T00:00:00Z", finishedAt: "2026-11-26T00:30:00Z" }),
    ]);
    show();
    const list = await screen.findByRole("list", { name: "Earlier moves" });
    const rows = Array.from(list.querySelectorAll(":scope > li")) as HTMLElement[];
    expect(rows).toHaveLength(2); // the newest is the card above, not repeated
    expect(rows[0].textContent).toContain("2026-12-05");
    await waitFor(() => expect(rows[0].textContent).toContain("old-box → new-box"));
    expect(within(rows[0]).getAllByText("Rolled back").length).toBeGreaterThan(0);
    expect(rows[1].textContent).toContain("2026-11-26");
    // the report of an earlier move opens in place
    const details = rows[0].querySelector("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(within(rows[0]).getByText("Show report"));
    expect(details.open).toBe(true);
    expect(within(details).getByText("main-db")).toBeTruthy();
  });

  it("shows the owner's note and 'dealt with' mark on an earlier move, and saves them", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([
      move({ id: "m3", phase: "COMPLETED" }),
      move({ id: "m2", phase: "ROLLED_BACK", note: "shop checked by hand", completedAt: "2026-12-06T10:00:00Z" }),
      move({ id: "m1", phase: "COMPLETED" }),
    ]);
    const annotate = vi.spyOn(api, "projectMoveAnnotate").mockResolvedValue(move({ id: "m1" }));
    show();
    const list = await screen.findByRole("list", { name: "Earlier moves" });
    const rows = Array.from(list.querySelectorAll(":scope > li")) as HTMLElement[];
    expect(within(rows[0]).getByText("Dealt with 2026-12-06")).toBeTruthy();
    expect(within(rows[0]).getByText("shop checked by hand", { selector: "span" })).toBeTruthy();
    expect(within(rows[1]).queryByText(/Dealt with 20/)).toBeNull();
    fireEvent.click(within(rows[1]).getByText("Note and status"));
    fireEvent.change(within(rows[1]).getByLabelText("Note on this move"), { target: { value: "  all apps answer  " } });
    fireEvent.click(within(rows[1]).getByLabelText("Dealt with: checked, nothing left to do"));
    fireEvent.click(within(rows[1]).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(annotate).toHaveBeenCalledWith("m1", { note: "all apps answer", complete: true }));
  });

  it("offers no 'dealt with' mark on a move that has not finished", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ id: "m3", phase: "COMPLETED" }), move({ id: "m2", phase: "MOVING" })]);
    show();
    const list = await screen.findByRole("list", { name: "Earlier moves" });
    fireEvent.click(within(list).getByText("Note and status"));
    expect(within(list).getByLabelText("Note on this move")).toBeTruthy();
    expect(within(list).queryByLabelText(/Dealt with/)).toBeNull();
  });

  it("the newest move, once finished, takes a note and the 'dealt with' mark too; a running one does not", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ id: "m7", phase: "COMPLETED", note: "dns still to check" } as never)]);
    const annotate = vi.spyOn(api, "projectMoveAnnotate").mockResolvedValue({} as never);
    const { unmount } = show();
    const record = await screen.findByTestId("project-move-record");
    expect(within(record).getByText("dns still to check", { selector: "span" })).toBeTruthy();
    fireEvent.click(within(record).getByText("Note and status"));
    fireEvent.click(within(record).getByLabelText("Dealt with: checked, nothing left to do"));
    fireEvent.click(within(record).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(annotate).toHaveBeenCalledWith("m7", { note: "dns still to check", complete: true }));
    unmount();
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ id: "m8", phase: "MOVING" })]);
    show();
    // the finished move is still in the query cache until the list is read again
    await waitFor(() => expect(screen.queryByTestId("project-move-record")).toBeNull());
    expect(screen.getByTestId("project-move-progress")).toBeTruthy();
  });

  it("shows no earlier list for a project moved once or never", async () => {
    vi.spyOn(api, "projectMoveList").mockResolvedValue([move({ phase: "COMPLETED" })]);
    show();
    await screen.findByTestId("project-move-progress");
    expect(screen.queryByRole("list", { name: "Earlier moves" })).toBeNull();
  });
});
