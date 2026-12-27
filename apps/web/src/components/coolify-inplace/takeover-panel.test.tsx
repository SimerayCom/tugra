import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import type { TakeoverItemView, TakeoverStatus, TakeoverView } from "@tugra/shared";
import { I18nProvider } from "../../i18n/provider";
import { ToastProvider } from "../toast";
import { api, ApiError } from "../../lib/api";
import type { ImportOperation } from "../../lib/types";
import { TakeoverPanel, takeoverErrorText } from "./takeover-panel";

afterEach(cleanup);
let qc: QueryClient;
beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.restoreAllMocks();
});

type D = TakeoverItemView["domains"][number];
const dom = (o: Partial<D> = {}): D => ({ host: "web.example.com", tempCheck: "ok", finalCheck: "pending", cert: "pending", ...o });
const item = (o: Partial<TakeoverItemView> = {}): TakeoverItemView => ({ itemRef: "app:s:web", name: "web", buildMode: "reuse-image", domains: [dom()], ...o });
const view = (status: TakeoverStatus, items: TakeoverItemView[] = [item()], o: Partial<TakeoverView> = {}): TakeoverView => ({ id: "tk1", serverId: "srv1", status, tempPort: null, items, giveBackAvailable: true, createdAt: "2026-11-26T10:00:00Z", finishedAt: null, ...o });

const mount = (opId: string | null = "op1") =>
  render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <ToastProvider>
          <TakeoverPanel serverId="srv1" serverName="edge-box" opId={opId ?? undefined} />
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );

const task = (o: Record<string, unknown>) => ({ itemRef: "app:s:web", kind: "app", name: "web", status: "DONE", resourceType: "application", resourceId: "a1", message: null, startedAt: null, finishedAt: null, ...o });
const op = (tasks: unknown[]): ImportOperation => ({ id: "op1", sourceKind: "coolify", serverId: "srv1", planHash: null, status: "SUCCEEDED", cancelRequested: false, createdAt: "2026-11-26T10:00:00Z", totals: { total: 0, done: 0, failed: 0, skipped: 0, running: 0, pending: 0, cancelled: 0, rolledBack: 0 }, tasks: tasks as never });

describe("TakeoverPanel without a guided run (opened from a server page or the checklist)", () => {
  it("cannot plan: it says a takeover starts from Import and offers no plan button", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([]);
    const plan = vi.spyOn(api, "planInPlace").mockResolvedValue(view("PLANNED"));
    mount(null);
    expect((await screen.findByTestId("takeover-needs-run")).textContent).toMatch(/starts from the Import page/);
    expect(screen.getByRole("link", { name: "Open Import" }).getAttribute("href")).toBe("/import");
    expect(screen.queryByRole("button", { name: "Plan the takeover" })).toBeNull();
    expect(plan).not.toHaveBeenCalled();
  });

  it("still shows and continues a takeover that exists", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("PLANNED")]);
    mount(null);
    expect(await screen.findByRole("button", { name: "Test on a temporary address" })).toBeTruthy();
    expect(screen.queryByTestId("takeover-needs-run")).toBeNull();
  });
});

describe("TakeoverPanel when a guided run drives the takeover", () => {
  it("shows it read-only with a link to the run and none of the buttons that would bypass the run's approval", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("TESTING", [item()], { runId: "run/1" })]);
    mount("op1");
    const note = await screen.findByTestId("takeover-owned-by-run");
    expect(within(note).getByRole("link", { name: "Open the run" }).getAttribute("href")).toBe("/import/runs/run%2F1");
    expect(screen.queryByRole("button", { name: "Take over the ports" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Test on a temporary address" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Give back to Coolify" })).toBeNull();
  });
});

describe("TakeoverPanel after everything was put back", () => {
  it("a swap that reversed itself says so, offers no Test and points to the way to start again", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("FAILED", [item()], { reversed: true, failureCode: "swap_start_failed" })]);
    mount(null);
    expect((await screen.findByText(/Everything was put back, Coolify serves the sites again/)).textContent).not.toMatch(/Test again/);
    expect(screen.queryByRole("button", { name: "Test on a temporary address" })).toBeNull();
    expect(screen.getByTestId("takeover-needs-run")).toBeTruthy();
  });
  it("with a run's operation it offers to plan the takeover again", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("FAILED", [item()], { reversed: true })]);
    mount("op1");
    expect(await screen.findByRole("button", { name: "Plan the takeover" })).toBeTruthy();
  });
});

describe("TakeoverPanel", () => {
  it("with no takeover it explains that planning changes nothing and offers only to plan", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([]);
    const plan = vi.spyOn(api, "planInPlace").mockResolvedValue(view("PLANNED"));
    mount();
    expect(await screen.findByText(/Planning only reads what Coolify runs/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Test on a temporary address" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Plan the takeover" }));
    await waitFor(() => expect(plan).toHaveBeenCalledWith({ serverId: "srv1", opId: "op1" }));
    expect(await screen.findByRole("button", { name: "Test on a temporary address" })).toBeTruthy();
  });

  it("shows each app with its domains, checks and certificates, and the apps left out with the reason", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([
      view("SWAPPED", [
        item({ domains: [dom({ finalCheck: "ok", cert: "fallback" })] }),
        item({ itemRef: "app:s:db", name: "db", exclusive: true, domains: [dom({ host: "api.example.com", tempCheck: "pending", finalCheck: "failed", cert: "failed" })] }),
        item({ itemRef: "app:s:old", name: "old", skipped: true, issues: ["volume_unmapped"] }),
      ]),
    ]);
    mount();
    const rows = await screen.findAllByTestId("takeover-item");
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByText("web.example.com")).toBeTruthy();
    expect(within(rows[0]).getByText("Coolify's certificate, until a new one is issued")).toBeTruthy();
    expect(within(rows[1]).getByText("Switched, not tested alongside")).toBeTruthy();
    expect(within(rows[1]).getByText("Certificate failed")).toBeTruthy();
    expect(within(rows[2]).getByText("Left out")).toBeTruthy();
    expect(within(rows[2]).getByText(/writes to a volume Tugra's copy of the app does not declare/)).toBeTruthy();
    expect(within(rows[2]).queryByText(/example\.com/)).toBeNull();
    expect(screen.getByTestId("takeover-rollup").textContent).toBe("2 apps (1 left out), 2 domains. Tested: 1. Checked after the switch: 1. New certificates: 0.");
  });

  it("offers to take the ports only after a good test, and asks for the server's name before it does", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("TESTING")]);
    const swap = vi.spyOn(api, "swapInPlace").mockResolvedValue(view("SWAPPED"));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Take over the ports" }));
    const dialog = await screen.findByRole("dialog");
    const go = within(dialog).getByRole("button", { name: "Take over" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Type edge-box to confirm"), { target: { value: "wrong" } });
    expect(go.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Type edge-box to confirm"), { target: { value: "edge-box" } });
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(swap).toHaveBeenCalledWith("tk1", "edge-box"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText(/Tugra serves the sites now/)).toBeTruthy();
  });

  it("no swap button while a domain failed its test", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("TESTING", [item({ domains: [dom({ tempCheck: "failed" })] })])]);
    mount();
    await screen.findByTestId("takeover-item");
    expect(screen.queryByRole("button", { name: "Take over the ports" })).toBeNull();
    expect(screen.getByRole("button", { name: "Test on a temporary address" })).toBeTruthy();
  });

  it("give back is one click plus the typed name, from any started state", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("VERIFIED", [item({ domains: [dom({ finalCheck: "ok", cert: "issued" })] })])]);
    const give = vi.spyOn(api, "giveBackInPlace").mockResolvedValue(view("GIVEN_BACK", [item()], { giveBackAvailable: false }));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Give back to Coolify" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Type edge-box to confirm"), { target: { value: "edge-box" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Give back" }));
    await waitFor(() => expect(give).toHaveBeenCalledWith("tk1", "edge-box"));
    expect(await screen.findByText("Given back to Coolify")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Give back to Coolify" })).toBeNull();
  });

  it("verify is offered while swapped and says there is more to wait for", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("SWAPPED", [item({ domains: [dom({ finalCheck: "ok", cert: "fallback" })] })])]);
    const verify = vi.spyOn(api, "verifyInPlace").mockResolvedValue(view("VERIFIED", [item({ domains: [dom({ finalCheck: "ok", cert: "issued" })] })]));
    mount();
    expect(await screen.findByText(/Some domains still wait for a new certificate/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check again and get new certificates" }));
    await waitFor(() => expect(verify).toHaveBeenCalledWith("tk1"));
    expect(await screen.findByText("New certificate issued")).toBeTruthy();
  });

  it("a failed step shows its reason in words, never the response text", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("FAILED", [item()], { failureCode: "swap_stop_failed" })]);
    mount();
    expect((await screen.findByRole("alert")).textContent).toBe("Coolify's proxy would not stop. Everything was put back.");
  });

  it("a refused call says why through a toast line, with a generic line for a code it does not know", () => {
    const t = (k: string) => (k === "coolifyInPlace.error.takeover_test_failed" ? "A domain failed its test. Fix it and test again." : k === "coolifyInPlace.error.generic" ? "That did not work. Try again." : k);
    expect(takeoverErrorText(t, new ApiError(409, "takeover_test_failed", "takeover_test_failed"))).toBe("A domain failed its test. Fix it and test again.");
    expect(takeoverErrorText(t, new ApiError(500, "SELECT * FROM secrets", "weird_code"))).toBe("That did not work. Try again.");
    expect(takeoverErrorText(t, new Error("boom"))).toBe("That did not work. Try again.");
  });

  describe("the per-app rebuild picker", () => {
    it("lists the import's apps, defaults to reusing Coolify's image, and plans with exactly the apps ticked", async () => {
      vi.spyOn(api, "listInPlace").mockResolvedValue([]);
      vi.spyOn(api, "getImportOperation").mockResolvedValue(op([task({}), task({ itemRef: "app:s:api", name: "api" }), task({ itemRef: "service:s:cache", kind: "service", name: "cache", resourceType: "application" }), task({ itemRef: "app:s:gone", name: "gone", status: "FAILED" })]));
      const plan = vi.spyOn(api, "planInPlace").mockResolvedValue(view("PLANNED"));
      mount();
      const picker = await screen.findByTestId("rebuild-picker");
      const boxes = within(picker).getAllByRole("checkbox") as HTMLInputElement[];
      // apps only, done only; nothing is ticked by default
      expect(within(picker).getByText("Rebuild web with Tugra and verify")).toBeTruthy();
      expect(within(picker).getByText("Rebuild api with Tugra and verify")).toBeTruthy();
      expect(within(picker).queryByText(/cache|gone/)).toBeNull();
      expect(boxes.map((b) => b.checked)).toEqual([false, false]);
      fireEvent.click(screen.getByRole("button", { name: "Plan the takeover" }));
      await waitFor(() => expect(plan).toHaveBeenCalledWith({ serverId: "srv1", opId: "op1" }));
      expect(plan.mock.calls[0][0]).not.toHaveProperty("rebuild");
      expect(await screen.findByRole("button", { name: "Plan again with this choice" })).toBeTruthy();
    });
    it("says it is looking up the apps while the import's list loads, then shows the picker", async () => {
      vi.spyOn(api, "listInPlace").mockResolvedValue([]);
      let finish: (v: never) => void = () => undefined;
      vi.spyOn(api, "getImportOperation").mockImplementation(() => new Promise((r) => { finish = r as never; }));
      mount();
      await screen.findByText("Looking up which apps can be rebuilt…");
      expect(screen.queryByTestId("rebuild-picker")).toBeNull();
      finish(op([task({})]) as never);
      await screen.findByTestId("rebuild-picker");
      expect(screen.queryByText("Looking up which apps can be rebuilt…")).toBeNull();
    });
    it("a ticked app is sent as the rebuild list, and a planned takeover can be planned again with another choice", async () => {
      vi.spyOn(api, "listInPlace").mockResolvedValue([]);
      vi.spyOn(api, "getImportOperation").mockResolvedValue(op([task({}), task({ itemRef: "app:s:api", name: "api" })]));
      const plan = vi.spyOn(api, "planInPlace").mockResolvedValue(view("PLANNED", [item({ buildMode: "rebuild-verify" }), item({ itemRef: "app:s:api", name: "api" })]));
      mount();
      const picker = await screen.findByTestId("rebuild-picker");
      fireEvent.click(within(picker).getByLabelText("Rebuild web with Tugra and verify"));
      fireEvent.click(screen.getByRole("button", { name: "Plan the takeover" }));
      await waitFor(() => expect(plan).toHaveBeenCalledWith({ serverId: "srv1", opId: "op1", rebuild: ["app:s:web"] }));
      // planned: the picker still shows, ticked as the plan says, and a new choice means a new plan
      const again = await screen.findByRole("button", { name: "Plan again with this choice" });
      const boxes = within(screen.getByTestId("rebuild-picker")).getAllByRole("checkbox") as HTMLInputElement[];
      expect(boxes.map((b) => b.checked)).toEqual([true, false]);
      fireEvent.click(boxes[1]);
      fireEvent.click(again);
      await waitFor(() => expect(plan).toHaveBeenLastCalledWith({ serverId: "srv1", opId: "op1", rebuild: ["app:s:web", "app:s:api"] }));
    });
    it("is gone once the box has been touched: nothing can be rebuilt after the test has started", async () => {
      vi.spyOn(api, "listInPlace").mockResolvedValue([view("TESTING")]);
      const ops = vi.spyOn(api, "getImportOperation").mockResolvedValue(op([task({})]));
      mount();
      await screen.findByTestId("takeover-item");
      expect(screen.queryByTestId("rebuild-picker")).toBeNull();
      expect(screen.queryByRole("button", { name: "Plan again with this choice" })).toBeNull();
      expect(ops).not.toHaveBeenCalled();
    });
    it("a refused rebuild of an app that shares data says why in words", async () => {
      vi.spyOn(api, "listInPlace").mockResolvedValue([]);
      vi.spyOn(api, "getImportOperation").mockResolvedValue(op([task({})]));
      vi.spyOn(api, "planInPlace").mockRejectedValue(new ApiError(422, "takeover_rebuild_needs_side_by_side", "takeover_rebuild_needs_side_by_side"));
      mount();
      fireEvent.click(within(await screen.findByTestId("rebuild-picker")).getByRole("checkbox"));
      fireEvent.click(screen.getByRole("button", { name: "Plan the takeover" }));
      expect(await screen.findByText("An app that shares data with Coolify's copy cannot be rebuilt next to it.")).toBeTruthy();
    });
    it("an app an earlier plan read as sharing data is said so before the click, cannot be ticked and is never sent", async () => {
      vi.spyOn(api, "listInPlace").mockResolvedValue([view("PLANNED", [item({ exclusive: true }), item({ itemRef: "app:s:api", name: "api" })])]);
      vi.spyOn(api, "getImportOperation").mockResolvedValue(op([task({}), task({ itemRef: "app:s:api", name: "api" })]));
      const plan = vi.spyOn(api, "planInPlace").mockResolvedValue(view("PLANNED"));
      mount();
      const picker = await screen.findByTestId("rebuild-picker");
      const note = within(picker).getByTestId("rebuild-exclusive");
      expect(note.textContent).toContain("web shares data with Coolify's copy");
      const [web, api2] = within(picker).getAllByRole("checkbox") as HTMLInputElement[];
      expect(web.disabled).toBe(true);
      expect(api2.disabled).toBe(false);
      fireEvent.click(api2);
      fireEvent.click(screen.getByRole("button", { name: "Plan again with this choice" }));
      await waitFor(() => expect(plan).toHaveBeenCalledWith({ serverId: "srv1", opId: "op1", rebuild: ["app:s:api"] }));
    });
    it("a refusal that names the app marks it in the picker and takes it off the choice", async () => {
      vi.spyOn(api, "listInPlace").mockResolvedValue([]);
      vi.spyOn(api, "getImportOperation").mockResolvedValue(op([task({}), task({ itemRef: "app:s:api", name: "api" })]));
      const plan = vi.spyOn(api, "planInPlace").mockRejectedValueOnce(new ApiError(422, "takeover_rebuild_needs_side_by_side", "takeover_rebuild_needs_side_by_side", { itemRef: "app:s:web" })).mockResolvedValue(view("PLANNED"));
      mount();
      const picker = await screen.findByTestId("rebuild-picker");
      fireEvent.click(within(picker).getByLabelText("Rebuild web with Tugra and verify"));
      fireEvent.click(screen.getByRole("button", { name: "Plan the takeover" }));
      await screen.findByTestId("rebuild-exclusive");
      const [web] = within(screen.getByTestId("rebuild-picker")).getAllByRole("checkbox") as HTMLInputElement[];
      expect(web.checked).toBe(false);
      expect(web.disabled).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Plan the takeover" }));
      await waitFor(() => expect(plan).toHaveBeenCalledTimes(2));
      expect(plan.mock.calls[1][0]).toEqual({ serverId: "srv1", opId: "op1" });
    });
    it("with no readable import the screen still plans, without the picker", async () => {
      vi.spyOn(api, "listInPlace").mockResolvedValue([]);
      vi.spyOn(api, "getImportOperation").mockRejectedValue(new Error("down"));
      mount();
      await screen.findByRole("button", { name: "Plan the takeover" });
      expect(screen.queryByTestId("rebuild-picker")).toBeNull();
    });
  });

  it("shows a database as a database: how it is checked, whether it passed, and the apps that start after it", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([
      view("SWAPPED", [
        item({ itemRef: "database:s:pg", name: "main", kind: "database", exclusive: true, domains: [], verify: { level: "counts", state: "ok" } }),
        item({ itemRef: "database:s:r", name: "cache", kind: "database", exclusive: true, domains: [], verify: { level: "alive", state: "failed" } }),
        item({ itemRef: "database:s:old", name: "old", kind: "database", skipped: true, issues: ["db_image_differs"], domains: [] }),
        item({ afterSwitch: true, domains: [dom({ tempCheck: "pending", finalCheck: "ok", cert: "issued" })] }),
      ]),
    ]);
    mount();
    const rows = await screen.findAllByTestId("takeover-item");
    expect(within(rows[0]).getByText("Database")).toBeTruthy();
    expect(within(rows[0]).getByText("Same as before (row counts)")).toBeTruthy();
    expect(within(rows[1]).getByText("Differs from before (answers)")).toBeTruthy();
    expect(within(rows[2]).getByText("Left out")).toBeTruthy();
    expect(within(rows[2]).getByText(/another image than the one Coolify runs/)).toBeTruthy();
    expect(within(rows[3]).getByText("Starts after its database")).toBeTruthy();
    expect(screen.getByTestId("takeover-db-rollup").textContent).toBe("2 databases take part (1 left out). Checked the same after the switch: 1.");
    // databases are not counted as apps
    expect(screen.getByTestId("takeover-rollup").textContent).toBe("1 apps (0 left out), 1 domains. Tested: 0. Checked after the switch: 1. New certificates: 1.");
  });
  it("an app with no domain is shown as switched with the others and judged by its container, not as one waiting for a database", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([
      view("SWAPPED", [item({ itemRef: "app:s:w", name: "queue-worker", afterSwitch: true, ready: "ok", domains: [] }), item({ itemRef: "app:s:w2", name: "cron", afterSwitch: true, ready: "failed", domains: [] })]),
    ]);
    mount();
    const rows = await screen.findAllByTestId("takeover-item");
    expect(within(rows[0]).getByText("No domain: switched with the others")).toBeTruthy();
    expect(within(rows[0]).getByText("Container: up")).toBeTruthy();
    expect(within(rows[0]).queryByText("Starts after its database")).toBeNull();
    expect(within(rows[1]).getByText("Container: did not come up")).toBeTruthy();
  });
  it("an app with no domain does not block taking the ports for lack of a test", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("TESTING", [item({ itemRef: "app:s:w", name: "queue-worker", afterSwitch: true, ready: "pending", domains: [] }), item()])]);
    mount();
    expect(await screen.findByRole("button", { name: "Take over the ports" })).toBeTruthy();
  });
  it("names the files of Coolify's proxy that keep the switch from starting, with their hosts", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([
      { ...view("TESTING", [item({})]), proxyConfig: { files: [{ file: "nas.yaml", state: "not_carried", routers: [{ name: "nas", hosts: ["nas.example.com"] }], middlewares: [], certs: 0 }], extraFlags: [], catchall: null } },
    ]);
    mount();
    expect((await screen.findByTestId("takeover-proxy-files")).textContent).toContain("Tugra does not carry: nas.yaml (nas.example.com).");
  });
  it("says whether Coolify's error page for unknown hosts is carried", async () => {
    const spy = vi.spyOn(api, "listInPlace").mockResolvedValue([{ ...view("TESTING", [item({})]), proxyConfig: { files: [], extraFlags: [], catchall: { kind: "503", errorPage: true, pageCarried: true } } }]);
    mount();
    expect((await screen.findByTestId("takeover-proxy-files")).textContent).toContain("Tugra serves a copy of that page.");
    cleanup();
    spy.mockResolvedValue([{ ...view("TESTING", [item({})]), proxyConfig: { files: [], extraFlags: [], catchall: { kind: "503", errorPage: true, pageCarried: false } } }]);
    mount();
    await waitFor(() => expect(screen.getByTestId("takeover-proxy-files").textContent).toContain("could not carry that page, so they get a plain 503."));
  });
  it("a domain whose Coolify certificate is still valid shows it kept (renewed before it ends) and counts it as done", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("VERIFIED", [item({ domains: [dom({ host: "web.example.com", tempCheck: "ok", finalCheck: "ok", cert: "kept" })] })])]);
    mount();
    const rows = await screen.findAllByTestId("takeover-item");
    expect(within(rows[0]).getByText("Coolify's certificate, still valid (renewed before it ends)")).toBeTruthy();
    expect(screen.getByTestId("takeover-rollup").textContent).toContain("Coolify's certificate kept while still valid: 1.");
  });
  it("says per database whether it runs exactly like Coolify's, and names the options that differ (never a value)", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([
      view("TESTING", [
        item({ itemRef: "database:s:r", name: "cache", kind: "database", exclusive: true, domains: [], spec: { state: "same" } }),
        item({ itemRef: "database:s:q", name: "queue", kind: "database", skipped: true, issues: ["db_spec_unaligned"], domains: [], spec: { state: "differs", flags: ["--appendonly", "env:REDIS_USERNAME"] } }),
        item({ itemRef: "database:s:u", name: "unread", kind: "database", skipped: true, issues: ["db_spec_unreadable"], domains: [] }),
      ]),
    ]);
    mount();
    const rows = await screen.findAllByTestId("takeover-item");
    expect(within(rows[0]).getByText("Runs exactly like Coolify's")).toBeTruthy();
    expect(within(rows[1]).getByText(/Differs from Coolify's: --appendonly, env:REDIS_USERNAME/)).toBeTruthy();
    expect(within(rows[1]).getByText(/could not be set to run this database exactly like Coolify's/)).toBeTruthy();
    expect(within(rows[2]).getByText(/could not be read, so Tugra cannot run it the same/)).toBeTruthy();
  });
  it("says per app whether its copy runs exactly like Coolify's container, and names what differs (never a value)", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([
      view("TESTING", [
        item({ itemRef: "app:s:web", name: "web", spec: { state: "same" } }),
        item({ itemRef: "app:s:api", name: "api", skipped: true, issues: ["app_runtime_differs"], spec: { state: "differs", flags: ["env:PORT", "ulimit:nofile"] } }),
      ]),
    ]);
    mount();
    const rows = await screen.findAllByTestId("takeover-item");
    expect(within(rows[0]).getByText("Runs exactly like Coolify's")).toBeTruthy();
    expect(within(rows[1]).getByText(/Differs from Coolify's: env:PORT, ulimit:nofile/)).toBeTruthy();
    expect(within(rows[1]).getByText(/would not run exactly like Coolify's container/)).toBeTruthy();
  });
  it("names the variables Coolify's deploy added to an app so its copy runs the same (never a value)", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("TESTING", [item({ itemRef: "app:s:web", name: "web", spec: { state: "same" }, envCarried: ["COOLIFY_FQDN", "COOLIFY_URL", "HOST"] })])]);
    mount();
    const rows = await screen.findAllByTestId("takeover-item");
    expect(within(rows[0]).getByText("web: Added from Coolify's container so Tugra's copy runs the same: COOLIFY_FQDN, COOLIFY_URL, HOST")).toBeTruthy();
  });
  it("says an item is kept on the exact image Coolify runs by Tugra's own name for it, with the version label when the image has one", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("TESTING", [item({ itemRef: "app:s:search", name: "search", exactImage: { via: "local", version: "v1.35.0" } }), item({ itemRef: "service:s:blog", name: "blog", kind: "service", exactImage: { via: "local", members: ["ghost", "db"] } })])]);
    mount();
    const rows = await screen.findAllByTestId("takeover-item");
    expect(within(rows[0]).getByText(/search: Kept on the exact image Coolify runs \(v1\.35\.0 by its label\)/)).toBeTruthy();
    expect(within(rows[1]).getByText(/blog: Kept on the exact images Coolify runs for: ghost, db/)).toBeTruthy();
    expect(within(rows[0]).queryByText(/\{version\}|\{names\}/)).toBeNull();
  });
  it("an app that starts after its database does not block taking the ports for lack of a test", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("TESTING", [item({ afterSwitch: true, domains: [dom({ tempCheck: "pending" })] }), item({ itemRef: "database:s:pg", name: "main", kind: "database", exclusive: true, domains: [], verify: { level: "counts", state: "pending" } })])]);
    mount();
    expect(await screen.findByRole("button", { name: "Take over the ports" })).toBeTruthy();
  });

  it("names what a service's container runs differently from Coolify's on the member, as a warning; before the compare it says what is not carried", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([
      view("SWAPPED", [
        item({ itemRef: "service:s:blog", name: "blog", kind: "service", exclusive: true, members: [{ name: "db", ready: "ok", spec: { state: "same" } }, { name: "ghost", ready: "ok", spec: { state: "differs", flags: ["cap-add", "env:SERVICE_URL_GHOST"] } }], domains: [dom({ host: "blog.example.com", finalCheck: "ok", cert: "kept" })] }),
        item({ itemRef: "service:s:q", name: "queue", kind: "service", exclusive: true, domains: [], members: [{ name: "q", ready: "pending" }] }),
      ]),
    ]);
    mount();
    const rows = await screen.findAllByTestId("takeover-item");
    expect(within(rows[0]).getByText("Runs like Coolify's")).toBeTruthy();
    expect(within(rows[0]).getByText("Runs differently from Coolify's")).toBeTruthy();
    expect(within(rows[0]).getByText(/ghost: Differs from Coolify's: cap-add, env:SERVICE_URL_GHOST/)).toBeTruthy();
    expect(within(rows[0]).queryByTestId("takeover-service-runtime")).toBeNull();
    expect(within(rows[1]).getByTestId("takeover-service-runtime").textContent).toMatch(/is not carried/);
    // renewing a certificate may serve the proxy's default one for a while: the page says so
    expect(screen.getByTestId("takeover-cert-renew").textContent).toMatch(/default certificate/);
  });

  it("shows a service as a service: its containers in start order with whether each is up, a database among them, and the roll-up; a left-out service says why", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([
      view("SWAPPED", [
        item({
          itemRef: "service:s:blog",
          name: "blog",
          kind: "service",
          exclusive: true,
          members: [
            { name: "db", ready: "ok", verify: { level: "counts", state: "ok" } },
            { name: "ghost", ready: "failed" },
          ],
          domains: [dom({ host: "blog.example.com", tempCheck: "pending", finalCheck: "ok", cert: "issued" })],
        }),
        item({ itemRef: "service:s:old", name: "old", kind: "service", skipped: true, issues: ["service_member_unmapped", "service_image_moved"], domains: [] }),
      ], { failureCode: "service_not_ready" }),
    ]);
    mount();
    const rows = await screen.findAllByTestId("takeover-item");
    expect(within(rows[0]).getByText("Service")).toBeTruthy();
    expect(within(rows[0]).getByText("Switched, not tested alongside")).toBeTruthy();
    const members = within(rows[0]).getAllByTestId("takeover-member");
    expect(members.map((m) => m.textContent)).toEqual(["dbUpSame as before (row counts)", "ghostNot ready"]);
    expect(within(rows[0]).getByText("blog.example.com")).toBeTruthy();
    expect(within(rows[1]).getByText("Left out")).toBeTruthy();
    expect(within(rows[1]).getByText(/has no part for/)).toBeTruthy();
    expect(within(rows[1]).getByText(/now points at another image/)).toBeTruthy();
    expect(within(rows[1]).queryByTestId("takeover-member")).toBeNull();
    expect(screen.getByTestId("takeover-service-rollup").textContent).toBe("1 services take part (1 left out). Every container up and checked: 0.");
    // services are not counted as apps, their domain is counted with the rest
    expect(screen.getByTestId("takeover-rollup").textContent).toBe("0 apps (0 left out), 1 domains. Tested: 0. Checked after the switch: 1. New certificates: 1.");
    expect(screen.getByRole("alert").textContent).toMatch(/containers did not come up ready/);
  });
  it("names the credential variables a service was left out for, and says why", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([
      view("TESTING", [item({ itemRef: "service:s:search", name: "search", kind: "service", skipped: true, issues: ["service_env_differs"], spec: { state: "differs", flags: ["env:MEILI_MASTER_KEY"] }, domains: [] })]),
    ]);
    mount();
    const rows = await screen.findAllByTestId("takeover-item");
    expect(within(rows[0]).getByText(/another key or password than Coolify's containers have/)).toBeTruthy();
    expect(within(rows[0]).getByText(/env:MEILI_MASTER_KEY/)).toBeTruthy();
  });
  it("a service that shares data and serves nothing publicly does not block taking the ports", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("TESTING", [item({ itemRef: "service:s:q", name: "queue", kind: "service", exclusive: true, domains: [], members: [{ name: "q", ready: "pending" }] })])]);
    mount();
    expect(await screen.findByRole("button", { name: "Take over the ports" })).toBeTruthy();
  });
  it("a service's containers are laid out in a wrapping row so a narrow screen never scrolls sideways", async () => {
    vi.spyOn(api, "listInPlace").mockResolvedValue([view("PLANNED", [item({ itemRef: "service:s:q", name: "queue", kind: "service", exclusive: true, domains: [], members: [{ name: "q", ready: "pending" }] })])]);
    mount();
    const member = await screen.findByTestId("takeover-member");
    expect(member.style.flexWrap).toBe("wrap");
  });
  it("says what the hub is doing on the server while it works, and nothing between two steps", async () => {
    const spy = vi.spyOn(api, "listInPlace").mockResolvedValue([view("TESTING", [item()], { phase: { code: "starting", name: "web" } })]);
    const first = mount();
    expect(await screen.findByRole("progressbar", { name: "Now: starting web beside Coolify" })).toBeTruthy();
    first.unmount();
    qc.clear(); // or the second mount first shows the answer the first one had
    spy.mockResolvedValue([view("TESTING", [item()], { phase: null })]);
    mount();
    // the answer of the first mount is on the screen until the new one is read
    await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
    expect(screen.getByTestId("takeover-rollup")).toBeTruthy();
  });
});
