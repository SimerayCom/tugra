"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../../../../../../lib/api";
import { getClockSkewMs } from "../../../../../../lib/clock-skew";
import { useT } from "../../../../../../i18n/provider";
import { formatDuration, formatSize } from "../../../../../../lib/backups";
import { formatDateTime } from "../../../../../../lib/format-time";
import type { RestoreTestDetail, RestoreTestRun, RestoreTestStep } from "../../../../../../lib/restore-tests";
import { ErrorState } from "../../../../../../components/error-state";
import { PageHeader } from "../../../../../../components/page-header";
import { OpProgress } from "../../../../../../components/progress-view";
import { SkeletonTable } from "../../../../../../components/skeleton";
import { StaleNote } from "../../../../../../components/stale-note";
import { OfflineWhy } from "../../../../../../components/backups/offline-why";
import { CopyBtn } from "../../../../../../components/copy-row";
import { NoteBox, SeverityMark, type Severity } from "../../../../../../components/status-parts";
import { Btn, EmptyState, LinkBtn, SectionCard } from "../../../../../../components/ui";

const SEVERITY: Record<RestoreTestRun["result"], Severity> = { running: "run", passed: "ok", failed: "danger", skipped: "warn", interrupted: "unknown" };
const STEP: Record<RestoreTestStep["state"], Severity> = { done: "ok", failed: "danger", running: "run", pending: "unknown", unknown: "unknown", none: "unknown" };

const isGone = (e: unknown) => e instanceof ApiError && e.status === 404;

export default function RestoreTestRunPage() {
  const t = useT();
  const params = useParams();
  const id = String(params.id);
  const runId = String(params.runId);
  const query = useQuery({
    queryKey: ["restoreTestRun", id, runId],
    queryFn: () => api.getRestoreTestRun(id, runId),
    // also when the test is over: the buttons follow the server going away and coming back
    refetchInterval: (q) => (!q.state.data || isGone(q.state.error) ? false : q.state.data.result === "running" ? 3000 : 15_000),
  });
  const { error } = query;
  const run = isGone(error) ? undefined : query.data; // deleted while the page was open: what is left of it is no longer true
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 860 }}>
      <PageHeader
        breadcrumb={[
          { label: t("nav.databases"), href: "/databases" },
          { label: run?.database.name ?? "…", href: `/databases/${id}?tab=backups` },
          { label: t("restoreTests.result") },
        ]}
        title={run ? t(`restoreTests.resultTitle.${run.result}`) : t("restoreTests.result")}
      />
      {run && <StaleNote query={query} />}
      {run ? (
        <Result key={run.id} run={run} />
      ) : isGone(error) ? (
        <EmptyState title={t("restoreTests.notFound")} action={<LinkBtn variant="ghost" href={`/databases/${id}?tab=backups`}>{t("restoreTests.backToBackups")}</LinkBtn>} />
      ) : query.isError ? (
        <ErrorState title={t("restoreTests.resultLoadFailed")} error={error} onRetry={() => query.refetch()} />
      ) : (
        <SkeletonTable rows={5} />
      )}
    </div>
  );
}

function Result({ run }: { run: RestoreTestDetail }) {
  const t = useT();
  const router = useRouter();
  const qc = useQueryClient();
  const dbId = run.database.id;
  const refresh = () => {
    for (const key of [["restoreTestRuns", dbId], ["restores", dbId], ["backups", dbId], ["database", dbId], ["backupHealth"]]) void qc.invalidateQueries({ queryKey: key });
  };
  const again = useMutation({
    mutationFn: () => api.verifyLatestBackup(dbId),
    onSuccess: (r) => router.push(`/databases/${dbId}/restore-tests/${r.id}`),
    onSettled: refresh, // a test that could not start answers with an error and is in the list below
  });
  const backUp = useMutation({ mutationFn: () => api.backupNow(dbId), onSettled: refresh, onSuccess: () => router.push(`/databases/${dbId}?tab=backups`) });
  const busy = again.isPending || backUp.isPending || !run.serverOnline;
  const why = run.serverOnline ? undefined : "offline-why";
  const failed = run.result === "failed";
  const fact = (label: string, value: ReactNode) => (
    <div style={{ flex: "1 1 150px", minWidth: 0 }}>
      <dt style={{ fontSize: 12, color: "var(--c-tx3)" }}>{label}</dt>
      <dd style={{ margin: "2px 0 0", fontSize: 13, overflowWrap: "anywhere" }}>{value}</dd>
    </div>
  );
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <SectionCard>
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <SeverityMark severity={SEVERITY[run.result]} label={t(`restoreTests.resultWord.${run.result}`)} />
          <Why run={run} />
          <dl style={{ display: "flex", flexWrap: "wrap", gap: "12px 20px", margin: 0 }}>
            {fact(t("restoreTests.factDatabase"), run.database.name)}
            {fact(t("restoreTests.factBackup"), run.backup ? run.backup.filename : t("restoreTests.backupGone"))}
            {run.backup && fact(t("restoreTests.factSize"), run.backup.sizeBytes ? formatSize(run.backup.sizeBytes) : t("restoreTests.notKnown"))}
            {run.backup && fact(t("restoreTests.factTaken"), formatDateTime(run.backup.createdAt))}
            {run.backup && fact(t("restoreTests.factStored"), run.backup.destination ?? t(`backupHealth.place.${run.backup.place}`))}
            {fact(t("restoreTests.factTested"), formatDateTime(run.startedAt))}
            {run.durationMs !== null && fact(t("restoreTests.factTook"), formatDuration(run.durationMs))}
          </dl>
          {run.canWrite && run.result !== "running" && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {failed && <Btn variant="primary" loading={backUp.isPending} disabled={busy} aria-describedby={why} onClick={() => backUp.mutate()}>{t("restoreTests.backUpNow")}</Btn>}
              <Btn variant={failed ? "ghost" : "primary"} loading={again.isPending} disabled={busy} aria-describedby={why} onClick={() => again.mutate()}>{t("restoreTests.testAgain")}</Btn>
              {run.result === "passed" && run.backup && <LinkBtn variant="ghost" href={`/databases/${dbId}?tab=backups`}>{t("restoreTests.restoreThis")}</LinkBtn>}
            </div>
          )}
          {run.canWrite && run.result !== "running" && why && <OfflineWhy id={why} />}
          {(again.isPending || run.result === "running") && <OpProgress title={t("restoreTests.testing")} since={again.isPending ? again.submittedAt : Date.parse(run.startedAt) - getClockSkewMs()} />}
          {!run.canWrite && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("screenStates.readOnly")}</span>}
        </div>
      </SectionCard>

      {run.result !== "skipped" && (
        <SectionCard title={t("restoreTests.steps")}>
          {run.steps.length ? (
            <ol style={{ margin: 0, padding: 0 }} aria-label={t("restoreTests.steps")}>
              {run.steps.map((s) => (
                <li key={s.key} style={{ listStyle: "none", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 12px", padding: "10px 0", borderTop: "1px solid var(--c-bd)", fontSize: 13 }}>
                  <span style={{ flex: "1 1 200px", minWidth: 0 }}>{t(`restoreTests.step.${s.key}`)}</span>
                  <SeverityMark severity={STEP[s.state]} label={t(`restoreTests.stepState.${s.state}`)} />
                  <span style={{ fontSize: 12, color: "var(--c-tx3)", minWidth: 60, textAlign: "right" }}>{s.ms === null ? "" : formatDuration(s.ms)}</span>
                </li>
              ))}
            </ol>
          ) : (
            <p style={{ margin: 0, fontSize: 13, color: "var(--c-tx3)" }}>{t("restoreTests.stepsNotKept")}</p>
          )}
        </SectionCard>
      )}

      <SectionCard title={t("restoreTests.checked")}>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {run.result === "passed" && <p style={{ margin: 0, fontSize: 13 }}>{checkedText(t, run)}</p>}
          <NoteBox>{t("restoreTests.limits")}</NoteBox>
        </div>
      </SectionCard>

      {run.output && (
        <details style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r2)", padding: "12px 16px" }}>
          <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 600, minHeight: 24 }}>{t("restoreTests.output")}</summary>
          <pre className="mono" style={{ fontSize: 12, lineHeight: 1.6, whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "10px 0", maxHeight: 360, overflowY: "auto" }}>{run.output}</pre>
          <CopyBtn text={run.output} label={t("restoreTests.copyDetails")} />
        </details>
      )}

      <History databaseId={dbId} current={run.id} watching={again.isPending} />
    </div>
  );
}

function checkedText(t: ReturnType<typeof useT>, run: RestoreTestDetail): string {
  const c = run.checked;
  if (!c) return t("restoreTests.checkedNotKept");
  if (!c.compared) return t("restoreTests.checkedRestoreOnly");
  return c.databases !== null && c.tables !== null ? t("restoreTests.checkedCompared", { databases: c.databases, tables: c.tables }) : t("restoreTests.checkedComparedPlain");
}

function Why({ run }: { run: RestoreTestDetail }) {
  const t = useT();
  if (run.result === "passed" || run.result === "running") return null;
  const size = (n: number) => formatSize(String(n));
  const text =
    run.result === "interrupted"
      ? t("restoreTests.interruptedWhy")
      : run.result === "failed"
        ? t(`restoreTests.failedWhy.${run.reason === "restore" || run.reason === "check" ? run.reason : "unknown"}`)
        : t(`restoreTests.skippedWhy.${run.reason}`);
  return (
    <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5 }}>
      {text}
      {run.needBytes !== null && run.freeBytes !== null ? ` ${t("restoreTests.room", { need: size(run.needBytes), free: size(run.freeBytes) })}` : ""}
    </p>
  );
}

const STRIP: Partial<Record<RestoreTestRun["result"], string>> = { passed: "var(--c-g)", failed: "var(--c-r)" };

function History({ databaseId, current, watching }: { databaseId: string; current: string; watching: boolean }) {
  const t = useT();
  const runs = useQuery({
    queryKey: ["restoreTestRuns", databaseId],
    queryFn: () => api.listRestoreTestRuns(databaseId),
    refetchInterval: (q) => (watching || q.state.data?.some((r) => r.result === "running") ? 5000 : false),
  });
  const { data } = runs;
  return (
    <SectionCard title={t("restoreTests.history")}>
      <StaleNote query={runs} />
      {!data ? (
        runs.isError ? <ErrorState title={t("restoreTests.historyLoadFailed")} error={runs.error} onRetry={() => runs.refetch()} /> : <SkeletonTable rows={3} />
      ) : (
        <>
          <div role="img" aria-label={t("restoreTests.strip", { passed: data.filter((r) => r.result === "passed").length, failed: data.filter((r) => r.result === "failed").length, other: data.filter((r) => !STRIP[r.result]).length })} style={{ display: "flex", flexWrap: "wrap", gap: 3, marginBottom: 10 }}>
            {[...data].reverse().map((r) => (
              <span key={r.id} style={{ width: 8, height: 18, borderRadius: 2, boxSizing: "border-box", background: STRIP[r.result] ?? "transparent", border: `1px solid ${STRIP[r.result] ?? "var(--c-tx3)"}` }} />
            ))}
          </div>
          <ul style={{ margin: 0, padding: 0 }} aria-label={t("restoreTests.history")}>
            {data.map((r) => (
              <li key={r.id} style={{ listStyle: "none", borderTop: "1px solid var(--c-bd)" }}>
                <Link href={`/databases/${databaseId}/restore-tests/${r.id}`} aria-current={r.id === current ? "page" : undefined} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 12px", padding: "12px 0", minHeight: 44, boxSizing: "border-box", fontSize: 13, color: "var(--c-tx)", textDecoration: "none", fontWeight: r.id === current ? 600 : 400 }}>
                  <span style={{ flex: "1 1 160px", minWidth: 0 }}>{formatDateTime(r.startedAt)}</span>
                  <SeverityMark severity={SEVERITY[r.result]} label={t(`restoreTests.resultWord.${r.result}`)} />
                  <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{r.result === "skipped" ? t(`restoreTests.skippedShort.${r.reason}`) : r.durationMs !== null ? formatDuration(r.durationMs) : ""}</span>
                  <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t(r.scheduled ? "restoreTests.bySchedule" : "restoreTests.byPerson")}</span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </SectionCard>
  );
}
