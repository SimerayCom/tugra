"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import { relativeTime } from "../lib/fleet";
import { useT } from "../i18n/provider";
import type { FleetJobSummary } from "../lib/types";
import { ProgressRun } from "./progress-run";
import { Btn, Card } from "./ui";

const KINDS = ["patch-check", "patch-apply"];

/** One job's lines, followed live while it runs. */
function FleetRunDetail({ id }: { id: string }) {
  const t = useT();
  const job = useQuery({
    queryKey: ["fleet-job", id],
    queryFn: () => api.getFleetJob<{ error?: string }>(id),
    refetchInterval: (q) => (q.state.data?.finishedAt ? false : 2000),
    retry: false,
  });
  const servers = useQuery({ queryKey: ["servers", "fleet-runs"], queryFn: () => api.listServers(), retry: false });
  if (job.isError) return <p role="alert" style={{ fontSize: 12, color: "var(--c-r)", margin: "8px 0 0" }}>{t("progressRun.runGone")}</p>;
  if (!job.data) return null;
  return (
    <div style={{ marginTop: 8 }}>
      <ProgressRun
        job={job.data}
        nameOf={(sid) => servers.data?.find((s) => s.id === sid)?.name ?? sid}
        resultOf={(it) => (it.result?.error ? { text: t(`progressRun.state_${it.state}`), tone: "bad", detail: it.result.error.slice(0, 300) } : null)}
      />
    </div>
  );
}

/**
 * The background fleet jobs the person started in the last day, running or finished, each opening into its live view. Nothing
 * is shown when there are none.
 */
export function FleetRuns() {
  const t = useT();
  const [open, setOpen] = useState<string | null>(null);
  const { data } = useQuery({
    queryKey: ["fleet-jobs"],
    queryFn: () => api.listFleetJobs(),
    refetchInterval: (q) => (Array.isArray(q.state.data) && q.state.data.some((j) => !j.finishedAt) ? 3000 : false),
    retry: false,
  });
  const jobs: FleetJobSummary[] = Array.isArray(data) ? data : [];
  if (jobs.length === 0) return null;
  const kind = (k: string) => (KINDS.includes(k) ? t(`progressRun.kind_${k}`) : k);
  return (
    <section aria-label={t("progressRun.runsTitle")} style={{ marginBottom: 22 }}>
      <h2 style={{ fontSize: 15, fontWeight: 700, margin: "0 0 8px" }}>{t("progressRun.runsTitle")}</h2>
      <Card style={{ padding: "4px 14px" }}>
        {jobs.map((j, i) => (
          <div key={j.id} style={{ padding: "10px 0", borderTop: i ? "1px solid var(--c-bd)" : "none" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 13 }}>
              <strong style={{ minWidth: 0 }}>{kind(j.kind)}</strong>
              <span style={{ color: "var(--c-tx3)", fontSize: 12 }}>{relativeTime(j.createdAt)}</span>
              <span style={{ color: j.failed > 0 ? "var(--c-r)" : "var(--c-tx2)", fontSize: 12 }}>
                {t(j.finishedAt ? "progressRun.finished" : "progressRun.progress", { done: j.done, total: j.total })}
                {j.failed > 0 ? ` · ${t("progressRun.failed", { n: j.failed })}` : ""}
              </span>
              <span style={{ marginLeft: "auto" }}>
                <Btn variant="ghost" aria-expanded={open === j.id} aria-label={t(open === j.id ? "progressRun.hideRun" : "progressRun.showRun", { name: kind(j.kind) })} onClick={() => setOpen(open === j.id ? null : j.id)}>
                  {t(open === j.id ? "progressRun.hide" : "progressRun.show")}
                </Btn>
              </span>
            </div>
            {open === j.id && <FleetRunDetail id={j.id} />}
          </div>
        ))}
      </Card>
    </section>
  );
}
