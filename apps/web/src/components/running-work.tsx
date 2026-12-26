"use client";

import Link from "next/link";
import { Loader2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import { runKindName } from "../lib/fleet-run";
import { useT } from "../i18n/provider";
import type { FleetJobSummary } from "../lib/types";
import { ProgressBar } from "./progress-view";

/**
 * On every page: the background runs the person started that are still going, with the way back to them after their window was closed.
 * Nothing is shown when none runs.
 */
export function RunningWork() {
  const t = useT();
  const { data } = useQuery({
    queryKey: ["fleet-jobs"],
    queryFn: () => api.listFleetJobs(),
    refetchInterval: (q) => (Array.isArray(q.state.data) && q.state.data.some((j) => !j.finishedAt) ? 3000 : 60_000),
    retry: false,
  });
  const running = (Array.isArray(data) ? (data as FleetJobSummary[]) : []).filter((j) => j.id && !j.finishedAt);
  if (running.length === 0) return null;
  const first = running[0]!;
  const name = runKindName(t, first.kind);
  const progress = t("progressRun.progress", { done: first.done, total: first.total });
  return (
    <div data-testid="running-work" style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "6px 18px", borderBottom: "1px solid var(--c-bd)", fontSize: 13, color: "var(--c-tx2)" }}>
      <Loader2 size={14} aria-hidden style={{ color: "var(--c-run)", flex: "none", animation: "spin 1s linear infinite" }} />
      <strong style={{ color: "var(--c-tx)" }}>{name}</strong>
      <span style={{ fontVariantNumeric: "tabular-nums" }}>{progress}</span>
      {first.failed > 0 && <span style={{ color: "var(--c-r)" }}>{t("progressRun.failed", { n: first.failed })}</span>}
      <ProgressBar value={first.done} max={first.total} label={`${name}: ${progress}`} color="var(--c-run)" height={4} style={{ flex: "1 1 80px", maxWidth: 200 }} />
      {running.length > 1 && <span style={{ color: "var(--c-tx3)" }}>{t("progressRun.moreRuns", { n: running.length - 1 })}</span>}
      <Link href="/audit#runs" className="tg-link" style={{ marginLeft: "auto" }}>{t("progressRun.openRuns")}</Link>
    </div>
  );
}
