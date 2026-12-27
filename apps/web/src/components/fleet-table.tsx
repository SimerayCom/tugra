"use client";

import Link from "next/link";
import { memo } from "react";
import { fmtBytes, formatUptime } from "../lib/fleet";
import type { FleetTrendRow } from "../lib/types";
import { TrendCell } from "./trend-cell";
import { metricTone, tempTone, batteryTone, type FleetRow, type FleetSortKey, type SortDir, type MetricTone } from "../lib/fleet-view";
import { useT } from "../i18n/provider";
import { DataTable, type DataTableColumn } from "./data-table";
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

  const clusterFor = (r: FleetRow): Cluster => {
    const cid = r.server.clusterId;
    return cid ? { id: cid, name: clusterName?.(cid) ?? t("fleet.clustered") } : null;
  };
  const staleLabel = t("fleet.stale");
  const meter = (id: string, label: string, icon: LucideIcon, read: (r: FleetRow) => { value: number | null; tone: MetricTone; text: string }): DataTableColumn<FleetRow> => ({
    id, label, icon, sortKey: id, num: true, className: "whitespace-nowrap",
    cell: (r) => (
      <div className="flex justify-end">
        <MeterBar {...read(r)} stale={r.stale} label={label} />
      </div>
    ),
  });
  const pct = (v: number | null) => ({ value: v, tone: metricTone(v), text: pctText(v) });
  const columns: (DataTableColumn<FleetRow> | false)[] = [
    { id: "name", label: t("fleet.colServer"), icon: Server, sortKey: "name", className: "whitespace-nowrap", cell: (r) => <ServerCell row={r} staleLabel={staleLabel} /> },
    meter("cpu", t("fleet.colCpu"), Cpu, (r) => pct(r.cpu)),
    meter("mem", t("fleet.colMem"), MemoryStick, (r) => pct(r.memPct)),
    meter("disk", t("fleet.colDisk"), HardDrive, (r) => pct(r.diskPct)),
    !hidden.has("trend") && { id: "trend", label: t("fleet.colTrend"), cell: (r) => <TrendCell row={trends?.get(r.server.id)} cpuLabel={t("fleet.trendCpu")} memLabel={t("fleet.trendMem")} /> },
    !hidden.has("net") && { id: "net", label: t("fleet.colNet"), icon: ArrowDownUp, sortKey: "net", num: true, className: "whitespace-nowrap", cell: (r) => <span className={r.stale ? "text-(--c-tx3)" : "text-muted-foreground"}>{r.net === null ? "—" : `${fmtBytes(r.net)}/s`}</span> },
    !hidden.has("temp") && meter("temp", t("fleet.colTemp"), Thermometer, (r) => ({ value: r.temp, tone: tempTone(r.temp), text: r.temp === null ? "—" : `${r.temp.toFixed(0)}°C` })),
    !hidden.has("gpu") && meter("gpu", t("fleet.colGpu"), Gpu, (r) => pct(r.gpuUtil)),
    !hidden.has("battery") && meter("battery", t("fleet.colBattery"), BatteryMedium, (r) => ({ value: r.battery, tone: batteryTone(r.battery, r.batteryState), text: pctText(r.battery) })),
    !hidden.has("uptime") && { id: "uptime", label: t("fleet.colUptime"), icon: Clock, sortKey: "uptime", num: true, className: "whitespace-nowrap text-muted-foreground", cell: (r) => formatUptime(r.server.uptimeSeconds) },
    !hidden.has("agent") && { id: "agent", label: t("fleet.colAgent"), className: "whitespace-nowrap text-muted-foreground", cell: (r) => r.server.agentVersion ?? "—" },
    !hidden.has("cluster") && {
      id: "cluster", label: t("fleet.colCluster"), className: "whitespace-nowrap",
      cell: (r) => {
        const cluster = clusterFor(r);
        return cluster ? (
          <Link href={`/clusters/${enc(cluster.id)}`} className="fleet-clusterlink text-(--c-lapis) no-underline">{cluster.name}</Link>
        ) : (
          <span className="text-(--c-tx3)">—</span>
        );
      },
    },
  ];
  // Desktop: dense table. Mobile (<768px): the same rows as cards. Both render; CSS shows one.
  return (
    <>
      <DataTable
        label={t("fleet.title")}
        className="fleet-table-card"
        tableClassName="fleet-table"
        phone="none"
        dense
        rowClassName="fleet-row"
        columns={columns.filter((c): c is DataTableColumn<FleetRow> => !!c)}
        rows={rows}
        rowKey={(r) => r.server.id}
        sort={{ key: sortKey, dir: sortDir }}
        onSort={(k) => onSort(k as FleetSortKey)}
      />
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

/** The name covers the whole row (a stretched link), so the row is one native keyboard link. */
function ServerCell({ row, staleLabel }: { row: FleetRow; staleLabel: string }) {
  const s = row.server;
  return (
    <div className="flex items-center gap-2">
      <StatusDot status={s.status} stale={row.stale} />
      <TeamDot teamId={s.teamId} />
      <div className="min-w-0">
        <Link href={`/servers/${enc(s.id)}`} className="fleet-namelink font-medium text-foreground no-underline">
          {s.name}
          {row.stale && <span className="sr-only"> — {staleLabel}</span>}
        </Link>
        <div className="text-xs text-(--c-tx3)"><HostIcons server={s} />{s.hostname ?? s.publicIp ?? "—"}</div>
        <PanelChips panels={s.panels} />
      </div>
    </div>
  );
}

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
            <Link href={`/clusters/${enc(cluster.id)}`} className="fleet-clusterlink" style={{ marginLeft: "auto", color: "var(--c-lapis)", textDecoration: "none", fontSize: 12 }}>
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
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 10, fontSize: 12, color: "var(--c-tx3)" }}>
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
      <div style={{ fontSize: 12, color: "var(--c-tx3)", textTransform: "uppercase", letterSpacing: ".05em" }}>{label}</div>
      <div className="mono" style={{ fontSize: 16, fontWeight: 700, color: pctColor(value, stale) }}>{value === null ? "—" : formatPercent(value)}</div>
    </div>
  );
}

const pctText = (v: number | null) => (v === null ? "—" : formatPercent(v));
