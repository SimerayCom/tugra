"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useT } from "../../../../i18n/provider";
import { api, ApiError } from "../../../../lib/api";
import { useAuth } from "../../../../lib/auth";
import { relativeTime } from "../../../../lib/fleet";
import { formatDateTime } from "../../../../lib/format-time";
import { cutRestoresText, heldFromError, restoreIds, updateAnywayLabel } from "../../../../lib/in-flight";
import type { InstanceUpdatePreflight, InstanceUpdateStatus } from "../../../../lib/types";
import { UPDATE_SETTINGS_HREF, formatBytes, goBackSteps, updateReviewHref } from "../../../../lib/update-review";
import { useLoadError } from "../../../../hooks/useLoadError";
import { ErrorState } from "../../../../components/error-state";
import { InFlightList } from "../../../../components/in-flight-list";
import { PageHeader } from "../../../../components/page-header";
import { SkeletonTable } from "../../../../components/skeleton";
import { StaleNote } from "../../../../components/stale-note";
import { NoteBox, ProblemRow, SeverityMark } from "../../../../components/status-parts";
import { AffectedAppsCard } from "../../../../components/update/affected-apps";
import { CommandSteps } from "../../../../components/update/command-steps";
import { UpdateRunReport } from "../../../../components/update/update-run";
import { OpProgress } from "../../../../components/progress-view";
import { Btn, EmptyState, LinkBtn, SectionCard } from "../../../../components/ui";

const text = { margin: 0, fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.5, overflowWrap: "anywhere" } as const;

export default function UpdateReviewPage() {
  const t = useT();
  const { user } = useAuth();
  const runId = useSearchParams().get("run");
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 860 }}>
      {user && !user.isInstanceOwner ? <EmptyState>{t("instanceUpdate.ownerOnly")}</EmptyState> : user ? runId ? <UpdateRunReport key={runId} id={runId} /> : <Review /> : <SkeletonTable rows={5} />}
    </div>
  );
}

/** What to know before the update, read from the panel and, for the apps, from the new release itself. */
function Review() {
  const t = useT();
  const qc = useQueryClient();
  const router = useRouter();
  const pre = useQuery({
    queryKey: ["updatePreflight"],
    queryFn: () => api.getUpdatePreflight(),
    refetchInterval: (q) => (q.state.data?.check.state === "running" ? 3000 : 15_000),
  });
  const status = useQuery({
    queryKey: ["instanceUpdate"],
    queryFn: () => api.getInstanceUpdate(),
    refetchInterval: (q) => (q.state.data?.waiting && !q.state.data.waiting.ended ? 5000 : 15_000),
  });
  const check = useMutation({ mutationFn: () => api.startUpdatePreflight(), onSuccess: (d) => qc.setQueryData(["updatePreflight"], d) });
  // opening the review is the question, so the apps are looked at without another click; once for each release
  const target = pre.data?.target ?? null;
  const [asked, setAsked] = useState<string | null>(null);
  const fresh = pre.data?.status === "ready" && pre.data.check.state === "none";
  useEffect(() => {
    if (!fresh || asked === target) return;
    setAsked(target);
    check.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fresh, target]);
  // an update that runs (started here, by the wait, by another tab or by itself) has its own page
  const run = status.data?.lastRun;
  const running = run?.status === "running" ? run.id : null;
  useEffect(() => {
    if (running) router.replace(updateReviewHref(running));
  }, [running, router]);
  const lookAgain = async () => {
    const s = await api.checkInstanceUpdate().catch(() => null);
    if (s) qc.setQueryData(["instanceUpdate"], s);
    const d = await pre.refetch();
    if (!d.isError && d.data?.status === "ready") check.mutate(); // its answer would pass for a fresh one
  };
  const again = useMutation({ mutationFn: lookAgain });

  const load = useLoadError(pre);

  const p = pre.data;
  const title = p?.target ? t("instanceUpdate.titleTo", { version: p.target }) : t("instanceUpdate.title");
  const header = (
    <PageHeader breadcrumb={[{ label: t("nav.settings"), href: UPDATE_SETTINGS_HREF }, { label: t("instanceUpdate.title") }]} title={title}>
      {p && (
        <div style={{ ...text, display: "flex", flexWrap: "wrap", gap: "4px 12px" }}>
          <span>{t("instanceUpdate.current", { version: p.current })}</span>
          {p.publishedAt && <span>{t("instanceUpdate.published", { when: formatDateTime(p.publishedAt) })}</span>}
          {p.changelogUrl && <a href={p.changelogUrl} target="_blank" rel="noreferrer" className="tg-link">{t("instanceUpdate.changelog")}</a>}
        </div>
      )}
    </PageHeader>
  );
  if (!p) return <>{header}{load.error ? <ErrorState title={t("instanceUpdate.loadFailed")} error={load.error} onRetry={load.retry} /> : <SkeletonTable rows={5} />}</>;
  if (p.status !== "ready" || !p.target) {
    const [head, hint] =
      p.status === "up-to-date"
        ? [t("instanceUpdate.upToDate"), t("instanceUpdate.upToDateHint", { version: p.current })]
        : p.status === "needs-intermediate"
          ? [t("instanceUpdate.needsIntermediate")]
          : p.status === "unconfigured"
            ? [t("instanceUpdate.unconfigured")]
            : [t("instanceUpdate.loadFailed"), t("instanceUpdate.loadFailedHint")];
    return (
      <>
        {header}
        <StaleNote query={pre} />
        <SectionCard>
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <SeverityMark severity={p.status === "up-to-date" ? "ok" : "unknown"} label={head} />
            {hint && <p style={text}>{hint}</p>}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {p.status !== "unconfigured" && <Btn loading={again.isPending} onClick={() => again.mutate()}>{t(p.status === "error" ? "instanceUpdate.checkAgain" : "instanceUpdate.checkForUpdates")}</Btn>}
              <LinkBtn variant="ghost" href={UPDATE_SETTINGS_HREF}>{t("instanceUpdate.backToSettings")}</LinkBtn>
            </div>
          </div>
        </SectionCard>
      </>
    );
  }
  const checking = check.isPending || p.check.state === "running" || (p.check.state === "none" && asked !== p.target);
  return (
    <>
      {header}
      <StaleNote query={pre} />
      <Answers p={p} checking={checking} />
      {checking ? (
        <SectionCard title={t("instanceUpdate.apps.title")}><OpProgress title={t("instanceUpdate.apps.checking")} since={p.check.startedAt ?? (check.isPending ? check.submittedAt : undefined)} /></SectionCard>
      ) : p.check.state === "checked" && p.apps ? (
        <AffectedAppsCard apps={p.apps} />
      ) : (
        <SectionCard title={t("instanceUpdate.apps.title")}>
          <NoteBox tone="warn" title={t("instanceUpdate.apps.uncheckedTitle")}>{t(`instanceUpdate.apps.reason.${p.check.reason ?? "unknown"}`)}</NoteBox>
        </SectionCard>
      )}
      <Attention p={p} />
      <Backups p={p} />
      <GoingBack p={p} />
      <p style={{ ...text, color: "var(--c-tx3)", margin: "0 0 16px" }}>{t("instanceUpdate.limits")}</p>
      {/* keyed: an answer given to one state of things is not carried over to another */}
      <div className={status.data?.waiting && !status.data.waiting.ended ? undefined : "tg-bottom-bar"}>
        <Actions key={`${p.target}:${p.check.state}`} p={p} status={status.data} checking={checking} onCheckAgain={() => again.mutate()} againPending={again.isPending} />
      </div>
    </>
  );
}

function Answers({ p, checking }: { p: InstanceUpdatePreflight; checking: boolean }) {
  const t = useT();
  const known = p.check.state === "checked" && p.apps;
  const stops = checking
    ? t("instanceUpdate.a.checking")
    : !known
      ? t("instanceUpdate.a.unchecked")
      : known.stopping.length
        ? t("instanceUpdate.a.stopsSome", { n: known.stopping.length })
        : known.unread.length + known.more
          ? t("instanceUpdate.a.stopsUnread", { n: known.unread.length + known.more })
          : t("instanceUpdate.a.stopsNone");
  const backup = t(p.snapshot.on === false ? "instanceUpdate.a.backupOff" : p.snapshot.on === null ? (checking ? "instanceUpdate.a.backup" : "instanceUpdate.a.backupUnknown") : "instanceUpdate.a.backup");
  const cell = (q: string, head: string, more?: string) => (
    <div style={{ flex: "1 1 220px", minWidth: 0 }}>
      <dt style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx3)" }}>{q}</dt>
      <dd style={{ margin: "4px 0 0", fontSize: 13, lineHeight: 1.5, overflowWrap: "anywhere" }}>
        <strong style={{ display: "block", fontWeight: 600 }}>{head}</strong>
        {more && <span style={{ color: "var(--c-tx2)" }}>{more}</span>}
      </dd>
    </div>
  );
  return (
    <SectionCard title={t("instanceUpdate.answers")}>
      <dl style={{ display: "flex", flexWrap: "wrap", gap: "14px 24px", margin: 0 }}>
        {cell(t("instanceUpdate.q.stops"), stops, t("instanceUpdate.a.panel"))}
        {cell(t("instanceUpdate.q.backup"), backup)}
        {cell(t("instanceUpdate.q.back"), t("instanceUpdate.a.back"))}
      </dl>
    </SectionCard>
  );
}

function Attention({ p }: { p: InstanceUpdatePreflight }) {
  const t = useT();
  const rows: ReactNode[] = [];
  if (p.disk.state === "short")
    rows.push(
      <ProblemRow key="disk" severity="danger" name={t("instanceUpdate.attention.diskName")}>
        {p.disk.needBytes !== null && p.disk.haveBytes !== null ? t("instanceUpdate.attention.disk", { need: formatBytes(p.disk.needBytes), have: formatBytes(p.disk.haveBytes) }) : t("instanceUpdate.attention.diskPlain")}
      </ProblemRow>,
    );
  if (p.inFlight === null) rows.push(<ProblemRow key="work" severity="unknown" name={t("instanceUpdate.attention.workName")}>{t("instanceUpdate.attention.workUnknown")}</ProblemRow>);
  else if (p.inFlight.length)
    rows.push(
      <ProblemRow key="work" severity="warn" name={t("instanceUpdate.attention.workName")}>
        {t("instanceUpdate.attention.work")}
        <InFlightList items={p.inFlight} />
      </ProblemRow>,
    );
  for (const a of p.agents.offline)
    rows.push(
      <ProblemRow key={a.id} severity="warn" name={t("instanceUpdate.attention.agentName", { server: a.name })} action={<LinkBtn variant="ghost" href={`/servers/${encodeURIComponent(a.id)}`}>{t("instanceUpdate.attention.openServer")}</LinkBtn>}>
        {a.lastSeenAt ? t("instanceUpdate.attention.agentSeen", { when: relativeTime(a.lastSeenAt) }) : t("instanceUpdate.attention.agentNever")}
      </ProblemRow>,
    );
  if (!rows.length) return null;
  return (
    <SectionCard title={t("instanceUpdate.attention.title")}>
      <ul className="tg-phone-cards" aria-label={t("instanceUpdate.attention.title")} style={{ margin: 0, padding: 0 }}>{rows}</ul>
    </SectionCard>
  );
}

/** Two different copies: the one the update takes, and the scheduled one with its own destination and restore test. */
function Backups({ p }: { p: InstanceUpdatePreflight }) {
  const t = useT();
  const { snapshot: s, scheduled: b } = p;
  const block = (title: string, children: ReactNode) => (
    <div style={{ flex: "1 1 280px", minWidth: 0, display: "flex", flexDirection: "column", gap: 6 }}>
      <strong style={{ fontSize: 13 }}>{title}</strong>
      {children}
    </div>
  );
  return (
    <SectionCard title={t("instanceUpdate.backups.title")}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "18px 24px" }}>
        {block(
          t("instanceUpdate.backups.snapshot"),
          s.on === false ? (
            <NoteBox tone="warn">{t("instanceUpdate.backups.snapshotOff")}</NoteBox>
          ) : (
            <>
              <p style={text}>{t("instanceUpdate.backups.snapshotText")}</p>
              {s.dir && <p style={text}>{t("instanceUpdate.backups.snapshotDir", { dir: s.dir })}</p>}
              {s.last && <p style={text}>{s.last.bytes !== null ? t("instanceUpdate.backups.snapshotLast", { path: s.last.path, size: formatBytes(s.last.bytes) }) : t("instanceUpdate.backups.snapshotLastPlain", { path: s.last.path })}</p>}
            </>
          ),
        )}
        {block(
          t("instanceUpdate.backups.scheduled"),
          <>
            <p style={text}>{!b.enabled ? t("instanceUpdate.backups.scheduledOff") : b.destination ? t("instanceUpdate.backups.destination", { name: b.destination }) : t("instanceUpdate.backups.local")}</p>
            <p style={text}>{b.lastBackupAt ? t("instanceUpdate.backups.last", { when: relativeTime(b.lastBackupAt) }) : t("instanceUpdate.backups.lastNever")}</p>
            <p style={text}>{b.lastTestAt ? t("instanceUpdate.backups.tested", { when: relativeTime(b.lastTestAt) }) : t("instanceUpdate.backups.testedNever")}</p>
            <p style={{ ...text, color: "var(--c-tx3)" }}>{t("instanceUpdate.backups.testedNote")}</p>
          </>,
        )}
      </div>
      {!b.offServer && (
        <NoteBox tone="warn" style={{ marginTop: 14 }}>
          {t("instanceUpdate.backups.offServer")}
          <div style={{ marginTop: 8 }}><LinkBtn variant="ghost" href="/settings?tab=instance&section=backups">{t("instanceUpdate.backups.addDestination")}</LinkBtn></div>
        </NoteBox>
      )}
    </SectionCard>
  );
}

function GoingBack({ p }: { p: InstanceUpdatePreflight }) {
  const t = useT();
  return (
    <SectionCard title={t("instanceUpdate.wrong.title")}>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <p style={text}>{t("instanceUpdate.wrong.during")}</p>
        {p.snapshot.on === false ? (
          <p style={text}>{t("instanceUpdate.wrong.noSnapshot")}</p>
        ) : (
          <>
            <p style={text}>{t("instanceUpdate.wrong.after")}</p>
            <NoteBox tone="warn">{t("instanceUpdate.wrong.lost")}</NoteBox>
            <details>
              <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 600, minHeight: 24 }}>{t("instanceUpdate.wrong.show")}</summary>
              <div style={{ marginTop: 12 }}>
                <CommandSteps label={t("instanceUpdate.wrong.after")} steps={goBackSteps({ checkout: p.snapshot.checkout, pattern: { dir: p.snapshot.dir, from: p.current, to: p.target! } })} />
              </div>
            </details>
          </>
        )}
      </div>
    </SectionCard>
  );
}

const START_FAILED = new Set(["in-progress", "updater-not-ready", "error", "superseded"]);

function Actions({ p, status, checking, onCheckAgain, againPending }: { p: InstanceUpdatePreflight; status: InstanceUpdateStatus | undefined; checking: boolean; onCheckAgain: () => void; againPending: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const router = useRouter();
  const [ask, setAsk] = useState<"stop" | "unchecked" | null>(null);
  const [withoutCheck, setWithoutCheck] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["instanceUpdate"] });
    void qc.invalidateQueries({ queryKey: ["updatePreflight"] });
  };
  const start = useMutation({
    mutationFn: (how: { force?: true; cutRestores?: string[]; whenIdle?: true }) => api.applyInstanceUpdate({ ...how, target: p.target! }), // what was reviewed, not whatever is newest by now
    onMutate: () => setProblem(null),
    onSuccess: (r) => {
      setAsk(null);
      if (r.status === "started" && r.runId) return router.replace(updateReviewHref(r.runId));
      if (r.status === "started") setProblem("noRecord");
      else if (r.status !== "waiting") setProblem(START_FAILED.has(r.status) ? r.status : "other");
      refresh();
    },
    onError: (e, how) => {
      // work that started since the page was read is no failure: the list above shows it and the buttons change with it
      const held = heldFromError(e);
      if (held && how.force) setProblem(held.some((i) => i.critical) ? "mustFinish" : "restoreStarted");
      else if (!held) setProblem(e instanceof ApiError && e.status === 409 ? "in-progress" : "other");
      setAsk(null);
      refresh();
    },
  });
  const cancel = useMutation({ mutationFn: () => api.cancelWaitingUpdate(), onSettled: refresh });

  const waiting = status?.waiting && !status.waiting.ended ? status.waiting : null;
  const ended = status?.waiting?.ended ?? null;
  const work = p.inFlight ?? [];
  const cut = cutRestoresText(t, work);
  const row = (children: ReactNode) => <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>{children}</div>;

  if (waiting) {
    const items = status?.inFlight ?? work;
    return (
      <SectionCard>
        <div role="status" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <SeverityMark severity="run" label={items.length ? t("instanceUpdate.waiting.title", { n: items.length }) : t("instanceUpdate.waiting.titleNone")} />
          <InFlightList items={items} testId="waiting-for" />
          <p style={text}>{t("instanceUpdate.waiting.text", { when: formatDateTime(waiting.until) })}</p>
          {row(<Btn variant="ghost" loading={cancel.isPending} onClick={() => cancel.mutate()}>{t("instanceUpdate.waiting.cancel")}</Btn>)}
        </div>
      </SectionCard>
    );
  }

  const unchecked = !checking && p.check.state !== "checked";
  const settled = !checking && (!unchecked || withoutCheck);
  const label = t(status?.halfUpdate ? "instanceUpdate.finishUpdate" : "instanceUpdate.updateNow");
  const confirm = (body: ReactNode, yes: string, no: string, onYes: () => void) => (
    <div role="group" aria-label={yes} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <NoteBox tone="warn">{body}</NoteBox>
      {row(
        <>
          <Btn variant="danger" loading={start.isPending} onClick={onYes}>{yes}</Btn>
          <Btn variant="ghost" disabled={start.isPending} onClick={() => setAsk(null)}>{no}</Btn>
        </>,
      )}
    </div>
  );
  return (
    <SectionCard>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {ended && <NoteBox tone="warn">{t(`instanceUpdate.waiting.${ended === "expired" || ended === "superseded" ? ended : "ended"}`)}</NoteBox>}
        {problem && <div role="alert"><NoteBox tone={problem === "noRecord" ? "info" : "danger"}>{t(`instanceUpdate.startFailed.${problem}`)}</NoteBox></div>}
        {ask === "stop"
          ? confirm(<>{t("instanceUpdate.confirmStop")}{cut && <p style={{ margin: "8px 0 0", fontWeight: 600, overflowWrap: "anywhere" }}>{cut}</p>}</>, cut ? updateAnywayLabel(t, work) : t("instanceUpdate.confirmStopYes"), t("instanceUpdate.confirmStopNo"), () => start.mutate({ force: true, ...(cut ? { cutRestores: restoreIds(work) } : {}) }))
          : ask === "unchecked"
            ? confirm(t("instanceUpdate.confirmUnchecked"), t("instanceUpdate.confirmUncheckedYes"), t("instanceUpdate.confirmUncheckedNo"), () => {
                // with work running the next question is about that work
                if (work.length) {
                  setWithoutCheck(true);
                  setAsk(null);
                } else start.mutate({});
              })
            : row(
                <>
                  {unchecked && !withoutCheck ? (
                    <>
                      <Btn loading={againPending} onClick={onCheckAgain}>{t("instanceUpdate.checkAgain")}</Btn>
                      <Btn variant="ghost" onClick={() => setAsk("unchecked")}>{t("instanceUpdate.updateUnchecked")}</Btn>
                    </>
                  ) : work.length ? (
                    <>
                      <Btn disabled={!settled} loading={start.isPending} onClick={() => start.mutate({ whenIdle: true })}>{t("instanceUpdate.updateIdle")}</Btn>
                      <Btn variant="ghost" disabled={!settled || start.isPending} onClick={() => setAsk("stop")}>{t("instanceUpdate.updateAnyway")}</Btn>
                    </>
                  ) : (
                    <Btn disabled={!settled} loading={start.isPending} onClick={() => start.mutate({})}>{label}</Btn>
                  )}
                  {settled && !unchecked && <Btn variant="ghost" loading={againPending} onClick={onCheckAgain}>{t("instanceUpdate.checkAgain")}</Btn>}
                  <span className="tg-way-back"><LinkBtn variant="ghost" href={UPDATE_SETTINGS_HREF}>{t("instanceUpdate.backToSettings")}</LinkBtn></span>
                </>,
              )}
      </div>
    </SectionCard>
  );
}
