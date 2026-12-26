import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { api } from "../lib/api";
import { scannable, useBulkScan } from "./scan-bulk";
import { scanQueryKey } from "./server-scan-card";
import type { FleetJob, ServerView } from "../lib/types";

const srv = (id: string, over: Partial<ServerView> = {}) =>
  ({ id, name: id, status: "ONLINE", canOps: true, canWrite: true, capabilities: ["bulk"], ...over }) as unknown as ServerView;

describe("bulk scan", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("only targets selected, online servers the caller can operate that grant the bulk capability", () => {
    const all = [srv("a"), srv("b", { status: "OFFLINE" }), srv("c", { canOps: false }), srv("d", { capabilities: [] }), srv("e")];
    expect(scannable(all, ["a", "b", "c", "d"]).map((s) => s.id)).toEqual(["a"]);
  });

  const job = (over: Partial<FleetJob> = {}): FleetJob => ({
    id: "j1", kind: "server-scan", createdAt: new Date().toISOString(), total: 2, done: 0, failed: 0, skipped: [],
    items: [{ serverId: "a", state: "running" }, { serverId: "b", state: "pending" }],
    ...over,
  });
  const ended = () => job({
    finishedAt: new Date().toISOString(), done: 2, failed: 1,
    items: [{ serverId: "a", state: "done", result: { containers: 3 } }, { serverId: "b", state: "failed", result: { error: "agent offline" } }],
  });
  const hook = (onEnd?: (o: { ok: number; failed: number }) => void) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return { qc, ...renderHook(() => useBulkScan(onEnd), { wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> }) };
  };

  it("hands the scan to the hub and tells its outcome once, with the scanned servers' cards refreshed", async () => {
    const start = vi.spyOn(api, "startServerScans").mockResolvedValue(job());
    vi.spyOn(api, "getFleetJob").mockResolvedValue(ended() as never);
    const onEnd = vi.fn();
    const { qc, result } = hook(onEnd);
    const refreshed = vi.spyOn(qc, "invalidateQueries");
    await act(async () => { await result.current.run([srv("a"), srv("b")]); });
    expect(start).toHaveBeenCalledWith(["a", "b"]);
    await waitFor(() => expect(onEnd).toHaveBeenCalledWith({ ok: 1, failed: 1 }));
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(refreshed).toHaveBeenCalledWith({ queryKey: scanQueryKey("a") });
    expect(refreshed).not.toHaveBeenCalledWith({ queryKey: scanQueryKey("b") });
    expect(result.current.progress).toBeNull();
  });

  it("a scan started before the page was left is found again", async () => {
    window.localStorage.setItem("tugra.fleetJob.server-scan", "j1");
    vi.spyOn(api, "getFleetJob").mockResolvedValue(job({ done: 1 }) as never);
    const { result } = hook();
    await waitFor(() => expect(result.current.progress).toEqual({ done: 1, total: 2 }));
  });

  it("one that ended in the meantime is shown, not announced", async () => {
    window.localStorage.setItem("tugra.fleetJob.server-scan", "j1");
    vi.spyOn(api, "getFleetJob").mockResolvedValue(ended() as never);
    const onEnd = vi.fn();
    const { result } = hook(onEnd);
    await waitFor(() => expect(result.current.job?.done).toBe(2));
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("a hub that refuses the scan leaves nothing running", async () => {
    vi.spyOn(api, "startServerScans").mockRejectedValue(new Error("no"));
    const { result } = hook();
    await act(async () => { await expect(result.current.run([srv("a")])).rejects.toThrow("no"); });
    expect(result.current.progress).toBeNull();
    expect(result.current.job).toBeNull();
  });
});
