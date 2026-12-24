"use client";

import { useContext, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { ServerView } from "../lib/types";
import { scanQueryKey } from "./server-scan-card";
import type { ProgressState } from "./progress-view";

/** One server's line of a bulk scan, as it happens. */
export interface ScanLine {
  id: string;
  name: string;
  state: ProgressState;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}
export interface ScanReport {
  lines: ScanLine[];
  startedAt: string;
  finishedAt?: string;
}

/** Servers a bulk scan can run on: writable, online, with the "bulk" capability the scan uses. */
export function scannable(servers: ServerView[], ids: Iterable<string>): ServerView[] {
  const want = new Set(ids);
  return servers.filter((s) => want.has(s.id) && s.canOps && s.status === "ONLINE" && (s.capabilities ?? []).includes("bulk"));
}

/**
 * Scan many servers from the Servers list: two at a time (the hub serialises per server anyway and each scan starts
 * a short helper container on the host), each result written into that server's cached scan so the server page shows
 * it at once. Never throws; returns how many succeeded / failed.
 */
export function useBulkScan(concurrency = 2) {
  // Optional: the Servers table also renders outside a query client (tests, embeds); results are then just not cached.
  const qc = useContext(QueryClientContext);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  // the lines of the last scan; it stays as the summary until dismissed
  const [report, setReport] = useState<ScanReport | null>(null);
  const mark = (id: string, patch: Partial<ScanLine>) => setReport((r) => r && { ...r, lines: r.lines.map((l) => (l.id === id ? { ...l, ...patch } : l)) });
  const run = async (targets: ServerView[]): Promise<{ ok: number; failed: number }> => {
    let next = 0;
    let ok = 0;
    let failed = 0;
    setProgress({ done: 0, total: targets.length });
    setReport({ startedAt: new Date().toISOString(), lines: targets.map((s) => ({ id: s.id, name: s.name, state: "pending" })) });
    const worker = async () => {
      while (next < targets.length) {
        const s = targets[next++];
        mark(s.id, { state: "running", startedAt: new Date().toISOString() });
        try {
          const view = await api.runServerScan(s.id);
          qc?.setQueryData(scanQueryKey(s.id), view);
          ok++;
          mark(s.id, { state: "done", finishedAt: new Date().toISOString() });
        } catch (e) {
          failed++;
          mark(s.id, { state: "failed", finishedAt: new Date().toISOString(), error: e instanceof Error ? e.message : undefined });
        }
        setProgress({ done: ok + failed, total: targets.length });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
    setProgress(null);
    setReport((r) => r && { ...r, finishedAt: new Date().toISOString() });
    return { ok, failed };
  };
  return { run, progress, report, clear: () => setReport(null) };
}
