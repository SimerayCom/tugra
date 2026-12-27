"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { fmtBytes } from "../lib/fleet";
import { containerBadges } from "../lib/container-badges";
import type { ContainerInventoryRow, HostContainer } from "../lib/types";
import { useT } from "../i18n/provider";
import { Card, EmptyState, Spinner, Badge, Btn } from "./ui";
import { usageColumns } from "./container-columns";
import { DataTable, type DataTableColumn } from "./data-table";
import { Server, Play, RotateCw, Square, ScrollText, Trash2, Boxes, Database, Box, type LucideIcon } from "lucide-react";
import { Modal } from "./modal";
import { LiveLogsCard } from "./live-logs-card";
import { useToast } from "./toast";
import { useShowSystemContainers, splitSystem } from "../lib/system-containers";
import { TypedConfirmField } from "./typed-confirm-field";

/** Live inventory of every container on a server (Tugra + others) with its latest CPU/RAM/Net/Disk.
 *  Read-level stats; writers can also open any container's live logs from here. Polls (no SSE for stats). */
/** `online`: the server's agent is connected. Offline, the list is the last one it reported and nothing can be done to a container. */
export function ServerContainersCard({ id, canWrite = false, online = true }: { id: string; canWrite?: boolean; online?: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const [logsFor, setLogsFor] = useState<string | null>(null);
  const [showSystem, setShowSystem] = useShowSystemContainers();
  const [removeFor, setRemoveFor] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const { data, isLoading } = useQuery({
    queryKey: ["serverContainers", id],
    queryFn: () => api.getServerContainers(id),
    refetchInterval: 5000,
  });
  // Stopped containers don't report `docker stats`, so they're absent from the running-only inventory
  // above. This live `docker ps -a` list surfaces them so a writer can Start them again. The endpoint is
  // writer-gated, so only fetch it when the user can act (a viewer couldn't Start anyway).
  const { data: allData } = useQuery({
    queryKey: ["serverContainersAll", id],
    queryFn: () => api.getServerContainersAll(id),
    refetchInterval: 5000,
    enabled: canWrite && online,
  });
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["serverContainers", id] });
    qc.invalidateQueries({ queryKey: ["serverContainersAll", id] });
  };
  const act = useMutation({
    mutationFn: (v: { container: string; action: "start" | "restart" | "stop" | "remove"; confirmName?: string }) =>
      api.containerAction(id, v.container, v.action, v.confirmName),
    onSuccess: (_data, v) => {
      invalidate();
      // Confirm the action landed — a stopped container also drops out of the running-only inventory,
      // so without this the row would just vanish with no sign it worked.
      const key =
        v.action === "stop" ? "servers.containerStopped"
        : v.action === "start" ? "servers.containerStarted"
        : v.action === "restart" ? "servers.containerRestarted"
        : "servers.containerRemoved";
      toast(t(key), "success");
    },
    onError: (e) => toast((e as Error).message, "error"),
  });
  const rows = data?.containers ?? [];
  // Only the containers that are NOT currently running (so they aren't already in the stats table above).
  const runningNames = new Set(rows.map((r) => r.name));
  const stoppedAll = (allData?.containers ?? []).filter((c) => c.state !== "running" && !runningNames.has(c.name));
  const { visible, system } = splitSystem(rows, showSystem);
  const stopped = showSystem ? stoppedAll : stoppedAll.filter((c) => c.kind !== "system");
  const systemCount = system.count + stoppedAll.filter((c) => c.kind === "system").length;

  if (isLoading && rows.length === 0) {
    return <Card style={{ padding: 16, display: "flex", justifyContent: "center" }}><Spinner /></Card>;
  }
  // Gate the empty state on data ABSENCE only — a failed BACKGROUND poll keeps the last-good rows in
  // `data`, so keying on isError here would flash "no containers" over a populated table on any blip.
  if (rows.length === 0 && stoppedAll.length === 0) {
    return <Card style={{ padding: 16 }}><EmptyState>{t("servers.noContainers")}</EmptyState></Card>;
  }

  const busy = act.isPending || !online;
  const list: ListedContainer[] = [...visible, ...stopped];
  const columns: DataTableColumn<ListedContainer>[] = [
    { id: "name", label: t("servers.containerName"), icon: Server, wide: true, cell: (r) => <NameCell row={r} /> },
    ...usageColumns<ListedContainer>(t, (r) => (isStopped(r) ? null : r)),
    ...(canWrite
      ? [{
          id: "actions",
          label: t("servers.rowActions"),
          header: <span className="sr-only">{t("servers.rowActions")}</span>,
          wide: true,
          className: "text-right",
          cell: (r: ListedContainer) => (
            <div className="flex flex-wrap justify-end gap-1.5">
              {r.kind !== "system" && (isStopped(r) ? (
                <Btn variant="ghost" icon={Play} onClick={() => act.mutate({ container: r.name, action: "start" })} disabled={busy}>{t("servers.containerStart")}</Btn>
              ) : (
                <>
                  <Btn variant="ghost" icon={RotateCw} onClick={() => act.mutate({ container: r.name, action: "restart" })} disabled={busy}>{t("servers.containerRestart")}</Btn>
                  <Btn variant="dangerGhost" icon={Square} onClick={() => act.mutate({ container: r.name, action: "stop" })} disabled={busy}>{t("servers.containerStop")}</Btn>
                </>
              ))}
              {!isStopped(r) && <Btn variant="ghost" icon={ScrollText} onClick={() => setLogsFor(r.name)}>{t("servers.containerLogs")}</Btn>}
              {r.kind === "other" && <Btn variant="dangerGhost" icon={Trash2} onClick={() => { setRemoveFor(r.name); setConfirmText(""); }} disabled={busy}>{t("servers.containerRemove")}</Btn>}
            </div>
          ),
        }]
      : []),
  ];

  return (
    <>
      {!online && <p role="note" data-testid="containers-offline" style={{ margin: "0 0 8px", fontSize: 12.5, color: "var(--c-am)" }}>{t("servers.containersOffline")}</p>}
      {systemCount > 0 && (
        <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 8 }}>
          <Btn variant="ghost" icon={Server} aria-pressed={showSystem} onClick={() => setShowSystem(!showSystem)}>
            {showSystem ? t("servers.hideSystemContainers") : t("servers.showSystemContainers")}
          </Btn>
        </div>
      )}
      <DataTable
        label={t("servers.tabContainers")}
        columns={columns}
        rows={list}
        rowKey={(r) => r.name}
        minWidth={820}
        rowStyle={(r) => (isStopped(r) ? { opacity: 0.92 } : undefined)}
        footer={!showSystem && systemCount > 0 && (
          <span className="inline-flex items-center gap-1.5">
            <KindIcon kind="system" />
            {t("servers.systemSummary", { count: systemCount, cpu: system.cpu.toFixed(0), ram: fmtBytes(system.memUsed) })}
          </span>
        )}
      />

      {logsFor && (
        <Modal
          onClose={() => setLogsFor(null)}
          ariaLabel={t("servers.containerLogs")}
          zIndex={9000}
          backdropStyle={{ background: "rgba(0,0,0,0.55)", backdropFilter: "blur(3px)", alignItems: "flex-start", paddingTop: "6vh" }}
          cardStyle={{ width: 820, maxWidth: "94vw", background: "var(--c-sb)", padding: 16 }}
        >
          <LiveLogsCard basePath={`/servers/${id}/containers`} container={logsFor} title={logsFor} />
        </Modal>
      )}

      {removeFor && (
        <Modal
          onClose={() => { setRemoveFor(null); setConfirmText(""); }}
          ariaLabel={t("servers.containerRemoveTitle")}
          zIndex={9000}
          backdropStyle={{ background: "rgba(0,0,0,0.55)", backdropFilter: "blur(3px)", alignItems: "flex-start", paddingTop: "12vh" }}
          cardStyle={{ width: 460, maxWidth: "92vw", background: "var(--c-sb)", padding: 20 }}
        >
          <h2 style={{ fontSize: 15, fontWeight: 700, margin: "0 0 10px" }}>{t("servers.containerRemoveTitle")}</h2>
          <p style={{ fontSize: 13, color: "var(--c-tx2)", margin: "0 0 14px" }}>{t("servers.containerRemoveBody", { name: removeFor })}</p>
          <TypedConfirmField autoFocus mono expected={removeFor} value={confirmText} onChange={setConfirmText} label={t("servers.containerRemoveType", { name: removeFor })} />
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
            <Btn variant="ghost" onClick={() => { setRemoveFor(null); setConfirmText(""); }}>{t("servers.cancel")}</Btn>
            <Btn
              variant="danger"
              disabled={confirmText !== removeFor || act.isPending}
              onClick={() => act.mutate(
                { container: removeFor, action: "remove", confirmName: removeFor },
                { onSuccess: () => { setRemoveFor(null); setConfirmText(""); } },
              )}
            >
              {t("servers.containerRemove")}
            </Btn>
          </div>
        </Modal>
      )}
    </>
  );
}

/** A running container with its numbers, or one that exists but does not run (no numbers, only its state). */
type ListedContainer = ContainerInventoryRow | HostContainer;
const isStopped = (r: ListedContainer): r is HostContainer => !("cpu" in r);

function NameCell({ row }: { row: ListedContainer }) {
  const t = useT();
  const href = row.resourceId ? (row.kind === "db" ? `/databases/${row.resourceId}` : `/apps/${row.resourceId}`) : null;
  const stopped = isStopped(row);
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5 font-medium">
        <KindIcon kind={row.kind} />
        {href ? <Link href={href} className="text-foreground no-underline">{row.label}</Link> : row.label}
        {row.kind === "system" && <Badge tone="muted">{t("servers.systemBadge")}</Badge>}
        {stopped && <Badge tone="muted">{t("servers.stopped")}</Badge>}
        {stopped && <span className="mono text-xs font-normal text-(--c-tx3)">{row.state}</span>}
        {/* A running row reported docker stats, so it gets status=running: the exit badge belongs to a stopped one, where
            "Exit 137" / "OOM" matter most; restarts/unhealthy/OOM still surface on both. */}
        {containerBadges({ ...row, status: stopped ? row.state : "running" }).map((b) => (
          <Badge key={b.key} tone={b.tone}>{t(`servers.badge_${b.key}`, b.vars)}</Badge>
        ))}
      </div>
      <div className="mono mt-0.5 text-xs break-all text-(--c-tx3)">{row.name}</div>
    </>
  );
}

const KIND_ICON: Record<ContainerInventoryRow["kind"], LucideIcon> = {
  app: Boxes,
  db: Database,
  system: Server,
  other: Box,
};
/** Small type glyph (app/db/system/other) before a container's name so the list scans by kind at a glance.
 *  Decorative: the row's label and badges already carry the same meaning for assistive tech. */
function KindIcon({ kind }: { kind: ContainerInventoryRow["kind"] }) {
  const Icon = KIND_ICON[kind] ?? Box;
  return <Icon size={15} strokeWidth={2} aria-hidden style={{ flexShrink: 0, opacity: 0.65 }} />;
}
