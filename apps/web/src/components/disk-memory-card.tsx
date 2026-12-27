"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, CircleCheck, CircleX, TriangleAlert, type LucideIcon } from "lucide-react";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import { fmtBytes } from "../lib/fleet";
import { FLEET_STALE_MS } from "../lib/fleet-view";
import { formatDateTime } from "../lib/format-time";
import {
  alertChanged, alertChanges, alertInput, buildChanged, buildLimitInput, DEFAULT_CRITICAL_PCT, DEFAULT_WARN_PCT, diskMonitorOf, draftError, draftOf, forecastOf, levelOf, roomOf, swapOf,
  type RoomDraft, type RoomLevel,
} from "../lib/server-room";
import { scopeByTeam } from "../lib/team-scope";
import type { ServerEvent, ServerView } from "../lib/types";
import { ChannelChecks } from "./channel-checks";
import { CleanupNow } from "./cleanup-now";
import { ErrorState } from "./error-state";
import { Field, NumberInput, Select } from "./form";
import { MeterBar } from "./meter-bar";
import { RetryNote } from "./retry-note";
import { Skeleton } from "./skeleton";
import { Btn, SectionCard } from "./ui";
import { formatPercent } from "../lib/format";

const LEVEL: Record<RoomLevel, { color: string; icon: LucideIcon }> = {
  ok: { color: "var(--c-g)", icon: CircleCheck },
  warn: { color: "var(--c-am)", icon: TriangleAlert },
  crit: { color: "var(--c-r)", icon: CircleX },
};
const note = { margin: 0, fontSize: 12, color: "var(--c-tx3)" } as const;

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} style={{ display: "grid", gap: 10 }}>
      <h3 style={{ margin: 0, fontSize: 13, fontWeight: 600, color: "var(--c-tx)" }}>{title}</h3>
      {children}
    </section>
  );
}

function Facts({ rows }: { rows: [string, string][] }) {
  return (
    <dl style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: "10px 16px", margin: 0 }}>
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt style={{ fontSize: 12, color: "var(--c-tx3)" }}>{k}</dt>
          <dd style={{ margin: "2px 0 0", fontSize: 13, color: "var(--c-tx2)", overflowWrap: "anywhere" }}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function EventRow({ e }: { e: ServerEvent }) {
  const t = useT();
  const bad = e.kind === "deploy" || !e.ok;
  const Icon = bad ? CircleAlert : CircleCheck;
  return (
    <li style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13 }}>
      <Icon size={15} color={bad ? "var(--c-r)" : "var(--c-g)"} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />
      <span style={{ minWidth: 0 }}>
        {e.kind === "cleanup" ? (
          t(cleanupResultKey(e), { size: e.reclaimed })
        ) : (
          <Link href={`/apps/${e.appId}/deployments/${e.deploymentId}`} className="tg-textlink" style={{ color: "var(--c-lapis)" }}>
            {t(`servers.room.event_${e.shortage}${e.proven ? "" : "_maybe"}`, { app: e.appName })}
          </Link>
        )}
        <span style={{ color: "var(--c-tx3)" }}> · {formatDateTime(e.at)}</span>
      </span>
    </li>
  );
}

/** Whether the server cleans itself, when, and what the last cleanup did. Only the events know of one that failed: without them nothing is called "never". */
function CleanupState({ server, events }: { server: ServerView; events?: ServerEvent[] }) {
  const t = useT();
  const last = events?.find((e) => e.kind === "cleanup");
  const plan = server.cleanupCron ? t("servers.cleanupRunsCron", { cron: server.cleanupCron }) : server.cleanupIntervalHours ? t("servers.cleanupRunsEvery", { hours: server.cleanupIntervalHours }) : t("servers.cleanupRunsDaily");
  const at = last?.at ?? server.lastCleanupAt;
  return (
    <div style={{ display: "grid", gap: 2, fontSize: 13, color: "var(--c-tx2)" }}>
      <p style={{ margin: 0 }}>{server.bulkProtected ? t("servers.room.cleanupProtected") : server.cleanupEnabled ? `${t("servers.cleanupStateOn")} · ${plan}` : t("servers.cleanupStateOff")}</p>
      <p style={{ margin: 0 }}>
        {at ? t("servers.room.lastCleanup", { time: formatDateTime(at) }) : events && t("servers.room.neverCleaned")}
        {last && ` · ${t(cleanupResultKey(last), { size: last.reclaimed })}`}
      </p>
    </div>
  );
}

const cleanupResultKey = (e: Extract<ServerEvent, { kind: "cleanup" }>) =>
  e.ok ? (e.reclaimed && e.reclaimed !== "0B" ? "servers.room.eventCleaned" : "servers.room.eventCleanedNothing") : "servers.room.eventCleanFailed";

/**
 * How much room a server has left, disk and memory, and what to do before it runs out: the levels that send an alert, who gets it, the
 * cleanup, and the memory its builds may use. One gold button: the cleanup while the disk is past its warning level, else Save.
 */
export function DiskMemoryCard({ server, nowMs }: { server: ServerView; nowMs: number }) {
  const t = useT();
  const qc = useQueryClient();
  const id = server.id;
  const online = server.status === "ONLINE";
  const samples = useQuery({ queryKey: ["metrics", id], queryFn: () => api.getMetrics(id, 60), refetchInterval: 30_000 });
  const usage = useQuery({ queryKey: ["server-disk-usage", id], queryFn: () => api.diskUsage(id), staleTime: 30_000, retry: false, enabled: online });
  const insights = useQuery({ queryKey: ["dashboardInsights", server.teamId], queryFn: () => api.getDashboardInsights(server.teamId), staleTime: 60_000, retry: false });
  const monitors = useQuery({ queryKey: ["monitors"], queryFn: () => api.listMonitors() });
  const channels = useQuery({ queryKey: ["channels"], queryFn: () => api.listChannels() });
  const noChannels = channels.isError && !channels.data; // said outside the fieldset: a button in a disabled one cannot be used
  const events = useQuery({ queryKey: ["server-events", id], queryFn: () => api.getServerEvents(id), retry: false });

  const monitor = diskMonitorOf(monitors.data ?? [], id);
  const saved = draftOf(monitor, server.buildMemoryLimitMb);
  const savedKey = JSON.stringify(saved);
  const [draft, setDraft] = useState<RoomDraft>(saved);
  useEffect(() => setDraft(JSON.parse(savedKey) as RoomDraft), [savedKey]);
  const set = (patch: Partial<RoomDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const [panelOpen, setPanelOpen] = useState(false);

  const canAlert = monitor ? monitor.canWrite : server.canWrite;
  const buildDirty = server.canWrite && buildChanged(draft, saved);
  // With no monitor yet, Save starts one with the levels shown; someone who only sets the build limit did not ask for one.
  const alertDirty = monitors.isSuccess && canAlert && (alertChanged(draft, saved) || (!monitor && !buildDirty));
  const save = useMutation({
    mutationFn: async () => {
      if (buildDirty) await api.setServerBuildMemory(id, buildLimitInput(draft));
      if (!alertDirty) return;
      if (monitor) await api.updateMonitor(monitor.id, alertChanges(draft, saved));
      else await api.createMonitor({ name: server.name, type: "METRIC", metric: "DISK", serverId: id, teamId: server.teamId, ...alertInput(draft) });
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["server", id] });
      qc.invalidateQueries({ queryKey: ["monitors"] });
    },
    meta: { successMessage: t("servers.saved") },
  });

  const sample = samples.data?.[samples.data.length - 1];

  const stale = !online || !sample || nowMs - sample.ts > FLEET_STALE_MS;
  const disk = sample ? roomOf(sample.diskUsed, sample.diskTotal) : null;
  const mem = sample ? roomOf(sample.memUsed, sample.memTotal) : null;
  const swap = sample ? swapOf(sample) : "unknown";
  const level = disk ? levelOf(disk.pct, monitor ? (monitor.warnPct ?? null) : DEFAULT_WARN_PCT, monitor?.thresholdPct ?? DEFAULT_CRITICAL_PCT) : "ok";
  const forecast = forecastOf(insights.data?.diskForecast, id);
  const urgent = level !== "ok" && !stale && server.canOps;
  const { color, icon: LevelIcon } = LEVEL[level];
  const amount = (used: number, free: number) => t("servers.room.usedFree", { used: fmtBytes(used), free: fmtBytes(free) });
  const size = (s: string | undefined) => s ?? t(usage.isLoading ? "servers.room.measuring" : "servers.room.notMeasured");
  const problem = draftError(draft);
  const canEdit = canAlert || server.canWrite;
  const nobody = draft.channelIds.length === 0;

  return (
    <SectionCard id="cleanup-disk" title={t("servers.room.title")} style={{ scrollMarginTop: 72 }}>
      <div style={{ display: "grid", gap: 22 }}>
        {!sample && (samples.isLoading ? <Skeleton height={96} /> : samples.isError ? <ErrorState onRetry={() => void samples.refetch()} /> : <p style={note}>{t("servers.room.noReadings")}</p>)}
        {sample && !online && <p role="status" style={{ ...note, color: "var(--c-tx2)" }}>{t("servers.room.offline", { time: formatDateTime(new Date(sample.ts).toISOString()) })}</p>}

        {sample && (
          <Block title={t("servers.room.disk")}>
            {disk ? (
              <>
                <MeterBar grow value={disk.pct} tone={level} text={formatPercent(disk.pct)} stale={stale} label={t("servers.room.disk")} />
                <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", fontSize: 13, color: "var(--c-tx2)" }}>
                  {!stale && (
                    <span data-testid="disk-level" style={{ display: "inline-flex", alignItems: "center", gap: 5, color, fontWeight: 600 }}>
                      <LevelIcon size={14} aria-hidden /> {t(`servers.room.level_${level}`)}
                    </span>
                  )}
                  <span>{amount(disk.used, disk.free)}</span>
                  {forecast && (
                    <span>
                      {forecast.kind === "collecting" ? t("servers.room.collecting") : forecast.kind === "steady" ? t("servers.room.steady") : t(forecast.days < 1 ? "servers.room.fullToday" : forecast.days === 1 ? "servers.room.fullInDay" : "servers.room.fullInDays", { days: forecast.days })}
                    </span>
                  )}
                </div>
              </>
            ) : <p style={note}>{t("servers.room.notMeasured")}</p>}
            {online && usage.isError && <RetryNote text={t("servers.room.usageFailed")} busy={usage.isFetching} onRetry={() => void usage.refetch()} />}
            {online && (usage.data || !usage.isError) && (
              <Facts
                rows={[
                  [t("servers.diskImages"), size(usage.data?.images.size)],
                  [t("servers.diskContainers"), size(usage.data?.containers.size)],
                  [t("servers.diskVolumes"), size(usage.data?.volumes.size)],
                  [t("servers.diskBuildCache"), size(usage.data?.buildCache.size)],
                  [t("servers.room.logs"), size(usage.data?.logsBytes == null ? undefined : fmtBytes(usage.data.logsBytes))],
                ]}
              />
            )}
          </Block>
        )}

        <Block title={t("servers.room.cleanup")}>
          <CleanupState server={server} events={events.data} />
          {server.canWrite && server.canOps && (
            <>
              {!online && <p style={note}>{t("servers.cleanOffline")}</p>}
              <CleanupNow server={server} primary={urgent} onPanel={setPanelOpen} />
            </>
          )}
        </Block>

        {sample && (
          <Block title={t("servers.room.memory")}>
            {mem ? <MeterBar grow value={mem.pct} tone={mem.pct >= 90 ? "crit" : mem.pct >= 80 ? "warn" : "ok"} text={formatPercent(mem.pct)} stale={stale} label={t("servers.room.memory")} showToneIcon /> : <p style={note}>{t("servers.room.notMeasured")}</p>}
            <Facts
              rows={[
                ...(mem ? [[t("servers.room.memoryUse"), amount(mem.used, mem.free)] as [string, string]] : []),
                [t("servers.swap"), swap === "unknown" ? t("servers.room.updateAgent") : swap === "none" ? t("servers.room.noSwap") : amount(swap.used, swap.free)],
              ]}
            />
          </Block>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!problem && (alertDirty || buildDirty)) save.mutate();
          }}
          style={{ display: "grid", gap: 14 }}
        >
          {monitors.isError && <RetryNote text={t("servers.room.alertsFailed")} busy={monitors.isFetching} onRetry={() => void monitors.refetch()} />}
          {noChannels && <RetryNote text={t("monitors.channelsFailed")} busy={channels.isFetching} onRetry={() => void channels.refetch()} />}
          <fieldset disabled={!canAlert || !monitors.isSuccess} style={{ border: 0, margin: 0, padding: 0, display: "grid", gap: 14, minWidth: 0 }}>
            <legend style={{ fontSize: 13, fontWeight: 600, color: "var(--c-tx)", padding: 0, marginBottom: 10 }}>{t("servers.room.alerts")}</legend>
            {monitors.isSuccess && !monitor && <p style={note}>{t("servers.room.noAlert")}</p>}
            {monitor && !monitor.enabled && <p style={note}>{t("servers.room.paused")} <Link href={`/monitors/${monitor.id}`} className="tg-textlink" style={{ color: "var(--c-lapis)" }}>{t("servers.room.openMonitor")}</Link></p>}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 12 }}>
              <Field label={t("servers.room.warnAt")} hint={t("servers.room.warnHint")} error={problem === "warnRange" || problem === "warnBelow" ? t(`servers.room.err_${problem}`) : undefined}>
                <NumberInput min={1} max={99} value={draft.warn} onChange={(e) => set({ warn: e.target.value })} />
              </Field>
              <Field label={t("servers.room.criticalAt")} error={problem === "criticalRange" ? t("servers.room.err_criticalRange") : undefined}>
                <NumberInput min={1} max={100} value={draft.critical} onChange={(e) => set({ critical: e.target.value })} />
              </Field>
            </div>
            {!noChannels && <ChannelChecks channels={channels.data && scopeByTeam(channels.data, server.teamId)} value={draft.channelIds} onChange={(channelIds) => set({ channelIds })} />}
            {monitors.isSuccess && nobody && <p data-testid="nobody-told" style={{ ...note, color: "var(--c-tx2)" }}>{t("servers.room.nobody")}</p>}
          </fieldset>

          <fieldset disabled={!server.canWrite} style={{ border: 0, margin: 0, padding: 0, display: "grid", gap: 10, minWidth: 0 }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 12 }}>
              <Field label={t("servers.room.buildLimit")}>
                <Select
                  value={draft.buildMode}
                  onChange={(v) => set({ buildMode: v === "fixed" ? "fixed" : "auto" })}
                  options={[{ value: "auto", label: t("servers.room.buildAuto") }, { value: "fixed", label: t("servers.room.buildFixed") }]}
                  disabled={!server.canWrite}
                />
              </Field>
              {draft.buildMode === "fixed" && (
                <Field label={t("servers.room.buildGb")} error={problem === "buildMin" ? t("servers.room.err_buildMin") : undefined}>
                  <NumberInput min={1} max={1024} step="0.5" inputMode="decimal" value={draft.buildGb} onChange={(e) => set({ buildGb: e.target.value })} />
                </Field>
              )}
            </div>
            <p style={note}>{t("servers.room.buildWhy")}</p>
          </fieldset>

          {canEdit ? (
            <div>
              <Btn type="submit" className="phone-wide" variant={urgent || panelOpen ? "ghost" : "primary"} loading={save.isPending} disabled={!!problem || !(alertDirty || buildDirty)}>{t("servers.save")}</Btn>
            </div>
          ) : <p style={note}>{t("servers.room.readOnly")}</p>}
          {save.isError && <p role="alert" style={{ ...note, color: "var(--c-r)" }}>{(save.error as Error).message}</p>}
        </form>

        <Block title={t("servers.room.events")}>
          {events.isPending ? <Skeleton height={18} /> : !events.data ? <RetryNote text={t("servers.room.eventsFailed")} busy={events.isFetching} onRetry={() => void events.refetch()} /> : events.data.length === 0 ? <p style={note}>{t("servers.room.noEvents")}</p> : (
            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 }}>
              {events.data.map((e, i) => <EventRow key={i} e={e} />)}
            </ul>
          )}
        </Block>
      </div>
    </SectionCard>
  );
}
