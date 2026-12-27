"use client";

import Link from "next/link";
import { useId, useState, type CSSProperties, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Ban, CheckCircle2, Clock, Download, History, Search, SlidersHorizontal, UnfoldVertical, XCircle, type LucideIcon } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { deploymentColor } from "../lib/apps";
import { relativeTime } from "../lib/fleet";
import { formatDate, formatDateTime } from "../lib/format-time";
import { logLineLevel } from "../lib/log-lines";
import { changedFilters, deploymentName, LOG_KEEP_DAYS, LOG_KEEP_MB, LOG_RECENT_LIMIT, LOG_SEARCH_LIMIT, LOG_WINDOWS, logFileName, logFileText, logSearchParams, logSections, markMatches, NO_FILTERS, OWN_CONTAINER, type LogFilters, type LogRow } from "../lib/log-search";
import { downloadTextFile } from "../lib/recovery-codes-file";
import { TERM_MUTE, TERM_OK, TERM_RUN, TERMINAL_PRE_STYLE } from "../lib/terminal-theme";
import type { DeploymentStatus, LogSearchDeployment } from "../lib/types";
import { useIsMobile } from "../hooks/useIsMobile";
import { useT } from "../i18n/provider";
import { Field, Select, TextInput, useFieldId } from "./form";
import { RetryNote } from "./retry-note";
import { ActivitySpinner, Btn, SectionCard } from "./ui";
import { Button } from "@/components/shadcn/button";

// dark in both themes, so the status of a deployment takes the dark theme's colors here
const RESULTS_STYLE = { ...TERMINAL_PRE_STYLE, maxHeight: 560, "--c-g": TERM_OK, "--c-run": TERM_RUN, "--c-tx3": TERM_MUTE } as CSSProperties;
const STATUS_ICON: Record<DeploymentStatus, LucideIcon> = { SUCCESS: CheckCircle2, FAILED: XCircle, CANCELLED: Ban, RUNNING: Clock, QUEUED: Clock };

/**
 * Search everything the app logged across its deployments: the lines its containers wrote (kept 7 days on its server) and its build logs,
 * each under the deployment it belongs to. Secret values are hidden here, so what is on the screen, and the file made from it, can be
 * passed on. Before the first search it shows the newest lines.
 */
export function LogHistoryCard({ id, appName = "", quiet = false }: { id: string; appName?: string; /** Another card on the page holds the primary button. */ quiet?: boolean }) {
  const t = useT();
  const mobile = useIsMobile();
  const textId = useFieldId("lh-q");
  const winId = useFieldId("lh-win");
  const depId = useFieldId("lh-dep");
  const ctrId = useFieldId("lh-ctr");
  const panelId = useId();
  const [draft, setDraft] = useState<LogFilters>(NO_FILTERS);
  const [open, setOpen] = useState(false);
  // what the results on the screen were asked with; `n` makes the same search run again
  const [asked, setAsked] = useState<{ n: number; f: LogFilters; params: ReturnType<typeof logSearchParams> }>(() => ({ n: 0, f: NO_FILTERS, params: logSearchParams(NO_FILTERS, LOG_RECENT_LIMIT, Date.now()) }));
  const set = (over: Partial<LogFilters>) => setDraft((d) => ({ ...d, ...over }));
  const ask = (f: LogFilters) => {
    setDraft(f);
    setAsked((a) => ({ n: a.n + 1, f, params: logSearchParams(f, LOG_SEARCH_LIMIT, Date.now()) }));
  };
  const { data: r, isFetching, isError, error, refetch } = useQuery({
    queryKey: ["log-search", id, asked.n],
    queryFn: () => api.searchAppLogs(id, asked.params),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const list = useQuery({ queryKey: ["deployments", id], queryFn: () => api.getDeployments(id, { slim: true }) });
  const deployments = list.data ?? [];
  const noDeploys = list.isSuccess && deployments.length === 0;

  const searched = asked.n > 0;
  const sections = r ? logSections(r) : [];
  const count = sections.reduce((n, s) => n + s.rows.length, 0);
  const containers = r?.containers ?? [];
  const offline = r?.offline || (isError && error instanceof ApiError && error.code === "agent_offline");
  const filters = changedFilters(draft);
  const heading = (d: LogSearchDeployment | null) =>
    d ? [t("apps.logFinder.deployment", { name: deploymentName(d) }), d.commitMessage, d.at, t(`apps.logFinder.status_${d.status}`)].filter(Boolean).join(" · ") : t("apps.logFinder.before");
  const note = (text: ReactNode, tone = "var(--c-tx3)") => <p role="status" style={{ fontSize: 13, color: tone, margin: "12px 0 0", overflowWrap: "anywhere" }}>{text}</p>;

  const chip = (key: "run" | "build", other: "run" | "build") => (
    // one source always stays on: a search in nothing finds nothing
    <Btn type="button" variant="ghost" aria-pressed={draft[key]} onClick={() => set(draft[key] ? (draft[other] ? { [key]: false } : {}) : { [key]: true })} style={draft[key] ? { borderColor: "var(--c-lapis)", color: "var(--c-tx)" } : { color: "var(--c-tx2)" }}>
      {t(`apps.logFinder.source_${key}`)}
    </Btn>
  );

  return (
    <SectionCard title={t("apps.logFinder.title")} desc={t("apps.logFinder.desc")}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          ask(draft);
        }}
        style={{ display: "flex", flexDirection: "column", gap: 12 }}
      >
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
          <Field label={t("apps.logFinder.text")} htmlFor={textId} style={{ flex: "2 1 220px", minWidth: 0 }}>
            <TextInput id={textId} mono maxLength={200} value={draft.q} placeholder={t("apps.logFinder.placeholder")} onChange={(e) => set({ q: e.target.value })} spellCheck={false} autoCapitalize="off" autoCorrect="off" />
          </Field>
          {mobile && (
            <Btn type="button" variant="ghost" icon={SlidersHorizontal} aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
              {filters ? t("apps.logFinder.filtersN", { n: filters }) : t("apps.logFinder.filters")}
            </Btn>
          )}
          <Btn type="submit" className="phone-wide" icon={Search} variant={quiet ? "ghost" : "primary"} loading={searched && isFetching}>
            {t("apps.logFinder.search")}
          </Btn>
        </div>
        <div id={panelId} hidden={mobile && !open}>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div role="group" aria-label={t("apps.logFinder.sources")} style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {chip("run", "build")}
              {chip("build", "run")}
            </div>
            <Field label={t("apps.logFinder.deploymentLabel")} htmlFor={depId} style={{ flex: "2 1 200px", minWidth: 0 }}>
              <Select
                id={depId}
                value={draft.deployment}
                onChange={(v) => set({ deployment: v })}
                options={[{ value: "", label: t("apps.logFinder.allDeployments") }, ...deployments.filter((d) => d.status !== "QUEUED").map((d) => ({ value: d.id, label: [deploymentName({ id: d.id, commitSha: d.commitSha ?? null }), d.commitMessage, relativeTime(d.createdAt, t)].filter(Boolean).join(" · ") }))]}
              />
            </Field>
            {!draft.deployment && (
              <Field label={t("apps.logFinder.window")} htmlFor={winId} style={{ flex: "1 1 140px", minWidth: 0 }}>
                <Select id={winId} value={String(draft.hours)} onChange={(v) => set({ hours: Number(v) })} options={LOG_WINDOWS.map((h) => ({ value: String(h), label: t(`apps.logFinder.window_${h}`) }))} />
              </Field>
            )}
            {draft.run && (containers.length > 1 || draft.container) && (
              <Field label={t("apps.logFinder.container")} htmlFor={ctrId} style={{ flex: "1 1 140px", minWidth: 0 }}>
                <Select
                  id={ctrId}
                  value={draft.container}
                  onChange={(v) => set({ container: v })}
                  options={[{ value: "", label: t("apps.logFinder.allContainers") }, ...containers.map((c) => ({ value: c, label: c === OWN_CONTAINER ? t("apps.logFinder.ownContainer") : c }))]}
                />
              </Field>
            )}
          </div>
          {list.isError && !list.data && <div style={{ marginTop: 10 }}><RetryNote text={t("apps.logFinder.deploymentsFailed")} busy={list.isFetching} onRetry={() => void list.refetch()} /></div>}
        </div>
      </form>

      {(offline || isError) && (
        <div style={{ marginTop: 12 }}>
          <RetryNote
            text={offline ? t("apps.logFinder.offline") : t("apps.logFinder.failed", { error: error instanceof Error ? error.message : "" })}
            tone={offline ? "var(--c-am)" : undefined}
            busy={isFetching}
            onRetry={() => void refetch()}
          />
        </div>
      )}
      {!r && isFetching && note(<span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><ActivitySpinner size={12} /> {t("apps.logFinder.loading")}</span>)}
      {r && !isError && (
        <div style={{ opacity: isFetching ? 0.6 : 1 }} aria-busy={isFetching}>
          {!offline && !r.stored && asked.f.run && note(t(noDeploys ? "apps.logFinder.noDeploys" : "apps.logFinder.none"))}
          {count === 0 && r.more && note(t("apps.logFinder.partial"))}
          {count === 0 && !offline && (r.stored || (asked.f.build && asked.f.q.trim() !== "")) && (
            <>
              {note(asked.f.deployment ? t("apps.logFinder.noMatchDeployment") : t("apps.logFinder.noMatch"))}
              {!asked.f.deployment && asked.f.hours < LOG_WINDOWS.at(-1)! && (
                <Btn variant="ghost" icon={History} onClick={() => ask({ ...asked.f, hours: LOG_WINDOWS.at(-1)! })} style={{ marginTop: 8 }}>
                  {t("apps.logFinder.widen")}
                </Btn>
              )}
            </>
          )}
          {r.keptFrom && note(t(r.keptFrom.removed ? "apps.logFinder.removed" : "apps.logFinder.notKept", { date: formatDate(r.keptFrom.at), days: LOG_KEEP_DAYS, mb: LOG_KEEP_MB }))}
          {count > 0 && (
            <>
              <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", margin: "12px 0 6px" }}>
                <p role="status" style={{ flex: "1 1 200px", fontSize: 12.5, color: "var(--c-tx3)", margin: 0 }}>
                  {t(r.more ? "apps.logFinder.newest" : searched ? "apps.logFinder.count" : "apps.logFinder.recent", { n: count })}
                </p>
                <Btn variant="ghost" icon={Download} onClick={() => downloadTextFile(logFileName(appName, new Date()), logFileText(sections, heading))}>
                  {t("apps.logFinder.download")}
                </Btn>
              </div>
              <div className="log-results mono" tabIndex={0} role="region" aria-label={t("apps.logFinder.results")} style={RESULTS_STYLE}>
                {sections.map((s) => (
                  <section key={`${asked.n}-${s.key}`} aria-label={heading(s.deployment)}>
                    <Divider appId={id} d={s.deployment} />
                    {s.rows.map((row) => (
                      <Line key={row.key} appId={id} row={row} q={asked.f.q.trim()} container={asked.f.container} deployment={s.deployment} />
                    ))}
                  </section>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      <p style={{ fontSize: 12, color: "var(--c-tx3)", margin: "12px 0 0" }}>{t("apps.logFinder.retention", { days: LOG_KEEP_DAYS, mb: LOG_KEEP_MB })}</p>
    </SectionCard>
  );
}

function Divider({ appId, d }: { appId: string; d: LogSearchDeployment | null }) {
  const t = useT();
  if (!d) return <div className="log-divider">{t("apps.logFinder.before")}</div>;
  const Icon = STATUS_ICON[d.status];
  const working = d.status === "RUNNING" || d.status === "QUEUED";
  return (
    <Link className="log-divider" href={`/apps/${appId}/deployments/${d.id}`}>
      <span>{t("apps.logFinder.deployment", { name: deploymentName(d) })}</span>
      {d.commitMessage && <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{d.commitMessage}</span>}
      <span title={formatDateTime(d.at)}>{relativeTime(d.at, t)}</span>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: deploymentColor(d.status) }}>
        {working ? <ActivitySpinner size={11} /> : <Icon size={12} aria-hidden />} {t(`apps.logFinder.status_${d.status}`)}
      </span>
    </Link>
  );
}

function Line({ appId, row, q, container, deployment }: { appId: string; row: LogRow; q: string; container: string; deployment: LogSearchDeployment | null }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const text = row.kind === "run" ? row.text : row.raw;
  const level = logLineLevel(text);
  // without a text every neighbour is on the screen already
  const around = q !== "" && (row.kind === "build" ? !!deployment : !!row.time);
  return (
    <div className="log-line" data-level={level ?? undefined}>
      <span className="log-line-time">{row.kind === "build" ? t("apps.logFinder.buildLine") : row.time ? formatDateTime(row.time) : ""}</span>
      <span className="log-line-text" style={{ color: level === "error" ? "var(--c-r)" : level === "warn" ? "var(--c-am)" : undefined }}>
        {markMatches(text, q).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
      </span>
      {around && (
        <Button variant="ghost" size="icon-xs" className="log-line-more" aria-expanded={open} aria-label={t(open ? "apps.logFinder.hideAround" : "apps.logFinder.around")} title={t(open ? "apps.logFinder.hideAround" : "apps.logFinder.around")} onClick={() => setOpen(!open)}>
          <UnfoldVertical size={14} aria-hidden />
        </Button>
      )}
      {open && <Around appId={appId} row={row} container={container} deploymentId={deployment?.id} />}
    </div>
  );
}

function Around({ appId, row, container, deploymentId }: { appId: string; row: LogRow; container: string; deploymentId?: string }) {
  const t = useT();
  const at = row.kind === "run" ? { at: row.time!, container: container || undefined } : { deployment: deploymentId, line: row.line };
  const { data, isError } = useQuery({ queryKey: ["log-around", appId, at], queryFn: () => api.getAppLogContext(appId, { ...at, mask: 1 }), staleTime: Infinity, retry: false });
  return (
    <div className="log-around" data-testid="log-around">
      {isError && <span style={{ color: "var(--c-am)" }}>{t("apps.logFinder.aroundFailed")}</span>}
      {!data && !isError && <ActivitySpinner size={12} />}
      {data && data.lines.length === 0 && <span>{t("apps.logFinder.aroundGone")}</span>}
      {data?.lines.map((l, i) => (
        <div key={i} data-match={i === data.match || undefined}>{l}</div>
      ))}
    </div>
  );
}
