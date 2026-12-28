"use client";

import { useParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ErrorState } from "../../../../components/error-state";
import { PageHeader } from "../../../../components/page-header";
import { useToast } from "../../../../components/toast";
import { OpProgress } from "../../../../components/progress-view";
import { Btn, SectionCard, Spinner } from "../../../../components/ui";
import { useT } from "../../../../i18n/provider";
import { api, ApiError } from "../../../../lib/api";
import { formatDateTime } from "../../../../lib/format-time";
import { formatSeconds, testRunActive, testRunSeconds, testRunStatus } from "../../../../lib/test-runs";
import { TestRunParts } from "../test-run-parts";

const mono = { fontFamily: "var(--font-mono, monospace)", fontSize: 12, overflowWrap: "anywhere" } as const;

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ minWidth: 0 }}>
      <dt style={{ fontSize: 12, color: "var(--c-tx3)" }}>{label}</dt>
      <dd style={{ margin: "2px 0 0", fontSize: 13 }}>{children}</dd>
    </div>
  );
}

export default function TestRunPage() {
  const t = useT();
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const toast = useToast();
  const run = useQuery({ queryKey: ["test-runs", id], queryFn: () => api.getTestRun(id), refetchInterval: (q) => (q.state.data && testRunActive(q.state.data) ? 3_000 : false) });
  const r = run.data;
  const split = (r?.shards ?? 1) > 1;
  // where the parts of a split run are comes with its results, so those are asked for again until all of them are done
  const results = useQuery({ queryKey: ["test-runs", id, "results", r?.result ?? null, ...(split ? [r?.state] : [])], queryFn: () => api.getTestRunResults(id), enabled: !!r, retry: false, refetchInterval: (q) => (r && split && testRunActive(r) && !q.state.error ? 5_000 : false) });
  const cancel = useMutation({
    mutationFn: () => api.cancelTestRun(id),
    onSuccess: (next) => qc.setQueryData(["test-runs", id], next),
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("testRuns.cancelFailed"), "error"),
  });

  if (run.isError && !r) return <div style={{ padding: "var(--page-pad)" }}><ErrorState onRetry={() => run.refetch()} /></div>;
  if (!r) return <div style={{ padding: "var(--page-pad)" }}><Spinner /></div>;
  const s = testRunStatus(r);
  const stopping = r.cancelRequested && !r.result;

  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 960 }}>
      <PageHeader
        breadcrumb={[{ label: t("testRuns.title"), href: "/test-runs" }, { label: r.profileName }]}
        title={r.profileName}
        status={{ label: t(s.key), color: s.color }}
        actions={
          stopping ? <Btn variant="ghost" loading>{t("testRuns.cancelling")}</Btn>
          : r.canCancel ? <Btn variant="ghost" onClick={() => cancel.mutate()} loading={cancel.isPending}>{t("testRuns.cancel")}</Btn>
          : undefined
        }
      />
      {r.reason && <p role="status" style={{ fontSize: 13, color: "var(--c-tx2)", margin: "0 0 16px" }}>{t(`testRuns.reason.${r.reason}`)}</p>}

      {r.startedAt && testRunActive(r) && <OpProgress title={t("progressRun.testsRunning")} since={r.startedAt} />}

      <SectionCard title={t("testRuns.detailTitle")}>
        <dl style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 14, margin: 0 }}>
          <Fact label={t("testRuns.commit")}>
            <span style={mono}>{r.commit}</span>
            <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t(r.revisionMatch === null ? "testRuns.revisionUnknown" : r.revisionMatch ? "testRuns.revisionMatch" : "testRuns.revisionOther")}</div>
          </Fact>
          <Fact label={t("testRuns.image")}><span style={mono}>{r.image}</span></Fact>
          {split ? <Fact label={t("testRuns.parts")}>{t("testRuns.shardsValue", { n: r.shards! })}</Fact> : <Fact label={t("testRuns.server")}>{r.serverName ?? "—"}</Fact>}
          <Fact label={t("testRuns.created")}>{formatDateTime(r.createdAt)}</Fact>
          <Fact label={t("testRuns.duration")}>{formatSeconds(t, testRunSeconds(r))}</Fact>
          {r.waits.length > 0 && (
            <Fact label={t("testRuns.waited")}>
              {r.waits.map((w) => <div key={w.reason}>{t("testRuns.waitedValue", { what: t(`testRuns.waitedFor.${w.reason}`), time: formatSeconds(t, w.seconds) })}</div>)}
            </Fact>
          )}
          <Fact label={t("testRuns.platform")}>{t(`testRuns.os.${r.os}`)}{r.arch ? ` · ${r.arch}` : ""}</Fact>
          <Fact label={t("testRuns.limits")}>{t("testRuns.limitsValue", { cpu: r.cpuMilli / 1000, mem: r.memMb, time: formatSeconds(t, r.timeoutSec) })}</Fact>
          <Fact label={t("testRuns.used")}>{r.cpuSec === null && r.memPeakMb === null ? "—" : t("testRuns.usedValue", { cpu: r.cpuSec ?? "—", mem: r.memPeakMb ?? "—" })}</Fact>
          {!split && <Fact label={t("testRuns.attempt")}>{r.attempt || "—"}</Fact>}
          <Fact label={t("testRuns.exitCode")}>{r.exitCode ?? "—"}</Fact>
          <Fact label={t("testRuns.cleanupTitle")}><span style={r.cleanup === "unverified" ? { color: "var(--c-am)" } : undefined}>{t(`testRuns.cleanup.${r.cleanup}`)}</span></Fact>
        </dl>
      </SectionCard>

      {split && results.data?.attempts && <TestRunParts count={r.shards!} attempts={results.data.attempts} parts={r.parts} over={!!r.result} />}

      <SectionCard title={t("testRuns.output")} style={{ marginTop: 16 }}>
        {results.isError ? (
          <p style={{ margin: 0, fontSize: 13, color: "var(--c-tx3)" }}>{results.error instanceof ApiError && results.error.status === 403 ? t("testRuns.outputDenied") : results.error.message}</p>
        ) : !results.data ? (
          <Spinner />
        ) : (
          <>
            <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 8 }}>{t("testRuns.command")}: <code style={mono}>{results.data.command.join(" ")}</code></div>
            {results.data.output ? (
              <pre tabIndex={0} aria-label={t("testRuns.output")} style={{ ...mono, margin: 0, padding: 12, maxHeight: 480, overflow: "auto", whiteSpace: "pre-wrap", background: "var(--c-el)", borderRadius: "var(--r1)" }}>{results.data.output}</pre>
            ) : (
              <p style={{ margin: 0, fontSize: 13, color: "var(--c-tx3)" }}>{t(r.result ? "testRuns.outputNone" : "testRuns.outputLater")}</p>
            )}
          </>
        )}
      </SectionCard>
    </div>
  );
}
