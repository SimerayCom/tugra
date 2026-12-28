"use client";

import { useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../../lib/api";
import { ErrorState } from "../../../../components/error-state";
import { scopeByTeam } from "../../../../lib/team-scope";
import { monitorColor, uptimeText, heartbeatSummary, cloudflareReasonKey, limitFields, monitorLimit, clampRecoveryChecks } from "../../../../lib/monitors";
import type { Monitor } from "../../../../lib/types";
import { useT } from "../../../../i18n/provider";
import { Btn, Card, Spinner } from "../../../../components/ui";
import { PageHeader } from "../../../../components/page-header";
import { Field, TextInput } from "../../../../components/form";
import { RecoveryChecksField } from "../../../../components/recovery-checks-field";
import { useToast } from "../../../../components/toast";
import { JobMonitorDetail } from "../../../../components/job-monitor";
import { MonitorFavicon } from "../../../../components/monitor-favicon";
import { OutageBar } from "../../../../components/outage-bar";
import { PointChecks, PointResults, pointsErrorKey, takesPoints } from "../../../../components/monitor-points";
import { EscalationSteps, stepDrafts, stepInput } from "../../../../components/escalation-steps";
import { CheckInput } from "@/components/native-controls";

export default function MonitorDetailPage() {
  const t = useT();
  const id = String(useParams().id);
  const qc = useQueryClient();

  const { data: m, isLoading, isError, refetch } = useQuery({
    queryKey: ["monitor", id],
    queryFn: () => api.getMonitor(id),
    refetchInterval: 5000,
  });
  const { data: readBeats, isError: beatsFailed, refetch: refetchBeats } = useQuery({
    queryKey: ["heartbeats", id],
    queryFn: () => api.getHeartbeats(id, 60),
    refetchInterval: 5000,
  });
  const beats = readBeats ?? [];
  const { data: uptime } = useQuery({
    queryKey: ["uptime", id],
    queryFn: () => api.getUptime(id),
    refetchInterval: 30000,
  });

  const toast = useToast();
  const check = useMutation({
    mutationFn: () => api.checkMonitor(id),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["heartbeats", id] });
      qc.invalidateQueries({ queryKey: ["monitor", id] });
      // The check runs synchronously, so the click answers with the actual result (status + latency).
      const up = r.status === "UP";
      const reason = cloudflareReasonKey(r.cause);
      const msg = reason ? `${r.msg}. ${t(`monitors.cf.reason.${reason}`)}` : r.msg;
      toast(t(up ? "monitors.checkUp" : "monitors.checkDown", { name: m?.name ?? "", status: r.status, ms: r.ms, msg }), up ? "success" : "error");
    },
  });

  if (isError && !m) return <div style={{ padding: "var(--page-pad)" }}><ErrorState onRetry={() => refetch()} /></div>;
  if (isLoading || !m) return <div style={{ padding: "var(--page-pad)" }}><Spinner /></div>;
  if (m.job) return <JobMonitorDetail monitor={m} beats={readBeats} retryBeats={beatsFailed ? () => refetchBeats() : undefined} />;

  return (
    <div style={{ padding: "var(--page-pad)" }}>
      <PageHeader
        breadcrumb={[{ label: t("nav.uptime"), href: "/monitors" }, { label: m.name }]}
        title={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <MonitorFavicon type={m.type} target={m.target} size={20} /> {m.name}
          </span>
        }
        status={{ label: m.status, color: monitorColor(m.status) }}
        actions={
          m.canWrite ? (
            <Btn variant="ghost" onClick={() => check.mutate()} disabled={check.isPending}>
              {check.isPending ? "…" : t("monitors.checkNow")}
            </Btn>
          ) : undefined
        }
      >
        <p className="mono" style={{ color: "var(--c-tx3)", fontSize: 13, margin: 0 }}>{m.type} · {m.target}</p>
      </PageHeader>
      <OutageBar monitor={m} />

      <div style={{ display: "flex", gap: 14, marginBottom: 18, flexWrap: "wrap" }}>
        <Card style={{ padding: 16, flex: 1 }}>
          <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("monitors.uptime24h")}</div>
          <div style={{ fontSize: 22, fontWeight: 700 }}>{uptime ? uptimeText(uptime.percent) : "—"}</div>
        </Card>
      </div>

      <PointResults points={m.points ?? []} />

      <Card style={{ padding: 16 }}>
        <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 10 }}>{t("monitors.lastChecks")}</div>
        <div
          style={{ display: "flex", gap: 3, alignItems: "flex-end", height: 40, marginBottom: 14 }}
          {...(beats.length > 0
            ? { role: "img", "aria-label": t("monitors.uptimeAria", heartbeatSummary(beats)) }
            : {})}
        >
          {beats.map((b, i) => (
            <span key={i} title={`${b.status} · ${b.ms}ms`} aria-hidden="true" style={{ width: 6, height: 40, borderRadius: 2, background: monitorColor(b.status), opacity: 0.85 }} />
          ))}
          {beats.length === 0 && <span style={{ color: "var(--c-tx3)", fontSize: 13 }}>{t("monitors.noChecks")}</span>}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {[...beats].reverse().slice(0, 8).map((b, i) => {
            const reason = cloudflareReasonKey(b.cause);
            return (
              <div key={i} style={{ display: "flex", gap: 10, fontSize: 12, flexWrap: "wrap" }}>
                <span style={{ color: monitorColor(b.status), fontWeight: 600, width: 60 }}>{b.status}</span>
                <span className="mono" style={{ color: "var(--c-tx3)", width: 60 }}>{b.ms}ms</span>
                <span style={{ color: "var(--c-tx2)" }}>{b.msg ?? ""}</span>
                {reason && (
                  <span style={{ flexBasis: "100%", color: "var(--c-tx3)" }}>
                    <strong style={{ color: "var(--c-am)" }}>{t("monitors.cf.title")}</strong> · {t(`monitors.cf.reason.${reason}`)}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </Card>

      {m.canWrite && <MonitorSettings monitor={m} />}
    </div>
  );
}

function MonitorSettings({ monitor }: { monitor: Monitor }) {
  const t = useT();
  const qc = useQueryClient();
  const { data: channels = [] } = useQuery({ queryKey: ["channels"], queryFn: () => api.listChannels() });
  const teamChannels = scopeByTeam(channels, monitor.teamId);

  const [intervalSec, setIntervalSec] = useState(String(monitor.intervalSec));
  const [retries, setRetries] = useState(String(monitor.retries));
  const [recoveryChecks, setRecoveryChecks] = useState(String(monitor.recoveryChecks ?? 2));
  const [timeoutMs, setTimeoutMs] = useState(String(monitor.timeoutMs));
  const lim = monitorLimit(monitor);
  const [limit, setLimit] = useState(lim ? String(lim.value) : "");
  const [enabled, setEnabled] = useState(monitor.enabled);
  const [channelIds, setChannelIds] = useState<string[]>(monitor.channelIds);
  const [steps, setSteps] = useState(() => stepDrafts(monitor.escalation));
  // the app's own monitor follows the app; a metric monitor watches its server and has no address
  const followsApp = monitor.auto && !!monitor.appId;
  const addressEditable = monitor.type !== "METRIC" && !followsApp;
  const [target, setTarget] = useState(monitor.target);
  const chosen = (monitor.points ?? []).map((p) => p.serverId);
  const [picked, setPointIds] = useState<string[] | null>(null); // null = as saved, also when somebody else changes them meanwhile
  const pointIds = picked ?? chosen;
  // an older hub does not know them, and a member with limited access is not told
  const withPoints = monitor.points != null && (takesPoints(monitor) || pointIds.length > 0);
  const servers = useQuery({ queryKey: ["servers"], queryFn: () => api.listServers(), enabled: withPoints });
  const pointsChanged = picked !== null && (picked.length !== chosen.length || picked.some((x) => !chosen.includes(x)));

  const save = useMutation({
    mutationFn: () =>
      api.updateMonitor(monitor.id, {
        intervalSec: Math.max(10, Number(intervalSec) || 30),
        retries: Math.max(0, Number(retries) || 0),
        recoveryChecks: clampRecoveryChecks(recoveryChecks),
        timeoutMs: Math.max(1000, Number(timeoutMs) || 10000),
        ...(lim && limit.trim() ? limitFields(lim.metric, limit) : {}),
        enabled,
        channelIds,
        escalation: stepInput(steps),
        ...(pointsChanged ? { probeServerIds: pointIds } : {}),
        ...(addressEditable && target.trim() && target.trim() !== monitor.target ? { target: target.trim() } : {}),
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["monitor", monitor.id] });
      setPointIds(null);
    },
    meta: { successMessage: t("monitors.saved") },
  });
  const refused = pointsErrorKey(save.error);
  const toggleChannel = (cid: string) =>
    setChannelIds((cur) => (cur.includes(cid) ? cur.filter((x) => x !== cid) : [...cur, cid]));

  return (
    <Card style={{ padding: 16, marginTop: 16 }}>
      <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 12 }}>{t("monitors.settings")}</div>
      {addressEditable && (
        <div style={{ marginBottom: 12 }}>
          <Field label={t("monitors.address")}>
            <TextInput value={target} onChange={(e) => setTarget(e.target.value)} />
          </Field>
        </div>
      )}
      {followsApp && <div style={{ fontSize: 13, color: "var(--c-tx2)", marginBottom: 12 }}>{t("monitors.addressFollowsApp")}</div>}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 12 }}>
        <Field label={t("monitors.intervalSec")}>
          <TextInput type="number" min={10} value={intervalSec} onChange={(e) => setIntervalSec(e.target.value)} />
        </Field>
        <Field label={t("monitors.retries")}>
          <TextInput type="number" min={0} value={retries} onChange={(e) => setRetries(e.target.value)} />
        </Field>
        <RecoveryChecksField value={recoveryChecks} onChange={setRecoveryChecks} />
        <Field label={t("monitors.timeoutMs")}>
          <TextInput type="number" min={1000} value={timeoutMs} onChange={(e) => setTimeoutMs(e.target.value)} />
        </Field>
        {lim && (
          <Field label={lim.unit ? t("monitors.limitLabelUnit", { unit: lim.unit }) : t("monitors.limitLabel")}>
            <TextInput type="number" min={1} step="any" max={lim.unit === "%" ? 100 : undefined} value={limit} onChange={(e) => setLimit(e.target.value)} />
          </Field>
        )}
      </div>
      <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, margin: "12px 0" }}>
        <CheckInput checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        {t("monitors.enabled")}
      </label>
      <div style={{ marginBottom: 12 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 6 }}>
          <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{t("monitors.channels")}</span>
          <Link href="/notifications" style={{ fontSize: 12, color: "var(--c-lapis)" }}>{t("monitors.manageChannels")}</Link>
        </div>
        {teamChannels.length > 0 ? (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
            {teamChannels.map((c) => (
              <label key={c.id} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
                <CheckInput checked={channelIds.includes(c.id)} onChange={() => toggleChannel(c.id)} />
                {c.name}
              </label>
            ))}
          </div>
        ) : (
          <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>
            {t("monitors.channelsEmpty")} <Link href="/notifications" className="tg-textlink" style={{ color: "var(--c-a)" }}>{t("monitors.createChannel")}</Link>
          </div>
        )}
      </div>
      {(teamChannels.length > 0 || steps.length > 0) && <div style={{ marginBottom: 16 }}><EscalationSteps channels={teamChannels} value={steps} onChange={setSteps} /></div>}
      {withPoints && (
        <div style={{ marginBottom: 16 }}>
          <PointChecks servers={servers.data && scopeByTeam(servers.data, monitor.teamId)} retry={servers.isError ? () => void servers.refetch() : undefined} value={pointIds} onChange={setPointIds} />
        </div>
      )}
      <Btn variant={monitor.outage && !monitor.outage.acknowledgedAt ? "ghost" : "primary"} onClick={() => save.mutate()} disabled={save.isPending}>{save.isPending ? "…" : t("monitors.save")}</Btn>
      {save.isError && <div style={{ color: "var(--c-r)", fontSize: 12, marginTop: 8 }}>{refused ? t(refused) : (save.error as Error).message}</div>}
    </Card>
  );
}
