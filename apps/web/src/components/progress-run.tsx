"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, CircleDashed, Loader2, XCircle } from "lucide-react";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import type { BulkOperation, FleetJob, FleetJobItem } from "../lib/types";

const storeKey = (kind: string) => `tugra.fleetJob.${kind}`;

/**
 * Follow a background fleet job: the id is kept in localStorage per kind, so closing the window or reloading the page picks the
 * same job up again (the job runs in the hub either way). Polls every 2 s until the job ends; the last state stays readable.
 */
export function useFleetJob<R>(kind: string) {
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
  });
  const begin = (job: FleetJob<R>) => {
    try {
      window.localStorage.setItem(storeKey(kind), job.id);
    } catch {
      /* ignore */
    }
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
  // a job that is gone (expired after a day, or started by someone else) is forgotten instead of shown as an error
  useEffect(() => {
    if (q.isError) forget();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.isError]);
  return { job: (jobId ? q.data : undefined) ?? null, begin, forget, loading: !!jobId && q.isLoading };
}

function seconds(from?: string, to?: string): number | null {
  if (!from) return null;
  const end = to ? Date.parse(to) : Date.now();
  return Math.max(0, Math.round((end - Date.parse(from)) / 1000));
}

function fmtDur(s: number | null): string {
  if (s == null) return "";
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** One line's result as the caller words it: text and a tone. */
export interface RunResult {
  text: string;
  tone?: "ok" | "warn" | "bad" | "muted";
  detail?: string;
}

const TONE: Record<NonNullable<RunResult["tone"]>, string> = { ok: "var(--c-g)", warn: "var(--c-am)", bad: "var(--c-r)", muted: "var(--c-tx3)" };

/**
 * Live progress of a long, many-item run: "X of N", a bar, the time so far, and one line per item (waiting, running, done,
 * failed) with its own duration and short result. When the run ends, the same view is the summary (it stays until dismissed).
 */
export function ProgressRun<R>({ job, nameOf, resultOf, footer }: {
  job: FleetJob<R>;
  nameOf: (id: string) => string;
  resultOf: (item: FleetJobItem<R>) => RunResult | null;
  footer?: ReactNode;
}) {
  const t = useT();
  const [, tick] = useState(0);
  useEffect(() => {
    if (job.finishedAt) return;
    const h = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(h);
  }, [job.finishedAt]);
  const pct = job.total ? Math.round((job.done / job.total) * 100) : 100;
  const running = job.items.filter((i) => i.state === "running").length;
  const order = { running: 0, failed: 1, pending: 2, halted: 3, done: 4 } as const;
  const staged = !!job.stages && job.stages.length > 1;
  // a staged run reads in its own order (canary, groups, hub last); a flat run puts what is moving on top
  const items = staged ? [...job.items].sort((a, b) => (a.stage ?? 0) - (b.stage ?? 0)) : [...job.items].sort((a, b) => order[a.state] - order[b.state]);
  const stageLabel = (n: number) => (n === 0 ? t("progressRun.canary") : t("progressRun.stage", { n }));
  return (
    <div data-testid="progress-run">
      <div role="status" aria-live="polite" style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", fontSize: 13, marginBottom: 6 }}>
        <strong>{job.finishedAt ? t("progressRun.finished", { done: job.done, total: job.total }) : t("progressRun.progress", { done: job.done, total: job.total })}</strong>
        {running > 0 && <span style={{ color: "var(--c-tx3)" }}>{t("progressRun.running", { n: running })}</span>}
        {job.failed > 0 && <span style={{ color: "var(--c-r)", fontWeight: 600 }}>{t("progressRun.failed", { n: job.failed })}</span>}
        {job.skipped.length > 0 && <span style={{ color: "var(--c-tx3)" }}>{t("progressRun.skipped", { n: job.skipped.length })}</span>}
        <span style={{ marginLeft: "auto", color: "var(--c-tx3)", fontVariantNumeric: "tabular-nums" }}>{fmtDur(seconds(job.createdAt, job.finishedAt))}</span>
      </div>
      <div role="progressbar" aria-valuemin={0} aria-valuemax={job.total} aria-valuenow={job.done} aria-label={t("progressRun.progress", { done: job.done, total: job.total })} style={{ height: 6, borderRadius: 3, background: "var(--c-el)", overflow: "hidden", marginBottom: 10 }}>
        <div style={{ width: `${pct}%`, height: "100%", background: job.failed > 0 ? "var(--c-am)" : "var(--c-g)", transition: "width 0.3s" }} />
      </div>
      {job.haltedReason && (
        <div role="alert" data-testid="progress-halted" style={{ fontSize: 12, color: "var(--c-r)", marginBottom: 8 }}>{t("progressRun.halted", { reason: job.haltedReason })}</div>
      )}
      <div style={{ maxHeight: 280, overflowY: "auto" }}>
        {items.map((it) => {
          const r = it.state === "done" || it.state === "failed" ? resultOf(it) : null;
          const Icon = it.state === "running" ? Loader2 : it.state === "done" ? CheckCircle2 : it.state === "failed" ? XCircle : CircleDashed;
          const color = it.state === "done" ? "var(--c-g)" : it.state === "failed" ? "var(--c-r)" : it.state === "running" ? "var(--c-lapis)" : "var(--c-tx3)";
          const first = staged && it.stage !== undefined && items.find((x) => x.stage === it.stage) === it;
          return (
            <div key={it.serverId}>
            {first && <div style={{ fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em", color: "var(--c-tx3)", padding: "8px 0 2px" }}>{stageLabel(it.stage ?? 0)}</div>}
            <div data-state={it.state} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12, padding: "6px 0", borderTop: "1px solid var(--c-bd)" }}>
              <Icon size={14} aria-hidden style={{ color, flex: "none", animation: it.state === "running" ? "spin 1s linear infinite" : undefined }} />
              <span style={{ fontWeight: 600, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "45%" }}>{nameOf(it.serverId)}</span>
              <span style={{ color: r?.tone ? TONE[r.tone] : "var(--c-tx3)" }}>{r ? r.text : t(`progressRun.state_${it.state}`)}</span>
              <span style={{ marginLeft: "auto", color: "var(--c-tx3)", fontVariantNumeric: "tabular-nums" }}>{fmtDur(seconds(it.startedAt, it.finishedAt))}</span>
              {r?.detail && <span style={{ flexBasis: "100%", fontSize: 11, color: "var(--c-tx3)", overflowWrap: "anywhere" }}>{r.detail}</span>}
            </div>
            </div>
          );
        })}
      </div>
      {footer}
    </div>
  );
}

/** A /bulk command run (its own task list) seen as a fleet job, so it shows in the same live view. */
export function bulkOpAsJob(op: BulkOperation, startedAt: string): FleetJob {
  const state = (s: string, code: number | null): FleetJobItem["state"] =>
    s === "PENDING" ? "pending" : s === "RUNNING" ? "running" : s === "SKIPPED" ? "halted" : s === "DONE" && (code ?? 0) === 0 ? "done" : "failed";
  const items = op.tasks.map((t) => ({ serverId: t.serverId, state: state(t.status, t.exitCode) }));
  const ended = items.filter((i) => i.state !== "pending" && i.state !== "running").length;
  return {
    id: op.id,
    kind: "bulk-command",
    createdAt: startedAt,
    finishedAt: items.length > 0 && ended === items.length ? new Date().toISOString() : undefined,
    total: items.length,
    done: ended,
    failed: items.filter((i) => i.state === "failed").length,
    skipped: [],
    items,
  };
}
