"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { relativeTime } from "../lib/fleet";
import { formatDateTime } from "../lib/format-time";
import { crontabLine, crontabTimes, curlSnippet, durationText, jobStatus, scheduleSentence, shellSnippet } from "../lib/job-ping";
import { scopeByTeam } from "../lib/team-scope";
import { heartbeatSummary, monitorColor } from "../lib/monitors";
import type { Heartbeat, Monitor } from "../lib/types";
import { useT } from "../i18n/provider";
import { ChannelChecks } from "./channel-checks";
import { useConfirm } from "./confirm";
import { CopyBtn } from "./copy-row";
import { ErrorState } from "./error-state";
import { Checkbox, Field, TextInput } from "./form";
import { JobPingFields, jobDraft, jobInput } from "./job-ping-fields";
import { JobPingStatus } from "./job-ping-status";
import { EscalationSteps, stepDrafts, stepInput } from "./escalation-steps";
import { OutageBar } from "./outage-bar";
import { PageHeader } from "./page-header";
import { Tabs } from "./tabs-nav";
import { Btn, SectionCard, Spinner } from "./ui";

const HISTORY = "job-history";

const dim: React.CSSProperties = { fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)", margin: 0 };

/**
 * The page of a monitor that waits for a scheduled job to ping it. One gold button: take an outage nobody has taken, copy the address while the job has not pinged yet, look
 * at the missed pings while they do not come, else Save.
 */
export function JobMonitorDetail({ monitor: m, beats, retryBeats }: { monitor: Monitor; /** Undefined until they are read. */ beats?: Heartbeat[]; /** Set when they could not be read. */ retryBeats?: () => void }) {
  const t = useT();
  const job = m.job!;
  const status = jobStatus(m);
  return (
    <div style={{ padding: "var(--page-pad)" }}>
      <PageHeader breadcrumb={[{ label: t("nav.uptime"), href: "/monitors" }, { label: m.name }]} title={m.name} badge={<JobPingStatus status={status} />}>
        <p style={dim}>{scheduleSentence(job, t)}</p>
      </PageHeader>
      <OutageBar monitor={m} />
      <Now monitor={m} last={beats?.at(-1)} />
      {m.canWrite ? <PingAddress monitor={m} next={status === "waiting"} /> : <SectionCard title={t("monitors.job.address")}><p style={dim}>{t("monitors.job.addressHidden")}</p></SectionCard>}
      <History beats={beats} retry={retryBeats} />
      {m.canWrite ? (
        <>
          <JobSettings key={m.id} monitor={m} />
          <DeleteMonitor monitor={m} />
        </>
      ) : (
        <p style={dim}>{t("monitors.job.readOnly")}</p>
      )}
    </div>
  );
}

function Now({ monitor: m, last }: { monitor: Monitor; last?: Heartbeat }) {
  const t = useT();
  const job = m.job!;
  const status = jobStatus(m);
  const rows: [string, string][] = [];
  if (job.lastPingAt) rows.push([t("monitors.job.lastPing"), `${relativeTime(job.lastPingAt, t)} · ${formatDateTime(job.lastPingAt)}`]);
  if (job.nextExpectedAt && m.enabled && status !== "failed") rows.push([t(Date.parse(job.nextExpectedAt) > Date.now() ? "monitors.job.nextPing" : "monitors.job.wasExpected"), formatDateTime(job.nextExpectedAt)]);
  return (
    <SectionCard title={t("monitors.job.now")}>
      <p data-testid="job-now" style={dim}>{t(`monitors.job.say_${status}`)}</p>
      {rows.length > 0 && (
        <dl style={{ display: "grid", gridTemplateColumns: "minmax(96px, auto) 1fr", gap: "6px 14px", margin: "12px 0 0", fontSize: 13 }}>
          {rows.map(([k, v]) => (
            <div key={k} style={{ display: "contents" }}>
              <dt style={{ color: "var(--c-tx3)" }}>{k}</dt>
              <dd style={{ margin: 0 }}>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {status === "failed" && last?.msg && (
        <>
          <p style={{ ...dim, margin: "12px 0 6px", color: "var(--c-tx3)" }}>{t("monitors.job.output")}</p>
          <Code text={last.msg} />
        </>
      )}
      {status === "down" && (
        <div style={{ marginTop: 14 }}>
          <Btn className="phone-wide" variant={m.canWrite && m.outage && !m.outage.acknowledgedAt ? "ghost" : "primary"} onClick={() => document.getElementById(HISTORY)?.scrollIntoView?.({ behavior: "smooth", block: "start" })}>{t("monitors.job.viewMissed")}</Btn>
        </div>
      )}
    </SectionCard>
  );
}

function Code({ text }: { text: string }) {
  return (
    <pre className="mono" tabIndex={0} style={{ margin: 0, padding: "10px 12px", fontSize: 12, lineHeight: 1.6, whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 320, overflowY: "auto", background: "var(--c-el)", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)" }}>
      {text}
    </pre>
  );
}

function CopyBox({ text, label, primary }: { text: string; label: string; primary?: boolean }) {
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <Code text={text} />
      <div><CopyBtn text={text} label={label} primary={primary} className={primary ? "phone-wide" : undefined} /></div>
    </div>
  );
}

/** The address and the lines that use it. It is fetched for this card only: the list and the monitor itself never carry it. */
function PingAddress({ monitor: m, next }: { monitor: Monitor; /** Adding the address to the job is the next thing to do. */ next: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [tab, setTab] = useState("crontab");
  const key = ["monitor-ping-url", m.id];
  const { data, isError, refetch } = useQuery({ queryKey: key, queryFn: () => api.getMonitorPingUrl(m.id), staleTime: 60_000, gcTime: 0 });
  const replace = useMutation({
    mutationFn: () => api.replaceMonitorPingUrl(m.id),
    onSuccess: (r) => qc.setQueryData(key, r),
    meta: { successMessage: t("monitors.job.replaced") },
  });
  const ask = async () => {
    if (await confirm({ title: t("monitors.job.replaceTitle"), body: t("monitors.job.replaceBody"), confirmLabel: t("monitors.job.replace"), danger: true })) replace.mutate();
  };
  const url = data?.url;
  const step = crontabTimes(m.job!).everySec;
  const snippets = url ? { crontab: crontabLine(url, m.job!), shell: shellSnippet(url), curl: curlSnippet(url, t) } : null;
  return (
    <SectionCard
      title={t("monitors.job.address")}
      desc={t("monitors.job.addressHint")}
      right={<Btn variant="ghost" onClick={ask} loading={replace.isPending} disabled={!url}>{t("monitors.job.replace")}</Btn>}
    >
      {isError ? <ErrorState onRetry={() => refetch()} /> : !url || !snippets ? <Spinner /> : (
        <div style={{ display: "grid", gap: 18 }}>
          <CopyBox text={url} label={t("monitors.job.copyAddress")} primary={next} />
          <div>
            <Tabs label={t("monitors.job.snippets")} idPrefix="job-snippet" active={tab} onChange={setTab} tabs={(["crontab", "shell", "curl"] as const).map((k) => ({ key: k, label: t(`monitors.job.tab_${k}`) }))} />
            <div role="tabpanel" id={`job-snippet-panel-${tab}`} aria-label={t(`monitors.job.tab_${tab}`)} style={{ display: "grid", gap: 10 }}>
              <p style={dim}>{t(`monitors.job.hint_${tab}`)}</p>
              {tab === "crontab" && m.job!.cron && <p style={dim}>{t("monitors.job.hintZone", { zone: m.job!.timezone ?? "UTC" })}</p>}
              {tab === "crontab" && step !== null && <p style={dim}>{t("monitors.job.hintStep", { every: durationText(m.job!.everySec!, t, true), step: durationText(step, t, true) })}</p>}
              <CopyBox text={snippets[tab as keyof typeof snippets]} label={t("monitors.job.copySnippet")} />
            </div>
          </div>
          <div style={{ display: "grid", gap: 10 }}>
            <p style={dim}>{t("monitors.job.testHint")}</p>
            <CopyBox text={`curl -fsS ${url}`} label={t("monitors.job.copyTest")} />
          </div>
        </div>
      )}
    </SectionCard>
  );
}

function beatText(b: Heartbeat, t: ReturnType<typeof useT>): string {
  return t(b.status === "UP" ? "monitors.job.beat_ok" : b.cause === "job:failed" ? "monitors.job.beat_failed" : "monitors.job.beat_missed");
}

function History({ beats, retry }: { beats?: Heartbeat[]; retry?: () => void }) {
  const t = useT();
  return (
    <SectionCard id={HISTORY} title={t("monitors.job.history")} style={{ scrollMarginTop: 72 }}>
      {!beats ? (retry ? <ErrorState onRetry={retry} /> : <Spinner />) : beats.length === 0 ? <p style={dim}>{t("monitors.job.noPings")}</p> : (
        <>
          <div role="img" aria-label={t("monitors.job.historyAria", heartbeatSummary(beats))} className="job-bars">
            {beats.map((b, i) => (
              <span key={i} aria-hidden title={`${beatText(b, t)} · ${formatDateTime(new Date(b.ts).toISOString())}`} style={{ background: monitorColor(b.status) }} />
            ))}
          </div>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6, fontSize: 13 }}>
            {[...beats].reverse().slice(0, 8).map((b, i) => (
              <li key={i} style={{ display: "flex", flexWrap: "wrap", gap: "2px 12px" }}>
                <span style={{ color: monitorColor(b.status), fontWeight: 600, minWidth: 130 }}>{beatText(b, t)}</span>
                <span style={{ color: "var(--c-tx3)" }}>{formatDateTime(new Date(b.ts).toISOString())}</span>
                {b.ms > 0 && <span style={{ color: "var(--c-tx3)" }}>{t("monitors.job.took", { sec: Math.round(b.ms / 100) / 10 })}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
    </SectionCard>
  );
}

function JobSettings({ monitor: m }: { monitor: Monitor }) {
  const t = useT();
  const qc = useQueryClient();
  const channels = useQuery({ queryKey: ["channels"], queryFn: () => api.listChannels() });
  const status = jobStatus(m);
  const [name, setName] = useState(m.name);
  const [draft, setDraft] = useState(() => jobDraft(m.job));
  const [channelIds, setChannelIds] = useState(m.channelIds);
  const [steps, setSteps] = useState(() => stepDrafts(m.escalation));
  const [enabled, setEnabled] = useState(m.enabled);
  const save = useMutation({
    mutationFn: () => api.updateMonitor(m.id, { name: name.trim() || m.name, ...jobInput(draft), channelIds, escalation: stepInput(steps), enabled }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["monitor", m.id] });
      qc.invalidateQueries({ queryKey: ["monitors"] });
    },
    meta: { successMessage: t("monitors.saved") },
  });
  return (
    <SectionCard title={t("monitors.settings")}>
      <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }} style={{ display: "grid", gap: 14 }}>
        <Field label={t("monitors.name")} htmlFor="job-name">
          <TextInput id="job-name" value={name} onChange={(e) => setName(e.target.value)} required />
        </Field>
        <JobPingFields value={draft} onChange={setDraft} />
        <ChannelChecks channels={channels.data && scopeByTeam(channels.data, m.teamId)} retry={channels.isError ? () => void channels.refetch() : undefined} value={channelIds} onChange={setChannelIds} />
        {channels.data && (scopeByTeam(channels.data, m.teamId).length > 0 || steps.length > 0) && <EscalationSteps channels={scopeByTeam(channels.data, m.teamId)} value={steps} onChange={setSteps} />}
        <Checkbox checked={enabled} onChange={setEnabled} label={t("monitors.enabled")} />
        <div><Btn type="submit" className="phone-wide" variant={status === "waiting" || status === "down" || (m.outage && !m.outage.acknowledgedAt) ? "ghost" : "primary"} loading={save.isPending}>{t("monitors.save")}</Btn></div>
        {save.isError && <div role="alert" style={{ color: "var(--c-r)", fontSize: 12 }}>{(save.error as Error).message}</div>}
      </form>
    </SectionCard>
  );
}

function DeleteMonitor({ monitor: m }: { monitor: Monitor }) {
  const t = useT();
  const qc = useQueryClient();
  const router = useRouter();
  const confirm = useConfirm();
  const del = useMutation({
    mutationFn: () => api.deleteMonitor(m.id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["monitors"] });
      router.push("/monitors");
    },
    meta: { successMessage: t("common.deletedNamed", { name: m.name }) },
  });
  const ask = async () => {
    if (await confirm({ title: t("monitors.job.deleteTitle"), body: t("monitors.job.deleteBody"), confirmLabel: t("common.delete"), confirmText: m.name, danger: true })) del.mutate();
  };
  return (
    <SectionCard title={t("monitors.job.deleteTitle")} desc={t("monitors.job.deleteBody")}>
      <Btn variant="dangerGhost" onClick={ask} loading={del.isPending}>{t("monitors.job.delete")}</Btn>
      {del.isError && <div role="alert" style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(del.error as Error).message}</div>}
    </SectionCard>
  );
}
