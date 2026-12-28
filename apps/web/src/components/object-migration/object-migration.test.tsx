import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../../i18n/provider";
import { ToastProvider } from "../toast";
import { BucketTable } from "./bucket-table";
import { FreezeAckDialog } from "./freeze-ack-dialog";
import { PhasePanel, type PhaseHandlers } from "./phase-panel";
import { ConfigCarry } from "./config-carry";
import { IamCarry } from "./iam-carry";
import { SourceDestinationForm } from "./source-destination-form";
import { api } from "../../lib/api";
import type { ObjectBucketView, ObjectMigrationView } from "../../lib/types";

afterEach(cleanup);
const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><I18nProvider><ToastProvider>{ui}</ToastProvider></I18nProvider></QueryClientProvider>);

const b = (over: Partial<ObjectBucketView> = {}): ObjectBucketView => ({
  idx: 0, srcBucket: "bk", dstBucket: "bk", exclude: [], selected: false, status: "PENDING", srcObjects: null, srcBytes: null, dstObjects: null, dstBytes: null, doneObjects: null, doneBytes: null,
  diffMissing: null, diffDiffer: null, diffExtra: null, sampleChecked: null, sampleMismatched: null, versioning: null, configSummary: null, configStatus: null, lastError: null, startedAt: null, finishedAt: null, ...over,
});
const m = (over: Partial<ObjectMigrationView> = {}, buckets: ObjectBucketView[] = []): ObjectMigrationView => ({
  id: "m1", name: "m", teamId: "t", targetServerId: "s", status: "PREFLIGHTED", phase: null, srcEndpoint: "https://a", dstEndpoint: "https://b", preserve: true, removeExtraneous: false, mergeIntoExisting: false,
  cancelRequested: false, warnings: [], buckets, canWrite: true, createdAt: "", updatedAt: "", finishedAt: null, ...over,
});

describe("BucketTable", () => {
  const buckets = [b({ idx: 0, srcBucket: "db-ledger", srcBytes: 3_900_000_000, srcObjects: 120 }), b({ idx: 1, srcBucket: "uploads", srcBytes: 4_600_000_000, srcObjects: 90_000, dstObjects: 12 }), b({ idx: 2, srcBucket: "tiny", srcBytes: 5, srcObjects: 1 })];

  it("a bucket under object lock cannot be picked, is left out by select all, and says why", () => {
    const rows = [
      { ...buckets[0], srcBucket: "plain", dstBucket: "plain", selected: false },
      { ...buckets[0], srcBucket: "worm", dstBucket: "worm", selected: false },
    ];
    let saved: Array<{ srcBucket: string; selected: boolean }> = [];
    wrap(<BucketTable buckets={rows} canEdit saving={false} onSave={(r) => (saved = r)} objectLocked={new Set(["worm"])} />);
    expect((screen.getByLabelText(/worm$/) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/plain$/) as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByTestId("bucket-locked-worm").textContent).toContain("Object lock");
    fireEvent.click(screen.getByText("Select all"));
    fireEvent.click(screen.getByText("Save selection"));
    expect(saved.find((r) => r.srcBucket === "plain")?.selected).toBe(true);
    expect(saved.find((r) => r.srcBucket === "worm")?.selected).toBe(false);
  });

  it("sorts by size (largest first) and pre-selects NOTHING, with the explanatory hint", () => {
    wrap(<BucketTable buckets={buckets} canEdit saving={false} onSave={() => undefined} />);
    const names = screen.getAllByText(/^(db-ledger|uploads|tiny)$/).map((e) => e.textContent);
    expect(names).toEqual(["uploads", "db-ledger", "tiny"]);
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes).toHaveLength(3);
    expect(boxes.every((x) => !x.checked)).toBe(true);
    expect(screen.getByText(/Nothing is selected/)).toBeTruthy();
    expect(screen.getByText("Destination already has 12 objects")).toBeTruthy();
    expect(screen.getByText(/90,000 Objects|90,000/)).toBeTruthy();
  });

  it("saves exactly the chosen buckets with rename and parsed exclude globs", () => {
    const onSave = vi.fn();
    wrap(<BucketTable buckets={buckets} canEdit saving={false} onSave={onSave} />);
    fireEvent.click(screen.getByLabelText("Select uploads"));
    fireEvent.change(screen.getByLabelText("Destination name"), { target: { value: "uploads-new" } });
    fireEvent.change(screen.getByLabelText("Exclude (comma separated globs)"), { target: { value: "tmp/*, *.log" } });
    fireEvent.click(screen.getByRole("button", { name: "Save selection" }));
    const rows = onSave.mock.calls[0][0] as Array<{ srcBucket: string; dstBucket: string; selected: boolean; exclude: string[] }>;
    expect(rows.filter((r) => r.selected)).toEqual([{ srcBucket: "uploads", dstBucket: "uploads-new", selected: true, exclude: ["tmp/*", "*.log"] }]);
    expect(rows.find((r) => r.srcBucket === "db-ledger")!.selected).toBe(false);
  });

  it("a viewer cannot edit; a running bucket's checkbox is locked; unknown sizes say so", () => {
    wrap(<BucketTable buckets={[b({ srcBucket: "x-bucket", status: "SEEDING", selected: true })]} canEdit={false} saving={false} onSave={() => undefined} />);
    expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Save selection" })).toBeNull();
    expect(screen.getByText("size unknown")).toBeTruthy();
  });

  it("is mobile friendly: the per-bucket editor wraps via an auto-fit grid (no fixed columns)", () => {
    const { container } = wrap(<BucketTable buckets={[b({ srcBucket: "x-bucket", selected: true })]} canEdit saving={false} onSave={() => undefined} />);
    const grids = Array.from(container.querySelectorAll<HTMLElement>("div")).map((d) => d.style.gridTemplateColumns).filter(Boolean);
    expect(grids.some((g) => g.includes("auto-fit"))).toBe(true);
  });
});

describe("FreezeAckDialog", () => {
  it("the start button stays disabled until the 'writes are stopped' box is ticked; --remove is a SEPARATE, off-by-default box", () => {
    const onConfirm = vi.fn();
    wrap(<FreezeAckDialog busy={false} onCancel={() => undefined} onConfirm={onConfirm} />);
    const start = screen.getByRole("button", { name: "Start final pass" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    const remove = screen.getByLabelText(/Also delete destination objects/) as HTMLInputElement;
    expect(remove.checked).toBe(false);
    fireEvent.click(remove); // ticking --remove alone does NOT enable start
    expect(start.disabled).toBe(true);
    expect(screen.getByText("This deletes objects on the destination. It is off by default.")).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/I stopped the writers/));
    expect(start.disabled).toBe(false);
    fireEvent.click(start);
    expect(onConfirm).toHaveBeenCalledWith({ removeExtraneous: true });
  });
  it("confirm without --remove passes removeExtraneous false", () => {
    const onConfirm = vi.fn();
    wrap(<FreezeAckDialog busy={false} onCancel={() => undefined} onConfirm={onConfirm} />);
    fireEvent.click(screen.getByLabelText(/I stopped the writers/));
    fireEvent.click(screen.getByRole("button", { name: "Start final pass" }));
    expect(onConfirm).toHaveBeenCalledWith({ removeExtraneous: false });
  });
});

describe("PhasePanel", () => {
  const h = (over: Partial<PhaseHandlers> = {}): PhaseHandlers => ({ onSeed: vi.fn(), onFinal: vi.fn(), onVerify: vi.fn(), onVerifyContent: vi.fn(), onCancel: vi.fn(), mergeAck: false, onMergeAck: vi.fn(), needsMergeAck: false, busy: false, ...over });

  it("shows per-bucket progress bars, translated status, the CLASSIFIED error and the verify counts", () => {
    const mig = m({ status: "SEEDING", phase: "seed" }, [
      b({ idx: 0, srcBucket: "uploads", selected: true, status: "SEEDING", srcBytes: 1000, doneBytes: 250 }),
      b({ idx: 1, srcBucket: "docs", selected: true, status: "FAILED", lastError: "access-denied" }),
      b({ idx: 2, srcBucket: "media", selected: true, status: "DIFFERS", diffMissing: 2, diffDiffer: 1, diffExtra: 4 }),
    ]);
    wrap(<PhasePanel m={mig} h={h()} />);
    const bar = screen.getByRole("progressbar", { name: "uploads" });
    expect(bar.getAttribute("aria-valuenow")).toBe("25");
    expect(screen.getByText("Access denied by one of the endpoints.")).toBeTruthy();
    expect(screen.getByText(/Missing on the destination: 2 - Different: 1 - Extra on the destination: 4/)).toBeTruthy();
    expect(screen.getByText("Compares keys and sizes (mc diff), then reads a sample of up to 20 objects on both sides and compares their content (the first 64 MB of a few when every object is over 256 MB). Objects outside the sample are compared by key and size only.")).toBeTruthy();
    expect(screen.queryByText(/checksum/i)).toBeNull(); // never claims a full checksum verification
  });

  it("shows each bucket's content check: how many objects were read on both sides, and how many differ", () => {
    const mig = m({ status: "FINAL", phase: "final" }, [
      b({ idx: 0, srcBucket: "ok-bucket", selected: true, status: "VERIFIED", diffMissing: 0, diffDiffer: 0, diffExtra: 0, sampleChecked: 20, sampleMismatched: 0 }),
      b({ idx: 1, srcBucket: "bad-bucket", selected: true, status: "DIFFERS", diffMissing: 0, diffDiffer: 0, diffExtra: 0, sampleChecked: 20, sampleMismatched: 2 }),
      b({ idx: 2, srcBucket: "unread-bucket", selected: true, status: "VERIFIED", diffMissing: 0, diffDiffer: 0, diffExtra: 0, sampleChecked: 0, sampleMismatched: 0 }),
    ]);
    wrap(<PhasePanel m={mig} h={h()} />);
    expect(screen.getByText("Content: no object was read on both sides")).toBeTruthy();
    expect(screen.queryByText(/Content: 0 objects/)).toBeNull();
    expect(screen.getByText("Content: 20 objects read on both sides match")).toBeTruthy();
    expect(screen.getByText("Content: 2 of 20 objects read on both sides differ")).toBeTruthy();
  });

  it("the full content check is offered after the final pass and says where each bucket stands", () => {
    const onVerifyContent = vi.fn();
    const { unmount } = wrap(<PhasePanel m={m({ status: "FINAL" }, [
      b({ idx: 0, srcBucket: "ok-bucket", selected: true, status: "FINAL", contentStatus: "CLEAN", contentChecked: 1200 }),
      b({ idx: 1, srcBucket: "bad-bucket", selected: true, status: "DIFFERS", contentStatus: "DIFFERS", contentChecked: 40, contentMismatched: 3 }),
      b({ idx: 2, srcBucket: "unread-bucket", selected: true, status: "FINAL", contentStatus: "FAILED", contentChecked: 40, contentUnread: 2 }),
    ])} h={h({ onVerifyContent })} />);
    fireEvent.click(screen.getByRole("button", { name: "Compare every object" }));
    expect(onVerifyContent).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/all 1200 objects are the same on both sides/)).toBeTruthy();
    expect(screen.getByText(/3 of 40 compared objects differ/)).toBeTruthy();
    expect(screen.getByText(/2 objects could not be read on one side/)).toBeTruthy();
    unmount();
    // while it runs: the progress and Cancel, nothing else to start
    const running = wrap(<PhasePanel m={m({ status: "VERIFYING" }, [b({ selected: true, status: "FINAL", srcObjects: 90, contentStatus: "RUNNING", contentChecked: 20 })])} h={h()} />);
    expect(screen.getByText("Full content check: 20 of 90 objects compared")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Compare every object" })).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    running.unmount();
    // before the final pass the source still changes: not offered
    wrap(<PhasePanel m={m({ status: "SEEDED" }, [b({ selected: true, status: "SEEDED" })])} h={h()} />);
    expect(screen.queryByRole("button", { name: "Compare every object" })).toBeNull();
  });

  it("buttons follow the state machine: seeding => only Cancel; preflighted + selection => Start seed", () => {
    const live = m({ status: "SEEDING" }, [b({ selected: true, status: "SEEDING" })]);
    const { unmount } = wrap(<PhasePanel m={live} h={h()} />);
    expect((screen.getByRole("button", { name: "Start seed copy" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    unmount();
    const onSeed = vi.fn();
    wrap(<PhasePanel m={m({}, [b({ selected: true })])} h={h({ onSeed })} />);
    const seed = screen.getByRole("button", { name: "Start seed copy" });
    expect((seed as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(seed);
    expect(onSeed).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("a non-empty destination needs the merge acknowledgement before seed is enabled", () => {
    const onMergeAck = vi.fn();
    wrap(<PhasePanel m={m({}, [b({ selected: true, dstObjects: 9 })])} h={h({ needsMergeAck: true, onMergeAck })} />);
    expect((screen.getByRole("button", { name: "Start seed copy" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/copy into them anyway/));
    expect(onMergeAck).toHaveBeenCalledWith(true);
  });
});

describe("ConfigCarry", () => {
  it("lists what was exported (presence only) and applies on click; hidden when nothing is exportable", () => {
    const onCarry = vi.fn();
    const { unmount } = wrap(<ConfigCarry canCarry busy={false} onCarry={onCarry} buckets={[b({ srcBucket: "uploads", selected: true, configSummary: { policy: true, lifecycle: false, tags: true }, configStatus: "EXPORTED" })]} />);
    expect(screen.getByText(/policy, tags/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Apply to destination" }));
    expect(onCarry).toHaveBeenCalled();
    unmount();
    wrap(<ConfigCarry canCarry busy={false} onCarry={onCarry} buckets={[b({ selected: true, configSummary: null })]} />);
    expect(screen.queryByRole("button", { name: "Apply to destination" })).toBeNull();
    expect(screen.getByText("nothing to carry")).toBeTruthy();
  });
});

describe("IamCarry", () => {
  it("is off until ticked, and a check comes before any move", () => {
    const onCheck = vi.fn();
    wrap(<IamCarry m={m()} busy={false} running={null} onCheck={onCheck} onMove={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Check what would move" })).toBeNull();
    fireEvent.click(screen.getByLabelText("Also move users and policies"));
    expect(screen.queryByRole("button", { name: "Move users and policies" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check what would move" }));
    expect(onCheck).toHaveBeenCalled();
  });

  it("names that exist on the destination keep the move locked until overwriting is allowed", () => {
    const onMove = vi.fn();
    const none = { total: 0, conflicts: 0, names: [] };
    const iam = { checkedAt: "", movedAt: null, error: null, overwrote: false, skippedServiceAccounts: 0, kinds: { users: { total: 1, conflicts: 1, names: [{ name: "alice", exists: true }] }, groups: none, policies: none, svcaccts: none } };
    wrap(<IamCarry m={m({ iam })} busy={false} running={null} onCheck={vi.fn()} onMove={onMove} />);
    const move = screen.getByRole("button", { name: "Move users and policies" }) as HTMLButtonElement;
    expect(screen.getByText("alice")).toBeTruthy();
    expect(move.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Overwrite the ones that already exist on the destination"));
    fireEvent.click(move);
    expect(onMove).toHaveBeenCalledWith(true);
  });

  it("a new check asks for the overwrite tick again, and a finished move offers no second one", () => {
    const none = { total: 0, conflicts: 0, names: [] };
    const iam = { checkedAt: "1", movedAt: null, error: null, overwrote: false, skippedServiceAccounts: 0, kinds: { users: { total: 1, conflicts: 1, names: [{ name: "alice", exists: true }] }, groups: none, policies: none, svcaccts: none } };
    const view = (over: { checkedAt?: string; movedAt?: string }) => (
      <QueryClientProvider client={new QueryClient()}><I18nProvider><ToastProvider><IamCarry m={m({ iam: { ...iam, ...over } })} busy={false} running={null} onCheck={vi.fn()} onMove={vi.fn()} /></ToastProvider></I18nProvider></QueryClientProvider>
    );
    const { rerender } = render(view({}));
    fireEvent.click(screen.getByLabelText("Overwrite the ones that already exist on the destination"));
    rerender(view({ checkedAt: "2" }));
    expect((screen.getByRole("button", { name: "Move users and policies" }) as HTMLButtonElement).disabled).toBe(true);
    rerender(view({ checkedAt: "3", movedAt: "3" }));
    expect(screen.queryByRole("button", { name: "Move users and policies" })).toBeNull();
  });
});

describe("SourceDestinationForm", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.spyOn(api, "listServers").mockResolvedValue([
      { id: "srv1", name: "Server A", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["backup"] },
      { id: "srv2", name: "Server B", teamId: "t1", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["deploy"] },
      { id: "srv3", name: "Server C", teamId: "t2", status: "ONLINE", clusterId: null, tags: [], canWrite: true, capabilities: ["backup"] },
    ] as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it("never picks a server or a destination for the user, and lists what is needed", async () => {
    wrap(<SourceDestinationForm busy={false} onSubmit={vi.fn()} />);
    const sel = (await screen.findByLabelText("Target server")) as HTMLSelectElement;
    await waitFor(() => expect(sel.options.length).toBeGreaterThan(1));
    expect(sel.value).toBe("");
    expect((screen.getAllByLabelText("Endpoint")[1] as HTMLInputElement).value).toBe("");
    expect(screen.getByTestId("om-needs").textContent).toMatch(/backup capability/);
    const b = [...sel.options].find((o) => o.textContent?.startsWith("Server B"))!;
    expect(b.textContent).toBe("Server B (capability off)");
    expect(b.disabled).toBe(true);
  });

  it("opens on the server the import chose, limited to that team, with a way back", async () => {
    window.localStorage.setItem("tugra.objmig.context", JSON.stringify({ targetServerId: "srv1", serviceName: "minio-prod", backHref: "/import/runs/r1", at: Date.now() }));
    wrap(<SourceDestinationForm busy={false} onSubmit={vi.fn()} />);
    const sel = (await screen.findByLabelText("Target server")) as HTMLSelectElement;
    await waitFor(() => expect(sel.value).toBe("srv1"));
    expect([...sel.options].some((o) => o.textContent?.startsWith("Server C"))).toBe(false); // another team
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("minio-prod");
    expect(screen.getByRole("link", { name: "Back" }).getAttribute("href")).toBe("/import/runs/r1");
  });

  it("submits only when every field is present and both endpoints look like http(s) origins; secrets are password fields", async () => {
    const onSubmit = vi.fn();
    wrap(<SourceDestinationForm busy={false} onSubmit={onSubmit} />);
    await screen.findByRole("option", { name: "Server A" });
    fireEvent.change(screen.getByLabelText("Target server"), { target: { value: "srv1" } });
    const submit = screen.getByRole("button", { name: "Create and check" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const form = submit.closest("form")!;
    const pw = Array.from(form.querySelectorAll<HTMLInputElement>("input[type=password]"));
    expect(pw).toHaveLength(2); // both secret keys are masked
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "minio move" } });
    const [srcEp, dstEp] = screen.getAllByLabelText("Endpoint");
    fireEvent.change(srcEp, { target: { value: "https://src.example.com:9000" } });
    const [srcAk, dstAk] = screen.getAllByLabelText("Access key");
    fireEvent.change(srcAk, { target: { value: "AK1" } });
    fireEvent.change(dstAk, { target: { value: "AK2" } });
    const [srcSk, dstSk] = screen.getAllByLabelText("Secret key");
    fireEvent.change(srcSk, { target: { value: "SK1" } });
    fireEvent.change(dstSk, { target: { value: "SK2" } });
    expect(submit.disabled).toBe(true); // no destination yet: nothing says a MinIO runs on the target
    fireEvent.change(dstEp, { target: { value: "https://user:pw@evil.example.com/path" } });
    expect(submit.disabled).toBe(true); // userinfo / path refused client-side too
    fireEvent.change(dstEp, { target: { value: "http://host.docker.internal:9100" } });
    fireEvent.click(submit);
    expect(onSubmit).toHaveBeenCalledWith({
      name: "minio move", targetServerId: "srv1", preserve: true,
      source: { endpoint: "https://src.example.com:9000", accessKey: "AK1", secretKey: "SK1" },
      destination: { endpoint: "http://host.docker.internal:9100", accessKey: "AK2", secretKey: "SK2" },
    });
    expect(within(form).getByText(/Use a read-only key/)).toBeTruthy();
  });
});

describe("a bucket copied version by version", () => {
  it("shows the version counts and not a percentage of the current objects", () => {
    const rows = [b({ selected: true, status: "FINAL", history: true, contentStatus: "CLEAN", contentChecked: 7 })];
    const h = { onSeed: vi.fn(), onFinal: vi.fn(), onVerify: vi.fn(), onVerifyContent: vi.fn(), onCancel: vi.fn(), mergeAck: false, onMergeAck: vi.fn(), needsMergeAck: false, busy: false } as PhaseHandlers;
    wrap(<PhasePanel m={m({ status: "FINAL" }, rows)} h={h} />);
    expect(screen.getByText("Version check: all 7 versions are the same on both sides")).toBeTruthy();
  });
});
