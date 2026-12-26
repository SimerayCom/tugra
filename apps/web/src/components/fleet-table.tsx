"use client";

import Link from "next/link";
import { memo, type ReactNode, type CSSProperties } from "react";
import { fmtBytes, formatUptime } from "../lib/fleet";
import type { FleetTrendRow } from "../lib/types";
import { TrendCell } from "./trend-cell";
import { metricTone, tempTone, batteryTone, type FleetRow, type FleetSortKey, type SortDir, type MetricTone } from "../lib/fleet-view";
import { useT } from "../i18n/provider";
import { Card, EmptyState, StatusDot } from "./ui";
import { TeamDot } from "./team-scope";
import { MeterBar } from "./meter-bar";
import { HostIcons, hostKey } from "./host-icons";
import { PanelChips } from "./panel-chips";
import { Server, Cpu, MemoryStick, HardDrive, ArrowDownUp, Thermometer, Gpu, BatteryMedium, Clock, type LucideIcon } from "lucide-react";
import { formatPercent } from "../lib/format";

const TONE_COLOR: Record<string, string> = { ok: "var(--c-tx)", warn: "var(--c-am)", crit: "var(--c-r)" };
const enc = encodeURIComponent;

type Cluster = { id: string; name: string } | null;

/** Dense all-servers live table: one row per server, sortable, with threshold colouring and
 *  stale-greying. The server name is a stretched link covering the row (keyboard + mouse); the
 *  cluster chip opens the cluster. */
/** The columns that can be hidden (the server and its CPU, memory and disk always show). */
export const FLEET_OPTIONAL_COLUMNS = ["trend", "net", "temp", "gpu", "battery", "uptime", "agent", "cluster"] as const;
export type FleetOptionalColumn = (typeof FLEET_OPTIONAL_COLUMNS)[number];
const NONE_HIDDEN: ReadonlySet<FleetOptionalColumn> = new Set();

export function FleetTable({
  rows,
  sortKey,
  sortDir,
  onSort,
  clusterName,
  trends,
  hidden = NONE_HIDDEN,
}: {
  /** Columns the user chose not to see (the cards on a phone show everything). */
  hidden?: ReadonlySet<FleetOptionalColumn>;
  /** Recent CPU/RAM trend per server (batch endpoint) → the sparkline column; absent → "—" cells. */
  trends?: Map<string, FleetTrendRow>;
  rows: FleetRow[];
  sortKey: FleetSortKey;
  sortDir: SortDir;
  onSort: (key: FleetSortKey) => void;
  clusterName?: (id: string) => string | null;
}) {
  const t = useT();

  if (rows.length === 0) {
    return (
      <Card style={{ padding: 24 }}>
        <div role="status">
          <EmptyState>{t("fleet.noMatch")}</EmptyState>
        </div>
      </Card>
    );
  }

  const sortProps = { sortKey, sortDir, onSort };
  const clusterFor = (r: FleetRow): Cluster => {
    const cid = r.server.clusterId;
    return cid ? { id: cid, name: clusterName?.(cid) ?? t("fleet.clustered") } : null;
  };
  const staleLabel = t("fleet.stale");
  // Desktop: dense table. Mobile (<768px): the same rows as cards. Both render; CSS shows one.
  return (
    <>
      <div className="fleet-table-card">
        <Card style={{ padding: 0 }}>
          <div role="region" aria-label={t("fleet.title")} tabIndex={0} className="tg-tablewrap">
            <table className="fleet-table" style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
              <caption className="sr-only">{t("fleet.title")}</caption>
              <thead>
                <tr style={{ textAlign: "left", color: "var(--c-tx3)", borderBottom: "1px solid var(--c-bd)" }}>
                  <SortTh k="name" label={t("fleet.colServer")} icon={Server} {...sortProps} />
                  <SortTh k="cpu" label={t("fleet.colCpu")} icon={Cpu} num {...sortProps} />
                  <SortTh k="mem" label={t("fleet.colMem")} icon={MemoryStick} num {...sortProps} />
                  <SortTh k="disk" label={t("fleet.colDisk")} icon={HardDrive} num {...sortProps} />
                  {!hidden.has("trend") && <Th>{t("fleet.colTrend")}</Th>}
                  {!hidden.has("net") && <SortTh k="net" label={t("fleet.colNet")} icon={ArrowDownUp} num {...sortProps} />}
                  {!hidden.has("temp") && <SortTh k="temp" label={t("fleet.colTemp")} icon={Thermometer} num {...sortProps} />}
                  {!hidden.has("gpu") && <SortTh k="gpu" label={t("fleet.colGpu")} icon={Gpu} num {...sortProps} />}
                  {!hidden.has("battery") && <SortTh k="battery" label={t("fleet.colBattery")} icon={BatteryMedium} num {...sortProps} />}
                  {!hidden.has("uptime") && <SortTh k="uptime" label={t("fleet.colUptime")} icon={Clock} num {...sortProps} />}
                  {!hidden.has("agent") && <Th>{t("fleet.colAgent")}</Th>}
                  {!hidden.has("cluster") && <Th>{t("fleet.colCluster")}</Th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <FleetRowView key={r.server.id} row={r} cluster={clusterFor(r)} staleLabel={staleLabel} trend={trends?.get(r.server.id)} hidden={hidden} />
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
      <ul className="fleet-cards" aria-label={t("fleet.title")}>
        {rows.map((r) => (
          <FleetCardView key={r.server.id} row={r} cluster={clusterFor(r)} staleLabel={staleLabel} trend={trends?.get(r.server.id)} />
        ))}
      </ul>
    </>
  );
}

const panelKey = (r: FleetRow) => [hostKey(r.server), ...(r.server.panels ?? []).map((p) => p.id)].join();

const pctColor = (value: number | null, stale: boolean) =>
  value === null || stale ? "var(--c-tx3)" : TONE_COLOR[metricTone(value)];

const FleetRowView = memo(
  function FleetRowView({ row, cluster, staleLabel, trend, hidden }: { row: FleetRow; cluster: Cluster; staleLabel: string; trend?: FleetTrendRow; hidden: ReadonlySet<FleetOptionalColumn> }) {
    const t = useT();
    const s = row.server;
    return (
      <tr className="fleet-row" style={{ borderBottom: "1px solid var(--c-bd)", position: "relative" }}>
        <Td>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <StatusDot status={s.status} stale={row.stale} />
            <TeamDot teamId={s.teamId} />
            <div style={{ minWidth: 0 }}>
              <Link href={`/servers/${enc(s.id)}`} className="fleet-namelink" style={{ color: "var(--c-tx)", textDecoration: "none", fontWeight: 500 }}>
                {s.name}
                {row.stale && <span className="sr-only"> — {staleLabel}</span>}
              </Link>
              <div className="mono" style={{ fontSize: 11, color: "var(--c-tx3)" }}><HostIcons server={s} />{s.hostname ?? s.publicIp ?? "—"}</div>
              <PanelChips panels={s.panels} />
            </div>
          </div>
        </Td>
        <MeterTd value={row.cpu} tone={metricTone(row.cpu)} text={pctText(row.cpu)} stale={row.stale} label={t("fleet.colCpu")} />
        <MeterTd value={row.memPct} tone={metricTone(row.memPct)} text={pctText(row.memPct)} stale={row.stale} label={t("fleet.colMem")} />
        <MeterTd value={row.diskPct} tone={metricTone(row.diskPct)} text={pctText(row.diskPct)} stale={row.stale} label={t("fleet.colDisk")} />
        {!hidden.has("trend") && (
          <Td>
            <TrendCell row={trend} cpuLabel={t("fleet.trendCpu")} memLabel={t("fleet.trendMem")} />
          </Td>
        )}
        {!hidden.has("net") && (
          <Td num className="mono" style={{ color: row.stale ? "var(--c-tx3)" : "var(--c-tx2)" }}>
            {row.net === null ? "—" : `${fmtBytes(row.net)}/s`}
          </Td>
        )}
        {!hidden.has("temp") && <MeterTd value={row.temp} tone={tempTone(row.temp)} text={row.temp === null ? "—" : `${row.temp.toFixed(0)}°C`} stale={row.stale} label={t("fleet.colTemp")} />}
        {!hidden.has("gpu") && <MeterTd value={row.gpuUtil} tone={metricTone(row.gpuUtil)} text={pctText(row.gpuUtil)} stale={row.stale} label={t("fleet.colGpu")} />}
        {!hidden.has("battery") && <MeterTd value={row.battery} tone={batteryTone(row.battery, row.batteryState)} text={row.battery === null ? "—" : formatPercent(row.battery)} stale={row.stale} label={t("fleet.colBattery")} />}
        {!hidden.has("uptime") && <Td num className="mono" style={{ color: "var(--c-tx2)" }}>{formatUptime(s.uptimeSeconds)}</Td>}
        {!hidden.has("agent") && <Td className="mono" style={{ color: "var(--c-tx3)" }}>{s.agentVersion ?? "—"}</Td>}
        {!hidden.has("cluster") && <Td>
          {cluster ? (
            <Link href={`/clusters/${enc(cluster.id)}`} className="fleet-clusterlink" style={{ color: "var(--c-lapis)", textDecoration: "none", fontSize: 11.5 }}>
              {cluster.name}
            </Link>
          ) : (
            <span style={{ color: "var(--c-tx3)" }}>—</span>
          )}
        </Td>}
      </tr>
    );
  },
  (a, b) =>
    a.staleLabel === b.staleLabel &&
    a.cluster?.id === b.cluster?.id &&
    a.cluster?.name === b.cluster?.name &&
    panelKey(a.row) === panelKey(b.row) &&
    a.row.stale === b.row.stale &&
    a.row.cpu === b.row.cpu &&
    a.row.memPct === b.row.memPct &&
    a.row.diskPct === b.row.diskPct &&
    a.row.net === b.row.net &&
    a.row.temp === b.row.temp &&
    a.row.gpuUtil === b.row.gpuUtil &&
    a.row.gpuTemp === b.row.gpuTemp &&
    a.row.battery === b.row.battery &&
    a.row.batteryState === b.row.batteryState &&
    a.trend === b.trend &&
    a.hidden === b.hidden &&
    a.row.server === b.row.server, // ServerView is replaced wholesale on a refetch; ref-equal when unchanged
);

const FleetCardView = memo(
  function FleetCardView({ row, cluster, staleLabel, trend }: { row: FleetRow; cluster: Cluster; staleLabel: string; trend?: FleetTrendRow }) {
    const t = useT();
    const s = row.server;
    return (
      <li className="fleet-card" style={{ listStyle: "none", position: "relative", border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: 12 }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 10 }}>
          <StatusDot status={s.status} stale={row.stale} />
          <TeamDot teamId={s.teamId} />
          <Link href={`/servers/${enc(s.id)}`} className="fleet-namelink" style={{ color: "var(--c-tx)", textDecoration: "none", fontWeight: 600, fontSize: 14, minWidth: 0 }}>
            {s.name}
            {row.stale && <span className="sr-only"> — {staleLabel}</span>}
          </Link>
          <HostIcons server={s} />
          <PanelChips panels={s.panels} />
          {cluster && (
            <Link href={`/clusters/${enc(cluster.id)}`} className="fleet-clusterlink" style={{ marginLeft: "auto", color: "var(--c-lapis)", textDecoration: "none", fontSize: 11 }}>
              {cluster.name}
            </Link>
          )}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
          <Gauge label={t("fleet.colCpu")} value={row.cpu} stale={row.stale} />
          <Gauge label={t("fleet.colMem")} value={row.memPct} stale={row.stale} />
          <Gauge label={t("fleet.colDisk")} value={row.diskPct} stale={row.stale} />
        </div>
        <div style={{ marginTop: 10 }}>
          <TrendCell row={trend} cpuLabel={t("fleet.trendCpu")} memLabel={t("fleet.trendMem")} width={96} height={24} />
        </div>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 10, fontSize: 11, color: "var(--c-tx3)" }}>
          <span>{t("fleet.colNet")} <b style={{ color: "var(--c-tx2)", fontWeight: 500 }}>{row.net === null ? "—" : `${fmtBytes(row.net)}/s`}</b></span>
          {row.temp !== null && <span>{t("fleet.colTemp")} <b style={{ color: "var(--c-tx2)", fontWeight: 500 }}>{`${row.temp.toFixed(0)}°C`}</b></span>}
          {row.gpuUtil !== null && <span>{t("fleet.colGpu")} <b style={{ color: "var(--c-tx2)", fontWeight: 500 }}>{formatPercent(row.gpuUtil)}</b></span>}
          {row.battery !== null && <span>{t("fleet.colBattery")} <b style={{ color: "var(--c-tx2)", fontWeight: 500 }}>{formatPercent(row.battery)}</b></span>}
          <span>{t("fleet.colUptime")} <b style={{ color: "var(--c-tx2)", fontWeight: 500 }}>{formatUptime(s.uptimeSeconds)}</b></span>
          <span>{t("fleet.colAgent")} <b style={{ color: "var(--c-tx2)", fontWeight: 500 }}>{s.agentVersion ?? "—"}</b></span>
        </div>
      </li>
    );
  },
  (a, b) =>
    a.staleLabel === b.staleLabel &&
    a.cluster?.id === b.cluster?.id &&
    a.cluster?.name === b.cluster?.name &&
    panelKey(a.row) === panelKey(b.row) &&
    a.row.stale === b.row.stale &&
    a.row.cpu === b.row.cpu &&
    a.row.memPct === b.row.memPct &&
    a.row.diskPct === b.row.diskPct &&
    a.row.net === b.row.net &&
    a.row.temp === b.row.temp &&
    a.row.gpuUtil === b.row.gpuUtil &&
    a.row.gpuTemp === b.row.gpuTemp &&
    a.row.battery === b.row.battery &&
    a.row.batteryState === b.row.batteryState &&
    a.trend === b.trend &&
    a.row.server === b.row.server,
);

function Gauge({ label, value, stale }: { label: string; value: number | null; stale: boolean }) {
  return (
    <div style={{ background: "var(--c-el)", borderRadius: "var(--r1)", padding: "8px 6px", textAlign: "center" }}>
      <div style={{ fontSize: 11, color: "var(--c-tx3)", textTransform: "uppercase", letterSpacing: ".05em" }}>{label}</div>
      <div className="mono" style={{ fontSize: 16, fontWeight: 700, color: pctColor(value, stale) }}>{value === null ? "—" : formatPercent(value)}</div>
    </div>
  );
}

function SortTh({ k, label, num, icon: Icon, sortKey, sortDir, onSort }: {
  k: FleetSortKey; label: string; num?: boolean; icon?: LucideIcon; sortKey: FleetSortKey; sortDir: SortDir; onSort: (key: FleetSortKey) => void;
}) {
  const active = sortKey === k;
  return (
    <th
      // aria-sort belongs on the column header, not the button, so screen readers announce the sort.
      aria-sort={active ? (sortDir === "asc" ? "ascending" : "descending") : undefined}
      style={{ padding: 0, whiteSpace: "nowrap", textAlign: num ? "right" : "left" }}
    >
      <button
        type="button"
        className="fleet-sort"
        onClick={() => onSort(k)}
        style={{
          all: "unset", cursor: "pointer", display: "inline-flex", gap: 5, alignItems: "center",
          padding: "10px 14px", width: "100%", boxSizing: "border-box", justifyContent: num ? "flex-end" : "flex-start",
          fontWeight: 500, color: active ? "var(--c-tx)" : "var(--c-tx3)", fontSize: 11.5,
        }}
      >
        {Icon && <Icon size={13} aria-hidden strokeWidth={2} style={{ flexShrink: 0, opacity: active ? 0.9 : 0.5 }} />}
        {label}
        <span aria-hidden="true" style={{ opacity: active ? 1 : 0.25, fontSize: 9 }}>{active && sortDir === "asc" ? "▲" : "▼"}</span>
      </button>
    </th>
  );
}

const pctText = (v: number | null) => (v === null ? "—" : formatPercent(v));

/** A right-aligned table cell holding a MeterBar (bar + value). Replaces the old text-only PctTd. */
function MeterTd({ value, tone, text, stale, label }: { value: number | null; tone: MetricTone; text: string; stale: boolean; label: string }) {
  return (
    <Td num>
      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <MeterBar value={value} tone={tone} text={text} stale={stale} label={label} />
      </div>
    </Td>
  );
}

function Th({ children }: { children: ReactNode }) {
  return <th style={{ padding: "10px 14px", fontWeight: 500, whiteSpace: "nowrap", fontSize: 11.5 }}>{children}</th>;
}
function Td({ children, num, className, style }: { children: ReactNode; num?: boolean; className?: string; style?: CSSProperties }) {
  return (
    <td className={className} style={{ padding: "9px 14px", whiteSpace: "nowrap", textAlign: num ? "right" : "left", fontVariantNumeric: "tabular-nums", ...style }}>
      {children}
    </td>
  );
}
