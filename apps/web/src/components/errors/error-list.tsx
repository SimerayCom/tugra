"use client";

import Link from "next/link";
import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Bug } from "lucide-react";
import { useCan } from "../../hooks/useCan";
import { useDebounce } from "../../hooks/useDebounce";
import { useT } from "../../i18n/provider";
import { api } from "../../lib/api";
import { ERROR_STATUSES, type ErrorGroup, type ErrorSort, type ErrorStatus } from "../../lib/app-errors";
import { relativeTime } from "../../lib/fleet";
import { formatNumber } from "../../lib/format";
import { Sparkline } from "../charts";
import { DataTable } from "../data-table";
import { ErrorState } from "../error-state";
import { Select, TextInput } from "../form";
import { PageTitle } from "../page-header";
import { SkeletonTable } from "../skeleton";
import { useTeamScope } from "../team-scope";
import { Badge, Btn, EmptyState, LinkBtn } from "../ui";
import { SourceNotices, useMayConnect } from "./source-state";

const muted = { fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere" } as const;

/** What went wrong in the apps, the same errors as one row. `sourceId`: the source it is opened for. */
export function ErrorList({ sourceId = "" }: { sourceId?: string }) {
  const t = useT();
  const { teamId } = useTeamScope();
  const mayRead = useCan("apps:config");
  const mayConnect = useMayConnect();
  const [status, setStatus] = useState<ErrorStatus | "all">("open");
  const [source, setSource] = useState(sourceId);
  const [sort, setSort] = useState<ErrorSort>("last");
  const [typed, setTyped] = useState("");
  const q = useDebounce(typed.trim(), 300);

  const all = useQuery({ queryKey: ["error-sources"], queryFn: () => api.listErrorSources(), refetchInterval: 30_000 });
  // the source a link names is shown also when another team is in view: the list would otherwise be that of other apps
  const sources = (all.data ?? []).filter((s) => !teamId || s.teamId === teamId || s.id === sourceId);
  const chosen = sources.some((s) => s.id === source) ? source : "";
  const list = useInfiniteQuery({
    queryKey: ["error-groups", "list", teamId, chosen, status, sort, q],
    queryFn: ({ pageParam }) => api.listErrorGroups({ teamId: chosen ? undefined : (teamId ?? undefined), sourceId: chosen || undefined, status: status === "all" ? undefined : status, sort, q: q || undefined, after: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: sources.length > 0,
    refetchInterval: 30_000,
  });
  // an error can move to the next page while that is read
  const groups = [...new Map((list.data?.pages.flatMap((p) => p.groups) ?? []).map((g) => [g.id, g])).values()];
  const narrowed = q !== "" || chosen !== "" || status !== "open";

  let body;
  if (all.isError && !all.data) body = <ErrorState onRetry={() => void all.refetch()} error={all.error} />;
  else if (!all.data) body = <SkeletonTable rows={6} />;
  else if (!sources.length) body = mayRead ? <Start mayConnect={mayConnect} /> : <EmptyState icon={Bug} title={t("appErrors.deniedTitle")}>{t("appErrors.denied")}</EmptyState>;
  else {
    body = (
      <>
        <SourceNotices sources={sources} />
        {sourceId !== "" && !sources.some((s) => s.id === sourceId) && <p role="status" style={{ ...muted, fontSize: 13, margin: "0 0 14px" }}>{t("appErrors.sourceGone")}</p>}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 14 }}>
          <div role="group" aria-label={t("appErrors.status")} style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {([...ERROR_STATUSES, "all"] as const).map((s) => (
              <Btn key={s} variant="ghost" aria-pressed={s === status} style={s === status ? { borderColor: "var(--c-a)", color: "var(--c-a)" } : undefined} onClick={() => setStatus(s)}>{t(`appErrors.show.${s}`)}</Btn>
            ))}
          </div>
          <div role="search" style={{ flex: "1 1 200px", minWidth: 0 }}>
            <TextInput type="search" aria-label={t("appErrors.search")} placeholder={t("appErrors.search")} value={typed} maxLength={200} onChange={(e) => setTyped(e.target.value)} />
          </div>
          {(sources.length > 1 || chosen !== "") && (
            <Select ariaLabel={t("appErrors.source")} value={chosen} onChange={setSource} options={[{ value: "", label: t("appErrors.allSources") }, ...sources.map((s) => ({ value: s.id, label: s.name }))]} style={{ width: "auto", maxWidth: "100%" }} />
          )}
          <Select ariaLabel={t("appErrors.sort")} value={sort} onChange={(v) => setSort(v as ErrorSort)} options={(["last", "count", "first"] as const).map((s) => ({ value: s, label: t(`appErrors.sortBy.${s}`) }))} style={{ width: "auto" }} />
        </div>
        {list.isError && !list.data ? (
          <ErrorState onRetry={() => void list.refetch()} error={list.error} />
        ) : !list.data ? (
          <SkeletonTable rows={6} />
        ) : groups.length ? (
          <Groups groups={groups} withSource={sources.length > 1 && !chosen} />
        ) : (
          <EmptyState icon={Bug} title={t(narrowed ? "appErrors.nothingFound" : "appErrors.noneTitle")}>{t(narrowed ? "appErrors.nothingFoundHint" : sources.some((s) => s.state === "waiting") ? "appErrors.waitingHint" : "appErrors.noneHint")}</EmptyState>
        )}
        {list.hasNextPage && (
          <div style={{ display: "flex", justifyContent: "center", marginTop: 14 }}>
            <Btn variant="ghost" onClick={() => void list.fetchNextPage()} loading={list.isFetchingNextPage}>{t("appErrors.more")}</Btn>
          </div>
        )}
      </>
    );
  }
  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 1200 }}>
      <PageTitle icon={Bug} title={t("appErrors.title")} subtitle={t("appErrors.subtitle")} actions={sources.length ? <LinkBtn href="/errors/sources" variant="ghost">{t("appErrors.sources")}</LinkBtn> : undefined} />
      {body}
    </div>
  );
}

function Groups({ groups, withSource }: { groups: ErrorGroup[]; withSource: boolean }) {
  const t = useT();
  return (
    <DataTable
      label={t("appErrors.title")}
      rows={groups}
      rowKey={(g) => g.id}
      columns={[
        {
          id: "error", label: t("appErrors.error"), wide: true, rowHeader: true,
          cell: (g) => (
            <div style={{ minWidth: 0 }}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                <Link className="tg-link" href={`/errors/${g.id}`} style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{g.title}</Link>
                {g.kind !== "error" && <Badge tone="danger">{t(`appErrors.kind.${g.kind}`)}</Badge>}
                {g.status === "open" && g.returnedAt && <Badge tone="warn">{t("appErrors.returned")}</Badge>}
                {g.status === "open" && g.acknowledgedAt && <Badge tone="lapis">{t("appErrors.alerts.badge")}</Badge>}
              </div>
              {g.detail && <div style={{ fontSize: 13, color: "var(--c-tx2)", overflowWrap: "anywhere" }}>{g.detail}</div>}
              {(g.culprit || g.service) && <div className="mono" style={muted}>{[g.service, g.culprit].filter(Boolean).join(" · ")}</div>}
            </div>
          ),
        },
        ...(withSource ? [{ id: "source", label: t("appErrors.source"), cell: (g: ErrorGroup) => <span style={{ color: "var(--c-tx2)", overflowWrap: "anywhere" as const }}>{g.sourceName}</span> }] : []),
        { id: "trend", label: t("appErrors.trend"), cell: (g) => <Sparkline data={g.trend} width={84} height={22} color="var(--c-r)" label={t("appErrors.trendOf", { n: formatNumber(g.trend.reduce((a, b) => a + b, 0)) })} /> },
        { id: "count", label: t("appErrors.count"), num: true, cell: (g) => formatNumber(g.count) },
        { id: "release", label: t("appErrors.lastRelease"), cell: (g) => <span style={{ color: "var(--c-tx2)", overflowWrap: "anywhere" }}>{g.lastRelease ?? "—"}</span> },
        { id: "last", label: t("appErrors.last"), cell: (g) => <span style={{ color: "var(--c-tx3)", whiteSpace: "nowrap" }}>{relativeTime(g.lastAt)}</span> },
      ]}
    />
  );
}

/** Nothing is connected yet: the two ways, and one button. */
function Start({ mayConnect }: { mayConnect: boolean }) {
  const t = useT();
  return (
    <EmptyState icon={Bug} title={t("appErrors.startTitle")} action={mayConnect ? <LinkBtn href="/errors/sources/new">{t("appErrors.connect")}</LinkBtn> : undefined}>
      <span style={{ display: "block" }}>{t("appErrors.startObserve")} <Link className="tg-link" href="/apps">{t("appErrors.toApps")}</Link></span>
      <span style={{ display: "block", marginTop: 8 }}>{t(mayConnect ? "appErrors.startService" : "appErrors.startServiceAsk")}</span>
    </EmptyState>
  );
}
