"use client";

import Link from "next/link";
import { useGuardedPush } from "../../../hooks/useUnsavedChanges";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity } from "lucide-react";
import { api } from "../../../lib/api";
import { scopeByTeam } from "../../../lib/team-scope";
import { writableIds } from "../../../lib/fleet";
import { MANUAL_MONITOR_TYPES, clampRecoveryChecks, METRIC_KINDS, METRIC_NAME_KEY, isPctMetric, limitFields, metricUnit, monitorColor, monitorLimit, unitSuffix, type MetricKind } from "../../../lib/monitors";
import type { MonitorType } from "../../../lib/types";
import { relativeTime } from "../../../lib/fleet";
import { jobColor, jobStatus } from "../../../lib/job-ping";
import { useT } from "../../../i18n/provider";
import { Btn, Card, EmptyState } from "../../../components/ui";
import { ErrorState } from "../../../components/error-state";
import { Field, Select, TextInput } from "../../../components/form";
import { JobPingFields, jobDraft, jobInput } from "../../../components/job-ping-fields";
import { JobPingStatus } from "../../../components/job-ping-status";
import { RecoveryChecksField } from "../../../components/recovery-checks-field";
import { TeamPicker } from "../../../components/team-picker";
import { MonitorFavicon } from "../../../components/monitor-favicon";
import { MonitorChannelsBulkModal } from "../../../components/monitor-channels-bulk-modal";
import { SkeletonTable } from "../../../components/skeleton";
import { ListCard, ListRow } from "../../../components/list";
import { PageTitle } from "../../../components/page-header";
import { statusLabel } from "../../../lib/status";

function typeLabel(t: ReturnType<typeof useT>, v: (typeof MANUAL_MONITOR_TYPES)[number]): string {
  switch (v) {
    case "HTTP": return t("monitors.typeHttp");
    case "KEYWORD": return t("monitors.typeKeyword");
    case "TCP": return t("monitors.typeTcp");
    case "PING": return t("monitors.typePing");
    case "DNS": return t("monitors.typeDns");
    case "HEARTBEAT": return t("monitors.typeJob");
    default: return t("monitors.metric");
  }
}
const defaultLimit = (k: string): string => ({ DISK: "80", CPU: "80", MEM: "80", LOAD1: "4", LOAD5: "4", LOAD15: "4", TEMP: "80", NET: "50" })[k] ?? "80";

const formGrid: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
  gap: 12,
  alignItems: "end",
};

export default function MonitorsPage() {
  const t = useT();
  const qc = useQueryClient();
  const push = useGuardedPush();
  const { data: monitors = [], isLoading, isError, refetch } = useQuery({
    queryKey: ["monitors"],
    queryFn: () => api.listMonitors(),
    refetchInterval: 10000,
  });
  const { data: teams = [] } = useQuery({ queryKey: ["teams"], queryFn: () => api.listTeams() });

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showChannels, setShowChannels] = useState(false);
  const writable = writableIds(monitors, selected);
  const skipped = selected.size - writable.length;
  const toggleSel = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const { data: servers = [] } = useQuery({ queryKey: ["servers"], queryFn: () => api.listServers() });
  const { data: channels = [] } = useQuery({ queryKey: ["channels"], queryFn: () => api.listChannels() });

  const [name, setName] = useState("");
  const [type, setType] = useState<MonitorType>("HTTP");
  const [keyword, setKeyword] = useState("");
  const [dnsRecordType, setDnsRecordType] = useState("A");
  const [target, setTarget] = useState("");
  const [serverId, setServerId] = useState("");
  const [metric, setMetric] = useState<MetricKind>("DISK");
  const [limit, setLimit] = useState("80");
  const [teamId, setTeamId] = useState("");
  const [channelIds, setChannelIds] = useState<string[]>([]);
  const teamChannels = scopeByTeam(channels, teamId);
  useEffect(() => { setChannelIds([]); }, [teamId]); // channels are team-scoped
  const toggleChannel = (cid: string) =>
    setChannelIds((cur) => (cur.includes(cid) ? cur.filter((x) => x !== cid) : [...cur, cid]));
  const [intervalSec, setIntervalSec] = useState("30");
  const [retries, setRetries] = useState("1");
  const [recoveryChecks, setRecoveryChecks] = useState("2");
  const [timeoutMs, setTimeoutMs] = useState("10000");
  const [job, setJob] = useState(() => jobDraft());
  const isJob = type === "HEARTBEAT";

  const tuning = {
    intervalSec: Math.max(10, Number(intervalSec) || 30),
    retries: Math.max(0, Number(retries) || 0),
    recoveryChecks: clampRecoveryChecks(recoveryChecks),
    timeoutMs: Math.max(1000, Number(timeoutMs) || 10000),
  };
  const isPct = isPctMetric(metric);
  const noServer = type === "METRIC" && servers.length === 0;

  const limitText = (m: Parameters<typeof monitorLimit>[0]): string => {
    const lim = monitorLimit(m);
    const key = lim ? METRIC_NAME_KEY[lim.metric as MetricKind] : undefined;
    return lim && key ? ` · ${t("monitors.limitLine", { metric: t(key), value: lim.value, unit: unitSuffix(lim.unit) })}` : "";
  };

  const create = useMutation({
    mutationFn: () =>
      api.createMonitor(
        isJob
          ? { name, type, teamId, channelIds, ...jobInput(job) }
          : type === "METRIC"
          ? {
              name,
              type,
              serverId,
              metric,
              ...limitFields(metric, limit),
              teamId,
              channelIds,
              ...tuning,
            }
          : {
              name,
              type,
              target,
              teamId,
              channelIds,
              ...(type === "KEYWORD" ? { keyword } : {}),
              ...(type === "DNS" ? { dnsRecordType } : {}),
              ...tuning,
            },
      ),
    onSuccess: (m) => {
      // the job's address is on its own page, and it is the next thing needed
      if (m.type === "HEARTBEAT") push(`/monitors/${m.id}`);
      setName("");
      setTarget("");
      setKeyword("");
      setChannelIds([]);
      qc.invalidateQueries({ queryKey: ["monitors"] });
    },
  });

  return (
    <div style={{ padding: "var(--page-pad)" }}>
      <PageTitle
        title={t("monitors.title")}
        subtitle={t("monitors.subtitle")}
        actions={
          <>
            <Link href="/monitors/status" style={{ textDecoration: "none" }}>
              <Btn variant="ghost">{t("nav.statusPage")}</Btn>
            </Link>
            <Link href="/monitors/import" style={{ textDecoration: "none" }}>
              <Btn variant="ghost">{t("monitors.importFromKuma")}</Btn>
            </Link>
          </>
        }
      />

      <Card style={{ padding: 16, marginBottom: 20 }}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <div style={formGrid}>
            <Field label={t("monitors.name")} htmlFor="mon-name">
              <TextInput id="mon-name" value={name} onChange={(e) => setName(e.target.value)} required />
            </Field>
            <Field label={t("monitors.typeLabel")}>
              <Select
                value={type}
                onChange={(v) => setType(v as MonitorType)}
                options={MANUAL_MONITOR_TYPES.map((v) => ({ value: v, label: typeLabel(t, v) }))}
              />
            </Field>
            {isJob ? null : type === "METRIC" ? (
              <>
                <Field label={t("monitors.server")}>
                  <Select value={serverId} onChange={setServerId} required placeholder={t("monitors.server")}
                    options={servers.map((s) => ({ value: s.id, label: s.name }))} />
                </Field>
                <Field label={t("monitors.metric")}>
                  <Select value={metric} onChange={(v) => { setMetric(v as MetricKind); setLimit(defaultLimit(v)); }}
                    options={METRIC_KINDS.map((k) => ({ value: k, label: t(METRIC_NAME_KEY[k]) }))} />
                </Field>
                <Field label={metricUnit(metric) ? t("monitors.limitLabelUnit", { unit: metricUnit(metric) }) : t("monitors.limitLabel")}>
                  <TextInput type="number" min={1} step={isPct ? 1 : "any"} max={isPct ? 100 : undefined} value={limit} onChange={(e) => setLimit(e.target.value)} />
                </Field>
              </>
            ) : (
              <>
                <Field label={type === "HTTP" || type === "KEYWORD" ? t("monitors.targetHttp") : type === "TCP" ? t("monitors.targetTcp") : t("monitors.targetHost")} style={{ gridColumn: "span 2" }}>
                  <TextInput value={target} onChange={(e) => setTarget(e.target.value)} required
                    placeholder={type === "HTTP" || type === "KEYWORD" ? "https://example.com" : type === "TCP" ? "host:port" : "example.com"} />
                </Field>
                {type === "KEYWORD" && (
                  <Field label={t("monitors.keyword")} hint={t("monitors.keywordHint")}>
                    <TextInput value={keyword} onChange={(e) => setKeyword(e.target.value)} required />
                  </Field>
                )}
                {type === "DNS" && (
                  <Field label={t("monitors.dnsRecordType")}>
                    <Select value={dnsRecordType} onChange={setDnsRecordType}
                      options={["A", "AAAA", "CNAME", "MX", "NS", "TXT", "SRV", "CAA", "PTR"].map((v) => ({ value: v, label: v }))} />
                  </Field>
                )}
              </>
            )}
            <Field label={t("common.team")}>
              <TeamPicker value={teamId} onChange={setTeamId} autoSelectFirst required teams={teams} />
            </Field>
            {!isJob && <>
            <Field label={t("monitors.intervalSec")} hint={t("monitors.intervalHint")}>
              <TextInput type="number" min={10} value={intervalSec} onChange={(e) => setIntervalSec(e.target.value)} />
            </Field>
            <Field label={t("monitors.retries")}>
              <TextInput type="number" min={0} value={retries} onChange={(e) => setRetries(e.target.value)} />
            </Field>
            <RecoveryChecksField value={recoveryChecks} onChange={setRecoveryChecks} />
            <Field label={t("monitors.timeoutMs")}>
              <TextInput type="number" min={1000} value={timeoutMs} onChange={(e) => setTimeoutMs(e.target.value)} />
            </Field>
            </>}
          </div>
          {isJob && (
            <div style={{ marginTop: 14 }}>
              <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--c-tx2)" }}>{t("monitors.job.intro")}</p>
              <JobPingFields value={job} onChange={setJob} />
            </div>
          )}
          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 6 }}>{t("monitors.channels")}</div>
            {teamChannels.length > 0 ? (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
                {teamChannels.map((c) => (
                  <label key={c.id} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
                    <input type="checkbox" checked={channelIds.includes(c.id)} onChange={() => toggleChannel(c.id)} />
                    {c.name}
                  </label>
                ))}
              </div>
            ) : (
              <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>
                {t("monitors.channelsEmpty")} <Link href="/notifications" style={{ color: "var(--c-a)" }}>{t("monitors.createChannel")}</Link>
              </div>
            )}
          </div>
          <div style={{ marginTop: 14 }}>
            <Btn type="submit" disabled={create.isPending || noServer}>
              {create.isPending ? "…" : t("monitors.add")}
            </Btn>
          </div>
        </form>
        {noServer && (
          <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 10 }}>
            {t("monitors.needServer")} <Link href="/servers/new" style={{ color: "var(--c-a)" }}>{t("monitors.addServer")}</Link>
          </div>
        )}
        {create.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{(create.error as Error).message}</div>}
      </Card>

      {isError && monitors.length === 0 ? (
        <ErrorState onRetry={() => refetch()} />
      ) : isLoading ? (
        <SkeletonTable detailed />
      ) : (
        <ListCard>
          {monitors.map((m, i) => (
            // Whole row navigates on click; the name link inside is the keyboard path, so no extra tab stop.
            <ListRow key={m.id} index={i} onClick={() => push(`/monitors/${m.id}`)} tabbable={false}>
              <input
                type="checkbox"
                disabled={!m.canWrite}
                checked={selected.has(m.id)}
                onChange={() => toggleSel(m.id)}
                title={m.canWrite ? "" : t("servers.readonly")}
                style={{ flexShrink: 0 }}
              />
              <Link href={`/monitors/${m.id}`} style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 0, textDecoration: "none", color: "var(--c-tx)" }}>
                <span style={{ width: 9, height: 9, borderRadius: "50%", background: m.job ? jobColor(jobStatus(m)) : monitorColor(m.status), flexShrink: 0 }} />
                <MonitorFavicon type={m.type} target={m.target} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 14, display: "flex", alignItems: "center", gap: 8 }}>
                    {m.name}
                    {m.auto && <span style={{ fontSize: 11, fontWeight: 700, color: "var(--c-tx3)", border: "1px solid var(--c-bd)", borderRadius: 4, padding: "0 5px" }}>{t("monitors.autoBadge")}</span>}
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: "var(--c-tx3)" }}>
                    {m.job
                      ? `${t("monitors.typeJob")} · ${m.job.lastPingAt ? t("monitors.job.lastPingAgo", { when: relativeTime(m.job.lastPingAt, t) }) : t("monitors.job.noPingYet")}`
                      : `${m.type} · ${m.target}${limitText(m)}`}
                  </div>
                </div>
                {m.job ? <JobPingStatus status={jobStatus(m)} /> : <span style={{ fontSize: 12, color: monitorColor(m.status), fontWeight: 600 }}>{statusLabel(t, m.status)}</span>}
              </Link>
            </ListRow>
          ))}
          {monitors.length === 0 && (
            <EmptyState icon={Activity} title={t("monitors.emptyTitle")}>{t("monitors.empty")}</EmptyState>
          )}
        </ListCard>
      )}

      {selected.size > 0 && (
        <div style={{ position: "sticky", bottom: 16, marginTop: 16, display: "flex", alignItems: "center", gap: 12, padding: "10px 16px", background: "var(--c-sb)", border: "1px solid var(--c-a)", borderRadius: "var(--r2)", boxShadow: "0 10px 30px rgba(0,0,0,0.4)" }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>
            {t("servers.selected", { n: writable.length })}
            {skipped > 0 && <span style={{ color: "var(--c-tx3)", fontWeight: 400 }}> {t("servers.skipped", { n: skipped })}</span>}
          </span>
          <div style={{ flex: 1 }} />
          <Btn onClick={() => setShowChannels(true)} disabled={writable.length === 0}>{t("bulk.applyChannels")}</Btn>
        </div>
      )}
      {showChannels && (
        <MonitorChannelsBulkModal monitors={monitors} selectedIds={[...selected]} onClose={() => setShowChannels(false)} />
      )}
    </div>
  );
}
