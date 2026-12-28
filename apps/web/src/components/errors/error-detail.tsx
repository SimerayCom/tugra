"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useT } from "../../i18n/provider";
import { api, ApiError } from "../../lib/api";
import { lastDays, stackText, STATUS_COLOR, type ErrorGroupDetail, type ErrorSample, type ErrorStatus } from "../../lib/app-errors";
import { formatNumber } from "../../lib/format";
import { formatDate, formatDateTime } from "../../lib/format-time";
import { CopyBtn } from "../copy-row";
import { ErrorState } from "../error-state";
import { Field, TextInput, useFieldId } from "../form";
import { MoreInfo } from "../help-link";
import { PageHeader } from "../page-header";
import { useToast } from "../toast";
import { ErrorAlertCard } from "./alerts";
import { Badge, Btn, EmptyState, SectionCard, Spinner } from "../ui";

const text = { margin: 0, fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.55, overflowWrap: "anywhere" } as const;
const small = { margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5, overflowWrap: "anywhere" } as const;
const DAYS = 30;

export function ErrorDetail({ id }: { id: string }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const [release, setRelease] = useState("");
  const releaseId = useFieldId("err-release");
  const query = useQuery({ queryKey: ["error-groups", id], queryFn: () => api.getErrorGroup(id), refetchInterval: 30_000, retry: (n, e) => n < 2 && !(e instanceof ApiError && e.status < 500) });
  const g = query.data;
  const decide = useMutation({
    mutationFn: (status: ErrorStatus) => api.setErrorStatus(id, status, status === "resolved" ? release.trim() || undefined : undefined),
    onSuccess: (next) => {
      qc.setQueryData(["error-groups", id], next);
      void qc.invalidateQueries({ queryKey: ["error-groups", "list"] });
      void qc.invalidateQueries({ queryKey: ["error-sources"] });
      setRelease("");
      toast(t(`appErrors.now.${next.status}`), "success");
    },
    onError: (e) => toast(e instanceof Error && e.message ? e.message : t("appErrors.changeFailed"), "error"),
  });

  if (!g) {
    const missing = query.error instanceof ApiError && (query.error.status === 404 || query.error.status === 403);
    return (
      <div style={{ padding: "var(--page-pad)" }}>
        {missing ? <EmptyState title={t("appErrors.goneTitle")} action={<Link className="tg-link" href="/errors">{t("appErrors.title")}</Link>}>{t("appErrors.gone")}</EmptyState> : query.isError ? <ErrorState onRetry={() => void query.refetch()} error={query.error} /> : <Spinner />}
      </div>
    );
  }
  const act = (status: ErrorStatus, label: string, primary = false) => (
    <Btn variant={primary ? "primary" : "ghost"} loading={decide.isPending && decide.variables === status} disabled={decide.isPending} onClick={() => decide.mutate(status)}>{label}</Btn>
  );
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 1100 }}>
      <PageHeader
        breadcrumb={[{ label: t("appErrors.title"), href: "/errors" }, { label: g.title }]}
        title={g.title}
        status={{ label: t(`appErrors.show.${g.status}`), color: STATUS_COLOR[g.status] }}
        badge={g.kind !== "error" ? <Badge tone="danger">{t(`appErrors.kind.${g.kind}`)}</Badge> : undefined}
        actions={g.status === "open" ? <>{act("ignored", t("appErrors.ignore"))}{act("resolved", t("appErrors.resolve"), true)}</> : act("open", t("appErrors.reopen"))}
      />
      {g.detail && <p style={{ ...text, fontSize: 14, marginBottom: 6 }}>{g.detail}</p>}
      {g.culprit && <p className="mono" style={{ ...small, marginBottom: 14 }}>{g.culprit}</p>}
      {g.status === "open" ? (
        <MoreInfo label={t("appErrors.fixedIn")} style={{ marginBottom: 16 }}>
          <Field label={t("appErrors.release")} htmlFor={releaseId} hint={t("appErrors.fixedInHint")} style={{ maxWidth: 360 }}>
            <TextInput id={releaseId} value={release} maxLength={96} placeholder={g.lastRelease ?? "1.4.0"} autoComplete="off" onChange={(e) => setRelease(e.target.value)} />
          </Field>
        </MoreInfo>
      ) : (
        <p style={{ ...small, marginBottom: 16 }}>
          {g.status === "ignored" ? t("appErrors.ignoredNote") : g.resolvedIn ? t("appErrors.resolvedInNote", { release: g.resolvedIn }) : t("appErrors.resolvedNote")}
        </p>
      )}
      <ErrorAlertCard g={g} />
      <Facts g={g} />
      <Days g={g} />
      <Examples key={g.id} g={g} />
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ minWidth: 0 }}>
      <dt style={{ fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere" }}>{label}</dt>
      <dd style={{ margin: "2px 0 0", fontSize: 13, overflowWrap: "anywhere" }}>{children}</dd>
    </div>
  );
}

/** Which release and which deployment it came with. Only what is known: a release that was not named is said to be unknown. */
function Came({ g, at, release, by }: { g: ErrorGroupDetail; at: string; release: string | null; by: ErrorGroupDetail["first"] }) {
  const t = useT();
  return (
    <>
      {formatDateTime(at)}
      <div style={small}>{release ? t("appErrors.inRelease", { release }) : t("appErrors.releaseUnknown")}</div>
      {by && (
        <div style={small}>
          {by.deploymentId && g.appId ? <Link className="tg-link" href={`/apps/${g.appId}/deployments/${by.deploymentId}`}>{t("appErrors.deployment", { commit: by.commit.slice(0, 7) })}</Link> : t("appErrors.commit", { commit: by.commit.slice(0, 7) })}
        </div>
      )}
    </>
  );
}

function Facts({ g }: { g: ErrorGroupDetail }) {
  const t = useT();
  return (
    <SectionCard title={t("appErrors.facts")}>
      <dl style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 14, margin: 0 }}>
        <Fact label={t("appErrors.count")}>{formatNumber(g.count)}</Fact>
        <Fact label={t("appErrors.first")}><Came g={g} at={g.firstAt} release={g.firstRelease} by={g.first} /></Fact>
        <Fact label={t("appErrors.last")}><Came g={g} at={g.lastAt} release={g.lastRelease} by={g.last} /></Fact>
        {g.returnedAt && <Fact label={t("appErrors.returned")}>{formatDateTime(g.returnedAt)}</Fact>}
        <Fact label={t("appErrors.source")}><Link className="tg-link" href={`/errors/sources/${g.sourceId}`}>{g.sourceName}</Link>{g.service && g.service !== g.sourceName && <div style={small}>{g.service}</div>}</Fact>
        {g.link && <Fact label={t("appErrors.atService")}><a className="tg-link" href={g.link} target="_blank" rel="noopener noreferrer">{t("appErrors.openAtService")}</a></Fact>}
      </dl>
    </SectionCard>
  );
}

function Days({ g }: { g: ErrorGroupDetail }) {
  const t = useT();
  const days = lastDays(g.days, DAYS);
  const most = Math.max(...days.map((d) => d.count), 1);
  const sum = days.reduce((n, d) => n + d.count, 0);
  const people = Math.max(...days.map((d) => d.people));
  const top = days.find((d) => d.count === most);
  const summary = sum && top ? t("appErrors.daysSummary", { n: formatNumber(sum), max: formatNumber(most), day: formatDate(`${top.day}T12:00:00Z`) }) : t("appErrors.daysNone");
  return (
    <SectionCard title={t("appErrors.days")}>
      <div role="img" aria-label={summary} style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 72, borderBottom: "1px solid var(--c-bd)" }}>
        {days.map((d) => (
          <div key={d.day} title={t("appErrors.dayOf", { day: formatDate(`${d.day}T12:00:00Z`), n: formatNumber(d.count) })} style={{ flex: 1, minWidth: 0, height: "100%", display: "flex", alignItems: "flex-end" }}>
            <div style={{ width: "100%", height: d.count ? `${Math.max(4, (d.count / most) * 100)}%` : 0, background: "var(--c-r)", borderRadius: "2px 2px 0 0" }} />
          </div>
        ))}
      </div>
      <p style={{ ...small, marginTop: 8 }}>{summary}{people > 0 && <> {t("appErrors.people", { n: formatNumber(people) })}</>}</p>
    </SectionCard>
  );
}

function Examples({ g }: { g: ErrorGroupDetail }) {
  const t = useT();
  // by its time, not its place: a new one that arrives does not replace the one somebody reads
  const ids = g.samples.map((s, i) => `${s.at}.${g.samples.slice(0, i).filter((x) => x.at === s.at).length}`);
  const [read, setRead] = useState(ids[0]);
  const n = Math.max(0, ids.indexOf(read ?? ""));
  const s = g.samples[n];
  return (
    <SectionCard
      title={t("appErrors.example")}
      right={g.samples.length > 1 ? (
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginLeft: "auto" }}>
          <Btn variant="ghost" disabled={n === 0} onClick={() => setRead(ids[n - 1])}>{t("appErrors.newer")}</Btn>
          <span aria-live="polite" style={{ ...small, whiteSpace: "nowrap" }}>{t("appErrors.exampleOf", { n: n + 1, all: g.samples.length })}</span>
          <Btn variant="ghost" disabled={n === g.samples.length - 1} onClick={() => setRead(ids[n + 1])}>{t("appErrors.older")}</Btn>
        </div>
      ) : undefined}
    >
      {s ? <Example key={ids[n]} s={s} /> : <p style={text}>{t("appErrors.noExample")}</p>}
    </SectionCard>
  );
}

function Pairs({ of }: { of: [string, string][] }) {
  return (
    <dl style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10, margin: 0 }}>
      {of.map(([k, v]) => <Fact key={k} label={k}>{v}</Fact>)}
    </dl>
  );
}

/** One time it happened. Frames of the app stand out; those of libraries between them are shown when asked for. */
function Example({ s }: { s: ErrorSample }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const own = s.thrown.some((x) => x.frames.some((f) => f.app));
  const hidden = own && !all ? s.thrown.reduce((n, x) => n + x.frames.filter((f) => !f.app).length, 0) : 0;
  const facts: [string, string][] = [
    [t("appErrors.time"), formatDateTime(s.at)],
    [t("appErrors.release"), s.release ?? t("appErrors.unknown")],
    ...Object.entries(s.context).map(([k, v]): [string, string] => [t(`appErrors.context.${k}`), v]),
    ...(s.trace ? [[t("appErrors.trace"), s.trace] as [string, string]] : []),
  ];
  const keys = Object.entries(s.keys);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Pairs of={facts} />
      <div style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", background: "var(--c-el)", overflow: "hidden" }}>
        {s.thrown.map((x, i) => (
          <div key={i} style={{ padding: 10, borderTop: i ? "1px solid var(--c-bd)" : undefined }}>
            <p className="mono" style={{ ...text, fontSize: 12.5, whiteSpace: "pre-wrap" }}>
              {i > 0 && <span style={{ color: "var(--c-tx3)" }}>{t("appErrors.causedBy")} </span>}
              <strong>{x.type || t("appErrors.error")}</strong>{x.message && `: ${x.message}`}
            </p>
            <ol style={{ listStyle: "none", margin: "6px 0 0", padding: 0 }}>
              {x.frames.map((f, j) => (all || !own || f.app) && (
                <li key={j} className="mono" style={{ padding: "2px 0", fontSize: 12, color: f.app ? "var(--c-tx)" : "var(--c-tx3)", overflowWrap: "anywhere" }}>
                  {f.fn || "?"}{f.file && <span style={{ color: "var(--c-tx3)" }}> {f.file}{f.line === undefined ? "" : `:${f.line}`}</span>}
                </li>
              ))}
            </ol>
          </div>
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {(hidden > 0 || (own && all)) && <Btn variant="ghost" aria-expanded={all} onClick={() => setAll((v) => !v)}>{all ? t("appErrors.onlyOwn") : t("appErrors.allFrames", { n: hidden })}</Btn>}
        <CopyBtn text={stackText(s)} label={t("appErrors.copyStack")} />
      </div>
      {s.steps.length > 0 && (
        <div>
          <h3 style={{ margin: "0 0 6px", fontSize: 13, fontWeight: 600 }}>{t("appErrors.steps")}</h3>
          <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {s.steps.map((step, i) => <li key={i} style={{ ...small, padding: "2px 0" }}><span className="mono">{formatDateTime(step.at)}</span> {step.name}</li>)}
          </ol>
        </div>
      )}
      {keys.length > 0 && (
        <div>
          <h3 style={{ margin: "0 0 6px", fontSize: 13, fontWeight: 600 }}>{t("appErrors.keys")}</h3>
          <Pairs of={keys} />
        </div>
      )}
    </div>
  );
}
