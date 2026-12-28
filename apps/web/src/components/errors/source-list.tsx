"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { Bug } from "lucide-react";
import { useCan } from "../../hooks/useCan";
import { useT } from "../../i18n/provider";
import { api } from "../../lib/api";
import { relativeTime } from "../../lib/fleet";
import { formatNumber } from "../../lib/format";
import { DataTable } from "../data-table";
import { ErrorState } from "../error-state";
import { PageHeader } from "../page-header";
import { SkeletonTable } from "../skeleton";
import { useTeamScope } from "../team-scope";
import { EmptyState, LinkBtn } from "../ui";
import { SourceState } from "./source-state";

/** Where errors come from, and whether each one works. */
export function SourceList() {
  const t = useT();
  const { teamId } = useTeamScope();
  const mayRead = useCan("apps:config");
  const mayConnect = useCan("integrations") && mayRead;
  const all = useQuery({ queryKey: ["error-sources"], queryFn: () => api.listErrorSources(), refetchInterval: (q) => (q.state.data?.some((s) => s.state === "waiting") ? 5_000 : 30_000) });
  const sources = (all.data ?? []).filter((s) => !teamId || s.teamId === teamId);
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 1100 }}>
      <PageHeader
        breadcrumb={[{ label: t("appErrors.title"), href: "/errors" }, { label: t("appErrors.sources") }]}
        title={t("appErrors.sources")}
        actions={mayConnect ? <LinkBtn href="/errors/sources/new">{t("appErrors.connect")}</LinkBtn> : undefined}
      />
      <p style={{ margin: "0 0 14px", fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.55 }}>{t("appErrors.sourcesNote")}</p>
      {all.isError && !all.data ? (
        <ErrorState onRetry={() => void all.refetch()} error={all.error} />
      ) : !all.data ? (
        <SkeletonTable rows={4} />
      ) : !sources.length ? (
        <EmptyState icon={Bug} title={t(mayRead ? "appErrors.startTitle" : "appErrors.deniedTitle")}>{t(mayRead ? "appErrors.startObserve" : "appErrors.denied")}</EmptyState>
      ) : (
        <DataTable
          label={t("appErrors.sources")}
          rows={sources}
          rowKey={(s) => s.id}
          columns={[
            { id: "name", label: t("appErrors.name"), wide: true, rowHeader: true, cell: (s) => <Link className="tg-link" href={`/errors/sources/${s.id}`} style={{ overflowWrap: "anywhere" }}>{s.name}</Link> },
            { id: "kind", label: t("appErrors.from"), cell: (s) => <span style={{ color: "var(--c-tx2)" }}>{t(s.appId ? "appErrors.ownApp" : "appErrors.crashlytics")}</span> },
            {
              id: "state", label: t("appErrors.stateLabel"),
              cell: (s) => (
                <div>
                  <SourceState source={s} />
                  {s.failure && s.enabled && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 4 }}>{t(`appErrors.failure.${s.failure}`)}</div>}
                </div>
              ),
            },
            { id: "open", label: t("appErrors.openErrors"), num: true, cell: (s) => (s.open ? <Link className="tg-link" href={`/errors?source=${s.id}`}>{formatNumber(s.open)}</Link> : "0") },
            { id: "last", label: t("appErrors.lastEvent"), cell: (s) => <span style={{ color: "var(--c-tx3)", whiteSpace: "nowrap" }}>{s.lastEventAt ? relativeTime(s.lastEventAt) : "—"}</span> },
          ]}
        />
      )}
    </div>
  );
}
