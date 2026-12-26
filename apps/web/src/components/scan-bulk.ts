"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { ServerView } from "../lib/types";
import { useFleetJob } from "./progress-run";
import { scanQueryKey } from "./server-scan-card";

/** Servers a bulk scan can run on: writable, online, with the "bulk" capability the scan uses. */
export function scannable(servers: ServerView[], ids: Iterable<string>): ServerView[] {
  const want = new Set(ids);
  return servers.filter((s) => want.has(s.id) && s.canOps && s.status === "ONLINE" && (s.capabilities ?? []).includes("bulk"));
}

/**
 * Scan many servers from the Servers list. The hub runs it in the background, so it goes on when the page is left and is picked up again
 * by the next visit. `onEnd` hears the outcome of a scan that ends while this page is open.
 */
export function useBulkScan(onEnd?: (outcome: { ok: number; failed: number }) => void) {
  const qc = useContext(QueryClientContext);
  const { job, begin, forget } = useFleetJob("server-scan");
  const [starting, setStarting] = useState(0);
  const watched = useRef<string | null>(null);
  const ended = useRef(onEnd);
  ended.current = onEnd;
  useEffect(() => {
    if (!job) return;
    if (!job.finishedAt) {
      watched.current = job.id;
      return;
    }
    if (watched.current !== job.id) return;
    watched.current = null;
    for (const it of job.items) if (it.state === "done") void qc?.invalidateQueries({ queryKey: scanQueryKey(it.serverId) });
    ended.current?.({ ok: job.done - job.failed, failed: job.failed });
  }, [job, qc]);

  /** Throws when the hub does not take the scan. */
  const run = async (targets: ServerView[]): Promise<void> => {
    setStarting(targets.length);
    try {
      const started = await api.startServerScans(targets.map((s) => s.id));
      watched.current = started.id;
      begin(started);
    } finally {
      setStarting(0);
    }
  };
  const progress = starting ? { done: 0, total: starting } : job && !job.finishedAt ? { done: job.done, total: job.total } : null;
  return { run, progress, job, clear: forget };
}
