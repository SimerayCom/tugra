"use client";

import { ArrowDownUp, Cpu, HardDrive, MemoryStick } from "lucide-react";
import { fmtBytes } from "../lib/fleet";
import { metricTone } from "../lib/fleet-view";
import { formatPercent } from "../lib/format";
import type { DataTableColumn } from "./data-table";
import { MeterBar } from "./meter-bar";

export interface ContainerUsage {
  cpu: number;
  memPct: number;
  memUsed: number;
  memTotal: number;
  netRx: number;
  netTx: number;
  blkRead: number;
  blkWrite: number;
}

/** CPU, memory, network and disk of a container: the same four columns wherever containers are listed. A row without numbers (stopped) shows a dash. */
export function usageColumns<T extends object>(t: (key: string) => string, usageOf: (row: T) => ContainerUsage | null = (row) => row as unknown as ContainerUsage): DataTableColumn<T>[] {
  const cell = (show: (u: ContainerUsage) => React.ReactNode) => (row: T) => {
    const u = usageOf(row);
    return u ? show(u) : <span className="text-(--c-tx3)">—</span>;
  };
  const rate = "whitespace-nowrap text-muted-foreground tabular-nums";
  return [
    { id: "cpu", label: t("servers.cpu"), icon: Cpu, cell: cell((u) => <MeterBar value={u.cpu} tone={metricTone(u.cpu)} text={formatPercent(u.cpu)} label={t("servers.cpu")} />) },
    {
      id: "ram",
      label: t("servers.ram"),
      icon: MemoryStick,
      cell: cell((u) => (
        <div>
          <MeterBar value={u.memPct} tone={metricTone(u.memPct)} text={formatPercent(u.memPct)} label={t("servers.ram")} />
          <span className="mt-0.5 block text-xs whitespace-nowrap text-(--c-tx3)">{fmtBytes(u.memUsed)} / {fmtBytes(u.memTotal)}</span>
        </div>
      )),
    },
    { id: "net", label: t("servers.net"), icon: ArrowDownUp, className: rate, cell: cell((u) => `↓${fmtBytes(u.netRx)}/s ↑${fmtBytes(u.netTx)}/s`) },
    { id: "disk", label: t("servers.disk"), icon: HardDrive, className: rate, cell: cell((u) => `r${fmtBytes(u.blkRead)}/s w${fmtBytes(u.blkWrite)}/s`) },
  ];
}
