"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { Box, Boxes, Database, Server, type LucideIcon } from "lucide-react";
import { api, appFaviconUrl, appIconUrl, databaseIconUrl } from "../lib/api";
import { fmtBytes } from "../lib/fleet";
import { ENGINE_LOGO } from "../lib/template-icons";
import type { HottestContainerRow } from "../lib/types";
import { useT } from "../i18n/provider";
import { Btn, Card } from "./ui";
import { DataTable, type DataTableColumn } from "./data-table";
import { usageColumns } from "./container-columns";
import { ResourceIcon } from "./resource-icon";
import { SkeletonTable } from "./skeleton";
import { useShowSystemContainers, splitSystem } from "../lib/system-containers";

const HOTTEST_LIMIT = 8;
// Over-fetch so hiding Tugra's own containers still leaves a full list of the user's.
const HOTTEST_FETCH = 30;
const KIND_ICON: Record<HottestContainerRow["kind"], LucideIcon> = { app: Boxes, db: Database, system: Server, other: Box };

/** Fleet-wide "hottest containers": the live containers across every server the caller can see, ranked by
 *  CPU (one hub call; the hub scopes it to the caller's servers). Polls like the other fleet widgets. */
export function HottestContainersCard({ teamId }: { teamId?: string | null }) {
  const t = useT();
  const [showSystem, setShowSystem] = useShowSystemContainers();
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["fleetHottestContainers", teamId ?? null],
    queryFn: () => api.getFleetHottestContainers(HOTTEST_FETCH, teamId ?? undefined),
    select: (d) => (Array.isArray(d) ? d : []),
    refetchInterval: 10_000,
  });
  const { visible, system } = splitSystem(data ?? [], showSystem);
  const rows = visible.slice(0, HOTTEST_LIMIT);
  const total = visible.length;
  const title = t("dashboard.hottest");
  const columns: DataTableColumn<HottestContainerRow>[] = [
    { id: "rank", rowHeader: true, label: t("dashboard.hottestRank"), className: "text-(--c-tx3) tabular-nums", cell: (_r, i) => i + 1 },
    { id: "name", label: t("servers.containerName"), icon: Box, wide: true, cell: (r) => <ContainerNameCell row={r} /> },
    { id: "server", label: t("servers.server"), icon: Server, cell: (r) => <Link href={`/servers/${r.serverId}`} className="text-muted-foreground no-underline">{r.serverName}</Link> },
    ...usageColumns<HottestContainerRow>(t),
  ];
  return (
    <section aria-labelledby="hottest-title" style={{ marginBottom: 28 }}>
      <div id="hottest-title" style={{ fontSize: 13, fontWeight: 600, color: "var(--c-tx)" }}>{title}</div>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap", margin: "2px 0 10px" }}>
        <div style={{ fontSize: 12, lineHeight: 1.4, color: "var(--c-tx3)" }}>
          {t("dashboard.hottestHint")}
          {!showSystem && system.count > 0 && (
            <span style={{ display: "block" }}>{t("servers.systemSummary", { count: system.count, cpu: system.cpu.toFixed(0), ram: fmtBytes(system.memUsed) })}</span>
          )}
        </div>
        {system.count > 0 && (
          <Btn variant="ghost" icon={Server} aria-pressed={showSystem} onClick={() => setShowSystem(!showSystem)}>
            {showSystem ? t("servers.hideSystemContainers") : t("servers.showSystemContainers")}
          </Btn>
        )}
      </div>
      {isLoading ? (
        <SkeletonTable rows={3} />
      ) : isError && data === undefined ? (
        <Card style={{ padding: 16 }}>
          <div role="alert" style={{ minHeight: 80, display: "flex", alignItems: "center", justifyContent: "center", gap: 12, flexWrap: "wrap", fontSize: 12, color: "var(--c-tx3)", textAlign: "center" }}>
            {t("dashboard.hottestError")}
            <Btn variant="ghost" onClick={() => void refetch()}>{t("errors.retry")}</Btn>
          </div>
        </Card>
      ) : rows.length === 0 ? (
        <Card style={{ padding: 16 }}>
          <div role="status" style={{ minHeight: 80, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, color: "var(--c-tx3)", textAlign: "center" }}>
            {t("dashboard.hottestEmpty")}
          </div>
        </Card>
      ) : (
        <DataTable
          label={title}
          columns={columns}
          rows={rows}
          rowKey={(r) => `${r.serverId}/${r.containerName}`}
          minWidth={760}
          footer={total > rows.length && <Link href="/fleet" className="font-medium text-(--c-lapis) no-underline">{t("dashboard.seeAll", { n: total })}</Link>}
        />
      )}
    </section>
  );
}

/** The app's or database's own icon; the kind's symbol for any other container (and from a hub that sends no icon). */
function RowIcon({ row }: { row: HottestContainerRow }) {
  const Icon = KIND_ICON[row.kind] ?? Box;
  const symbol = <Icon size={15} strokeWidth={2} aria-hidden style={{ flexShrink: 0, opacity: 0.65 }} />;
  const { icon, resourceId: id } = row;
  if (!icon || !id) return symbol;
  const db = row.kind === "db";
  const brand = icon.imageKey ?? (icon.brand && db ? ENGINE_LOGO[icon.brand] : icon.brand);
  return (
    <span aria-hidden style={{ display: "inline-flex", flexShrink: 0 }}>
      <ResourceIcon
        iconUrl={db ? databaseIconUrl(id, icon.updatedAt) : appIconUrl(id, icon.updatedAt)}
        iconKey={icon.key}
        faviconUrl={appFaviconUrl(id, icon.favicon)}
        brand={brand ? { slug: brand } : null}
        size={16}
        fallback={symbol}
      />
    </span>
  );
}

function ContainerNameCell({ row }: { row: HottestContainerRow }) {
  // An app/database opens its own page; any other container (Coolify-managed, compose, Tugra's own) opens the
  // server's Containers tab, so every row leads somewhere.
  const href = row.resourceId
    ? row.kind === "db" ? `/databases/${row.resourceId}` : `/apps/${row.resourceId}`
    : `/servers/${row.serverId}?tab=containers`;
  const where = [row.project, row.environment].filter(Boolean).join(" · ");
  return (
    <>
      <div className="flex items-center gap-1.5 font-medium">
        <RowIcon row={row} />
        <Link href={href} className="text-foreground no-underline">{row.label}</Link>
      </div>
      {where && <div className="mt-0.5 text-xs text-muted-foreground">{where}</div>}
      {row.label !== row.containerName && <div className="mono mt-0.5 text-xs break-all text-(--c-tx3)">{row.containerName}</div>}
    </>
  );
}
