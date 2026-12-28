import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nProvider } from "../i18n/provider";
import { api } from "../lib/api";
import { followedBy, newRunKey } from "../lib/run-key";
import type { RunProgress } from "../lib/types";
import { FollowedRun, useFollowedRun } from "./followed-run";

const now = () => new Date().toISOString();
const view = (over: Partial<RunProgress> = {}): RunProgress => ({
  kind: "import.kuma",
  startedAt: now(),
  total: 3,
  done: 1,
  failed: 0,
  items: [
    { id: "a", name: "alpha", state: "done" },
    { id: "b", name: "beta", state: "running" },
    { id: "c", name: "gamma", state: "pending" },
  ],
  ...over,
});

let key = "";
function Page({ pending = false }: { pending?: boolean }) {
  const run = useFollowedRun("import.kuma");
  return (
    <>
      <button onClick={() => { key = run.begin(); }}>go</button>
      <button onClick={run.refused}>refuse</button>
      <FollowedRun run={run} title="Import running" pending={pending} />
    </>
  );
}
const show = (pending?: boolean) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider><Page pending={pending} /></I18nProvider>
    </QueryClientProvider>,
  );

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("run key", () => {
  it("makes a v4 UUID without crypto.randomUUID and sends it as a header", () => {
    const k = newRunKey();
    expect(k).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(followedBy(k)).toEqual({ headers: { "x-run-key": k } });
    expect(followedBy()).toEqual({});
  });
});

describe("FollowedRun", () => {
  it("shows the count, the bar and each line of the request it follows", async () => {
    const ask = vi.spyOn(api, "getRunProgress").mockResolvedValue(view());
    show(true);
    fireEvent.click(screen.getByText("go"));
    expect(await screen.findByText("1 of 3 done")).toBeTruthy();
    expect(ask).toHaveBeenCalledWith(key);
    for (const n of ["alpha", "beta", "gamma"]) expect(screen.getByText(n)).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("1");
  });

  it("picks the run up again after a reload, and says what failed when it ends", async () => {
    localStorage.setItem("tugra.run.import.kuma", JSON.stringify({ key: "k-1", at: Date.now() }));
    vi.spyOn(api, "getRunProgress").mockResolvedValue(view({ finishedAt: now(), done: 3, failed: 1, items: [{ id: "a", name: "alpha", state: "failed", error: "address refused" }] }));
    show();
    expect(await screen.findByText("address refused")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByTestId("followed-run")).toBeNull());
    expect(localStorage.getItem("tugra.run.import.kuma")).toBeNull();
  });

  it("goes back to the run that is still going when a second request is refused", async () => {
    localStorage.setItem("tugra.run.import.kuma", JSON.stringify({ key: "k-1", at: Date.now() }));
    vi.spyOn(api, "getRunProgress").mockImplementation(async (k) => {
      if (k === "k-1") return view();
      throw Object.assign(new Error("not found"), { status: 404 });
    });
    show();
    expect(await screen.findByText("alpha")).toBeTruthy();
    fireEvent.click(screen.getByText("go"));
    expect(screen.queryByText("alpha")).toBeNull();
    fireEvent.click(screen.getByText("refuse"));
    expect(await screen.findByText("alpha")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("tugra.run.import.kuma")!).key).toBe("k-1");
  });

  it("says when the hub restarted in the middle", async () => {
    localStorage.setItem("tugra.run.import.kuma", JSON.stringify({ key: "k-1", at: Date.now() }));
    vi.spyOn(api, "getRunProgress").mockResolvedValue(view({ finishedAt: now(), interrupted: true, items: [{ id: "a", name: "alpha", state: "done" }, { id: "c", name: "gamma", state: "halted" }] }));
    show();
    expect((await screen.findByRole("alert")).textContent).toContain("The hub restarted");
  });

  it("shows the moving bar until the hub has written the run down, and forgets a run nobody knows", async () => {
    vi.spyOn(api, "getRunProgress").mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));
    const { unmount } = show(true);
    fireEvent.click(screen.getByText("go"));
    await waitFor(() => expect(api.getRunProgress).toHaveBeenCalled());
    expect(screen.getByText("Import running")).toBeTruthy();
    expect(localStorage.getItem("tugra.run.import.kuma")).not.toBeNull();
    unmount();
    localStorage.setItem("tugra.run.import.kuma", JSON.stringify({ key: "old", at: Date.now() - 10 * 60_000 }));
    await act(async () => { show(); });
    await waitFor(() => expect(localStorage.getItem("tugra.run.import.kuma")).toBeNull());
  });
});
