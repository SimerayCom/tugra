"use client";

import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Download, ScrollText } from "lucide-react";
import { api, ApiError } from "../../../lib/api";
import { auditDetail, filterAudit, auditToCsv } from "../../../lib/audit";
import type { AuditEntry } from "../../../lib/types";
import { useT } from "../../../i18n/provider";
import { Badge, Btn, EmptyState } from "../../../components/ui";
import { ErrorState } from "../../../components/error-state";
import { formatDateTime } from "../../../lib/format-time";
import { TextInput } from "../../../components/form";
import { useTeamScope } from "../../../components/team-scope";
import { useToast } from "../../../components/toast";
import { DataTable } from "@/components/data-table";
import { FleetRuns } from "../../../components/fleet-runs";
import { Skeleton, SkeletonTable } from "../../../components/skeleton";
import { PageTitle } from "../../../components/page-header";

function fmt(iso: string) {
  return formatDateTime(iso);
}

/** Under a counted entry: the token, how many values went out, what was refused. */
function Detail({ entry }: { entry: AuditEntry }) {
  const t = useT();
  const d = auditDetail(entry);
  if (!d || !(d.token || d.names !== null || d.attempts.length)) return null;
  return (
    <span style={{ flexBasis: "100%", fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere", whiteSpace: "normal" }}>
      {d.token && <span style={{ display: "block" }}>{t("audit.token", { token: d.token })}</span>}
      {d.names !== null && <span style={{ display: "block" }}>{t("audit.valuesRead", { count: String(d.names) })}</span>}
      {d.attempts.slice(0, 5).map((a) => <span key={a.what} style={{ display: "block" }}>{a.what} × {a.count}</span>)}
      {d.attempts.length > 5 && <span style={{ display: "block" }}>{t("audit.moreAttempts", { count: String(d.attempts.length - 5) })}</span>}
    </span>
  );
}

export default function AuditPage() {
  const t = useT();
  // Scope follows the global team switcher. null ("All teams") shows only your
  // own actions; picking a team shows that team's activity (if you admin it).
  const { teamId } = useTeamScope();
  const [q, setQ] = useState("");
  const toast = useToast();

  // The full-trail export is a Pro feature; the edition comes from the public instance status.
  const { data: status } = useQuery({ queryKey: ["instanceStatus"], queryFn: () => api.getInstanceStatus(), staleTime: 60_000 });
  const isPro = !!status && status.edition !== "community";
  const [exporting, setExporting] = useState<null | "csv" | "json">(null);

  const exportFull = async (format: "csv" | "json") => {
    setExporting(format);
    try {
      const { blob, truncated } = await api.exportAudit(teamId ?? undefined, format);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `tugra-audit.${format}`;
      a.click();
      URL.revokeObjectURL(url);
      if (truncated) toast(t("audit.exportTruncated"), "info");
    } catch (e) {
      toast(e instanceof ApiError && e.message === "pro-only" ? t("audit.exportProHint") : t("audit.exportFailed"), "error");
    } finally {
      setExporting(null);
    }
  };

  const { data, isLoading, isError, refetch, hasNextPage, fetchNextPage, isFetchingNextPage } = useInfiniteQuery({
    // Distinct from the dashboard's plain ["audit-recent"] useQuery: sharing one key fed this
    // infinite query the dashboard's cached {entries} object, so data.pages was undefined → crash.
    queryKey: ["audit", "infinite", teamId],
    queryFn: ({ pageParam }) => api.listAudit(teamId ?? undefined, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  // Client-side filter narrows the already-loaded pages; "Load more" fetches older.
  // `?.pages?.` stays defensive so a stray cache shape degrades to empty, never the error boundary.
  const entries = data?.pages?.flatMap((p) => p.entries) ?? [];

  const shown = filterAudit(entries, q);

  const exportCsv = () => {
    const blob = new Blob([auditToCsv(shown)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "audit-log.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 960 }}>
      <PageTitle icon={ScrollText} title={t("audit.title")} subtitle={t("audit.subtitle")} />

      <FleetRuns />

      {isError && entries.length === 0 ? (
        <ErrorState onRetry={() => refetch()} />
      ) : isLoading ? (
        <>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
            <div style={{ flex: 1, minWidth: 200 }}>
              <Skeleton height={33} />
            </div>
            <Skeleton width={50} height={14} />
            <Skeleton width={110} height={33} />
          </div>
          <SkeletonTable rows={8} />
        </>
      ) : entries.length === 0 ? (
        <EmptyState icon={ScrollText} title={t("audit.emptyTitle")}>{t("audit.empty")}</EmptyState>
      ) : (
        <>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
            <div style={{ flex: 1, minWidth: 200 }}>
              <TextInput value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("audit.search")} />
            </div>
            <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{shown.length}/{entries.length}</span>
            <Btn variant="ghost" onClick={exportCsv} disabled={shown.length === 0}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><Download size={14} /> {t("audit.exportShown")}</span>
            </Btn>
            {isPro ? (
              <>
                <Btn variant="ghost" onClick={() => exportFull("csv")} disabled={!!exporting}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><Download size={14} /> {exporting === "csv" ? "…" : t("audit.exportFullCsv")}</span>
                </Btn>
                <Btn variant="ghost" onClick={() => exportFull("json")} disabled={!!exporting}>
                  {exporting === "json" ? "…" : t("audit.exportFullJson")}
                </Btn>
              </>
            ) : (
              <Btn variant="ghost" onClick={() => toast(t("audit.exportProHint"), "info")}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <Download size={14} /> {t("audit.exportFull")} <Badge tone="gold">Pro</Badge>
                </span>
              </Btn>
            )}
          </div>
          {shown.length === 0 ? (
            <EmptyState icon={ScrollText} title={t("audit.noMatchTitle")}>{t("audit.noMatch")}</EmptyState>
          ) : (
          <DataTable
            label={t("audit.title")}
            rows={shown}
            rowKey={(e) => e.id}
            columns={[
              { id: "actor", label: t("audit.actor"), wide: true, cell: (e) => <span style={{ color: "var(--c-tx2)" }}>{e.actor}</span> },
              { id: "action", label: t("audit.action"), cell: (e) => <span style={{ display: "flex", alignItems: "center", gap: "2px 6px", flexWrap: "wrap" }}><code style={{ fontSize: 12 }}>{e.action}</code>{(e.count ?? 1) > 1 && <Badge>{t("audit.times", { count: String(e.count) })}</Badge>}<Detail entry={e} /></span> },
              { id: "target", label: t("audit.target"), cell: (e) => <span style={{ color: "var(--c-tx3)", fontFamily: "var(--font-mono, monospace)", fontSize: 12 }}>{e.target ?? "—"}</span> },
              { id: "time", label: t("audit.time"), cell: (e) => <span style={{ color: "var(--c-tx3)", whiteSpace: "nowrap" }}>{fmt(e.createdAt)}{(e.count ?? 1) > 1 && e.lastAt && <span style={{ display: "block", fontSize: 12 }}>{t("audit.lastTime", { time: fmt(e.lastAt) })}</span>}</span> },
            ]}
          />
          )}
          {hasNextPage && (
            <div style={{ display: "flex", justifyContent: "center", marginTop: 14 }}>
              <Btn variant="ghost" onClick={() => fetchNextPage()} disabled={isFetchingNextPage}>
                {isFetchingNextPage ? "…" : t("audit.loadMore")}
              </Btn>
            </div>
          )}
        </>
      )}
    </div>
  );
}
