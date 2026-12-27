"use client";

import { useContext, useEffect, useState, type ReactNode } from "react";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { useT } from "../i18n/provider";
import { api } from "../lib/api";
import { ProgressView, type RunResult } from "./progress-view";
import { StopRun } from "./stop-run";
import type { BulkOperation, FleetJob, FleetJobItem } from "../lib/types";

export type { RunResult } from "./progress-view";

const storeKey = (kind: string) => `tugra.fleetJob.${kind}`;
/** A finished run is brought back by a later visit for a day; after that it is only in the list of runs. */
const SUMMARY_MS = 24 * 3600_000;

// The Servers table also renders without a query client (tests, embeds).
let spare: QueryClient | null = null;
const spareClient = () => (spare ??= new QueryClient());

/**
 * Follow a background fleet job: the id is kept in localStorage per kind, so closing the window or reloading the page picks the
 * same job up again (the job runs in the hub either way). Polls every 2 s until the job ends, also over a hub restart; the last state
 * stays readable until it is dismissed.
 */
export function useFleetJob<R>(kind: string) {
  const qc = useContext(QueryClientContext) ?? spareClient();
  const [jobId, setJobId] = useState<string | null>(null);
  useEffect(() => {
    try {
      setJobId(window.localStorage.getItem(storeKey(kind)));
    } catch {
      /* storage blocked: the job is only followed while this window is open */
    }
  }, [kind]);
  const q = useQuery({
    queryKey: ["fleet-job", jobId],
    queryFn: () => api.getFleetJob<R>(jobId as string),
    enabled: !!jobId,
    refetchInterval: (query) => (query.state.data && (query.state.data as FleetJob<R>).finishedAt ? false : 2000),
    retry: 2,
  }, qc);
  const begin = (job: FleetJob<R>) => {
    try {
      window.localStorage.setItem(storeKey(kind), job.id);
    } catch {
      /* ignore */
    }
    qc.setQueryData(["fleet-job", job.id], job);
    void qc.invalidateQueries({ queryKey: ["fleet-jobs"] });
    setJobId(job.id);
  };
  const forget = () => {
    try {
      window.localStorage.removeItem(storeKey(kind));
    } catch {
      /* ignore */
    }
    setJobId(null);
  };
  // A job that is gone (expired, or started by someone else) or long finished is forgotten. A hub that does not answer is not a gone job.
  const gone = q.isError && (q.error as { status?: number }).status === 404;
  const old = !!q.data?.finishedAt && Date.now() - Date.parse(q.data.finishedAt) > SUMMARY_MS;
  useEffect(() => {
    if (gone || old) forget();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone, old]);
  return { job: (jobId && !old ? q.data : undefined) ?? null, begin, forget, loading: !!jobId && q.isLoading };
}

/** The hub's own words for a run its starter stopped; shown in the panel's language instead. */
const STOPPED_REASON = "stopped on request";

/** A fleet job in the shared live view (ProgressView): one line per server, and a way to stop it while servers still wait. */
export function ProgressRun<R>({ job, nameOf, resultOf, title, footer }: {
  job: FleetJob<R>;
  nameOf: (id: string) => string;
  resultOf: (item: FleetJobItem<R>) => RunResult | null;
  /** For a run of one server: what runs, in place of "0 of 1 done", until it ends. */
  title?: string;
  footer?: ReactNode;
}) {
  const t = useT();
  // a result that was left out is not a failure, and the caller's own words for a missing one would call it that
  const said = (it: FleetJobItem<R>): RunResult | null => (it.withheld ? { text: t("progressRun.withheld"), tone: "muted" } : resultOf(it));
  return (
    <ProgressView
      title={job.finishedAt ? undefined : title}
      indeterminate={!!title && !job.finishedAt}
      data={{
        items: job.items.map((it) => ({
          id: it.serverId,
          name: nameOf(it.serverId),
          state: it.state,
          stage: it.stage,
          startedAt: it.startedAt,
          finishedAt: it.finishedAt,
          log: it.log,
          result: it.state === "done" || it.state === "failed" ? said(it) : null,
        })),
        total: job.total,
        done: job.done,
        failed: job.failed,
        skipped: job.skipped.length,
        startedAt: job.createdAt,
        finishedAt: job.finishedAt,
        haltedReason: job.stoppedAt && job.haltedReason === STOPPED_REASON ? undefined : job.haltedReason,
        stopped: !!job.stoppedAt,
        staged: !!job.stages && job.stages.length > 1,
      }}
      footer={
        <>
          <StopRun job={job} />
          {footer}
        </>
      }
    />
  );
}

/** A /bulk command run (its own task list) seen as a fleet job, so it shows in the same live view. */
export function bulkOpAsJob(op: BulkOperation, startedAt: string): FleetJob {
  const state = (s: string, code: number | null): FleetJobItem["state"] =>
    s === "PENDING" ? "pending" : s === "RUNNING" ? "running" : s === "SKIPPED" ? "halted" : s === "DONE" && (code ?? 0) === 0 ? "done" : "failed";
  const items = op.tasks.map((t) => ({ serverId: t.serverId, state: state(t.status, t.exitCode), ...(t.withheld ? { withheld: true } : {}) }));
  const ended = items.filter((i) => i.state !== "pending" && i.state !== "running").length;
  // the last task's own end, so a run reopened later does not count the time the window was closed
  const last = op.tasks.reduce((n, t) => Math.max(n, t.finishedAt ? Date.parse(t.finishedAt) : 0), 0);
  return {
    id: op.id,
    kind: "bulk-command",
    createdAt: startedAt,
    finishedAt: items.length > 0 && ended === items.length ? new Date(last || Date.now()).toISOString() : undefined,
    total: items.length,
    done: ended,
    failed: items.filter((i) => i.state === "failed").length,
    skipped: [],
    items,
    ...(op.cancelRequestedAt ? { stoppedAt: op.cancelRequestedAt } : {}),
  };
}
