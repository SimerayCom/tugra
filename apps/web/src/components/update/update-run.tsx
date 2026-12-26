"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useT } from "../../i18n/provider";
import { api, ApiError } from "../../lib/api";
import { formatDateTime } from "../../lib/format-time";
import type { InstanceUpdateRun, InstanceUpdateRunStatus } from "../../lib/types";
import { UPDATE_SETTINGS_HREF, formatBytes, formatElapsed, goBackSteps, notePoints, recoverySteps, updateProgress, updateReviewHref, type ProgressState } from "../../lib/update-review";
import { CopyBtn } from "../copy-row";
import { ErrorState } from "../error-state";
import { PageHeader } from "../page-header";
import { SkeletonTable } from "../skeleton";
import { CopyBox, NoteBox, SeverityMark, type Severity } from "../status-parts";
import { Btn, EmptyState, LinkBtn, SectionCard } from "../ui";
import { AffectedAppsCard } from "./affected-apps";
import { CommandSteps } from "./command-steps";

export const RUN_SEVERITY: Record<InstanceUpdateRunStatus, Severity> = { running: "run", succeeded: "ok", rolled_back: "warn", failed: "warn", recovery: "danger" };
const STEP: Record<ProgressState, Severity> = { done: "ok", active: "run", pending: "unknown", failed: "danger" };
const POLL_MS = 2_000;

/**
 * One update, while it runs and long after. The panel is replaced in the middle: the answers stop for a while, which is said as what it is,
 * and the same address then shows how it ended, from the new release or from the old one that was put back.
 */
export function UpdateRunReport({ id }: { id: string }) {
  const t = useT();
  const { data: run, error, isError, refetch } = useQuery({
    queryKey: ["instanceUpdateRun", id],
    queryFn: () => api.getUpdateRun(id),
    retry: false,
    refetchInterval: (q) => (q.state.data ? (q.state.data.status === "running" ? POLL_MS : false) : q.state.error instanceof ApiError && q.state.error.status === 404 ? false : POLL_MS),
    refetchIntervalInBackground: true,
  });
  // the page was open while the update ran, so it is still the old version's page
  const [watched, setWatched] = useState(false);
  useEffect(() => {
    if (run?.status === "running") setWatched(true);
  }, [run?.status]);
  if (!run) {
    if (error instanceof ApiError && error.status === 404) return <EmptyState action={<LinkBtn href={UPDATE_SETTINGS_HREF}>{t("instanceUpdate.backToSettings")}</LinkBtn>}>{t("instanceUpdate.run.notFound")}</EmptyState>;
    return isError ? <ErrorState title={t("instanceUpdate.run.loadFailed")} error={error} onRetry={() => refetch()} /> : <SkeletonTable rows={5} />;
  }
  return (
    <>
      <PageHeader
        breadcrumb={[{ label: t("nav.settings"), href: UPDATE_SETTINGS_HREF }, { label: t("instanceUpdate.run.title", { version: run.to }) }]}
        title={headline(t, run)}
      />
      {run.status === "running" ? <Running run={run} unreachable={isError} /> : <Ended run={run} watched={watched} />}
    </>
  );
}

function headline(t: ReturnType<typeof useT>, run: InstanceUpdateRun): string {
  if (run.status === "running") return t("instanceUpdate.run.runningTitle", { version: run.to });
  if (run.status === "succeeded") return t("instanceUpdate.run.succeeded", { version: run.to });
  if (run.status === "recovery") return t("instanceUpdate.run.recovery");
  // read again after a later update, "you are still on" would no longer be true
  if (run.code === "went_back") return t("instanceUpdate.run.wentBack", { version: run.from });
  return run.current === run.from ? t("instanceUpdate.run.notUpdated", { version: run.from }) : t("instanceUpdate.run.failedLater", { version: run.to });
}

function Steps({ run, unreachable = false }: { run: InstanceUpdateRun; unreachable?: boolean }) {
  const t = useT();
  const all = updateProgress(run, unreachable);
  // a report is about what ran: the waiting before and the reconnecting after are only interesting live
  const steps = run.status === "running" ? all : all.filter((s) => run.steps.some((r) => r.step === s.key));
  if (steps.length === 0) return null;
  return (
    <SectionCard title={t("instanceUpdate.run.steps")}>
      <ol aria-label={t("instanceUpdate.run.steps")} style={{ margin: 0, padding: 0 }}>
        {steps.map((s) => (
          <li key={s.key} data-step={s.key} data-state={s.state} style={{ listStyle: "none", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 12px", padding: "10px 0", borderTop: "1px solid var(--c-bd)", fontSize: 13 }}>
            <span style={{ flex: "1 1 180px", minWidth: 0 }}>{t(s.key === "reconnect" && s.state === "active" ? "instanceUpdate.run.reconnecting" : `instanceUpdate.run.step.${s.key}`)}</span>
            <SeverityMark severity={STEP[s.state]} label={t(`instanceUpdate.run.state.${s.state}`)} />
            <span style={{ fontSize: 12, color: "var(--c-tx3)", minWidth: 44, textAlign: "right" }}>{s.ms !== null && s.state !== "active" ? formatElapsed(s.ms) : ""}</span>
          </li>
        ))}
      </ol>
    </SectionCard>
  );
}

function Running({ run, unreachable }: { run: InstanceUpdateRun; unreachable: boolean }) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, []);
  const replacing = unreachable || run.phase === "recreating";
  return (
    <div>
      <SectionCard>
        <div role="status" aria-live="polite" style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 13, lineHeight: 1.5 }}>
          <SeverityMark severity="run" label={t(unreachable ? "instanceUpdate.run.reconnecting" : "instanceUpdate.run.word.running")} />
          <span style={{ color: "var(--c-tx2)" }}>{t(unreachable ? "instanceUpdate.run.reconnectingText" : replacing ? "instanceUpdate.run.cannotCancel" : "instanceUpdate.run.canLeave")}</span>
        </div>
        <div style={{ marginTop: 8, fontSize: 12, color: "var(--c-tx3)" }}>{t("instanceUpdate.run.elapsed", { time: formatElapsed(now - Date.parse(run.startedAt)) })}</div>
      </SectionCard>
      <Steps run={run} unreachable={unreachable} />
    </div>
  );
}

/** Endings the update itself did not report: how long it took and where it stopped are not known. */
const UNTOLD = ["no_answer", "went_back"];

function why(t: ReturnType<typeof useT>, run: InstanceUpdateRun): string {
  if (run.code === "no_answer") return t("instanceUpdate.run.why.no_answer");
  if (run.code === "went_back") return t("instanceUpdate.run.why.went_back");
  if (run.code === "disk_space")
    return run.needBytes !== null && run.haveBytes !== null
      ? t("instanceUpdate.run.why.diskNumbers", { need: formatBytes(run.needBytes), have: formatBytes(run.haveBytes) })
      : t("instanceUpdate.run.why.disk_space");
  if (run.error && /health check/.test(run.error)) return t("instanceUpdate.run.why.health");
  return run.error ? t("instanceUpdate.run.why.other") : "";
}

function Ended({ run, watched }: { run: InstanceUpdateRun; watched: boolean }) {
  const t = useT();
  const ok = run.status === "succeeded";
  const last = run.steps[run.steps.length - 1]?.step;
  const fix = run.status === "recovery" ? recoverySteps(run) : null;
  const points = notePoints(run.notes);
  const p = (children: ReactNode) => <p style={{ margin: 0, fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5 }}>{children}</p>;
  const fact = (label: string, value: ReactNode) => (
    <div style={{ flex: "1 1 150px", minWidth: 0 }}>
      <dt style={{ fontSize: 12, color: "var(--c-tx3)" }}>{label}</dt>
      <dd style={{ margin: "2px 0 0", fontSize: 13, overflowWrap: "anywhere" }}>{value}</dd>
    </div>
  );
  return (
    <div>
      <SectionCard>
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <SeverityMark severity={RUN_SEVERITY[run.status]} label={t(`instanceUpdate.run.word.${run.status}`)} />
          {!ok && (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {run.status !== "recovery" && run.code !== "no_answer" && p(t(run.status === "rolled_back" ? "instanceUpdate.run.rolledBackText" : "instanceUpdate.run.failedText"))}
              {p([!UNTOLD.includes(run.code ?? "") && last ? t(`instanceUpdate.run.at.${last}`) : "", why(t, run)].filter(Boolean).join(" "))}
            </div>
          )}
          {ok && run.code === "no_answer" && p(t("instanceUpdate.run.noAnswerDone"))}
          <dl style={{ display: "flex", flexWrap: "wrap", gap: "12px 20px", margin: 0 }}>
            {fact(t("instanceUpdate.run.from"), run.from)}
            {fact(t("instanceUpdate.run.to"), run.to)}
            {run.finishedAt && fact(t("instanceUpdate.run.finished"), formatDateTime(run.finishedAt))}
            {run.finishedAt && !UNTOLD.includes(run.code ?? "") && fact(t("instanceUpdate.run.took"), formatElapsed(Date.parse(run.finishedAt) - Date.parse(run.startedAt)))}
          </dl>
          {run.snapshot ? <CopyBox label={t("instanceUpdate.run.snapshot")} value={run.snapshot} /> : p(t("instanceUpdate.run.snapshotNone"))}
          {run.interrupted.length > 0 && p(`${t("instanceUpdate.run.interrupted")}: ${run.interrupted.join(", ")}`)}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            {ok && watched && <Btn onClick={() => window.location.reload()}>{t("instanceUpdate.run.reload")}</Btn>}
            {(run.status === "rolled_back" || run.status === "failed") && run.current !== run.to && <LinkBtn href={updateReviewHref()}>{t("instanceUpdate.run.tryAgain")}</LinkBtn>}
            <LinkBtn variant="ghost" href={UPDATE_SETTINGS_HREF}>{t("instanceUpdate.run.backTo")}</LinkBtn>
          </div>
          {ok && watched && <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("instanceUpdate.run.reloadHint")}</span>}
        </div>
      </SectionCard>

      {run.status === "recovery" && (
        <SectionCard title={t("instanceUpdate.run.recoverySteps")}>
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <NoteBox tone="danger">{t(fix ? "instanceUpdate.run.recoveryLead" : "instanceUpdate.run.recoveryUnknown")}</NoteBox>
            {fix && <CommandSteps steps={fix} label={t("instanceUpdate.run.recoverySteps")} />}
          </div>
        </SectionCard>
      )}

      {ok && (run.apps ? <AffectedAppsCard apps={run.apps} /> : <SectionCard title={t("instanceUpdate.apps.title")}><SeverityMark severity="unknown" label={t("instanceUpdate.run.appsUnknown")} /></SectionCard>)}
      {ok && !run.checkedBefore && <NoteBox style={{ marginBottom: 16 }}>{t("instanceUpdate.run.notChecked")}</NoteBox>}

      {ok && run.agentsBehind !== null && (
        <SectionCard>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 12px", alignItems: "center" }}>
            <span style={{ flex: "1 1 200px" }}>
              {run.agentsBehind > 0 ? <SeverityMark severity="run" label={t("instanceUpdate.run.agents", { n: run.agentsBehind })} /> : <SeverityMark severity="ok" label={t("instanceUpdate.run.agentsNone")} />}
            </span>
            {run.agentsBehind > 0 && <LinkBtn variant="ghost" href="/servers">{t("instanceUpdate.run.openServers")}</LinkBtn>}
          </div>
        </SectionCard>
      )}

      {ok && (points.length > 0 || run.changelogUrl) && (
        <SectionCard title={t("instanceUpdate.run.changed")}>
          {points.length > 0 && (
            <ul style={{ margin: "0 0 12px", paddingLeft: 18, fontSize: 13, lineHeight: 1.6, overflowWrap: "anywhere" }}>
              {points.map((n, i) => <li key={i}>{n}</li>)}
            </ul>
          )}
          {run.changelogUrl && <a href={run.changelogUrl} target="_blank" rel="noreferrer" className="tg-link" style={{ fontSize: 13 }}>{t("instanceUpdate.run.readMore")}</a>}
        </SectionCard>
      )}

      <Steps run={run} />

      {run.error && (
        <details style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r2)", padding: "12px 16px", marginBottom: 16 }}>
          <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 600, minHeight: 24 }}>{t("instanceUpdate.run.details")}</summary>
          <pre className="mono" style={{ fontSize: 12, lineHeight: 1.6, whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "10px 0" }}>{run.error}</pre>
          <CopyBtn text={run.error} label={t("instanceUpdate.run.copyDetails")} />
        </details>
      )}

      {ok && run.current === run.to && run.snapshot && (
        <details style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r2)", padding: "12px 16px" }}>
          <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 600, minHeight: 24 }}>{t("instanceUpdate.run.goBack", { version: run.from })}</summary>
          <div style={{ display: "flex", flexDirection: "column", gap: 14, marginTop: 12 }}>
            <NoteBox tone="warn">{t("instanceUpdate.wrong.lost")}</NoteBox>
            <CommandSteps steps={goBackSteps({ checkout: run.checkout, snapshot: run.snapshot, files: run.files })} label={t("instanceUpdate.run.goBack", { version: run.from })} />
          </div>
        </details>
      )}
    </div>
  );
}
