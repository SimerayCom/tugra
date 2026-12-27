"use client";

import Link from "next/link";
import { useInfiniteQuery } from "@tanstack/react-query";
import { FlaskConical } from "lucide-react";
import { ErrorState } from "../../../components/error-state";
import { SkeletonTable } from "../../../components/skeleton";
import { useTeamScope } from "../../../components/team-scope";
import { DataTable } from "@/components/data-table";
import { Btn, EmptyState, StatusPill } from "../../../components/ui";
import { useT } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import { relativeTime } from "../../../lib/fleet";
import { formatSeconds, testRunActive, testRunSeconds, testRunStatus } from "../../../lib/test-runs";
import { TestProfilesCard } from "./test-profiles-card";
import { PageTitle } from "../../../components/page-header";

export default function TestRunsPage() {
  const t = useT();
  const { teamId } = useTeamScope();
  const { data, isLoading, isError, refetch, hasNextPage, fetchNextPage, isFetchingNextPage } = useInfiniteQuery({
    queryKey: ["test-runs", "list", teamId],
    queryFn: ({ pageParam }) => api.listTestRuns({ teamId: teamId ?? undefined, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: (q) => (q.state.data?.pages.some((p) => p.runs.some(testRunActive)) ? 5_000 : 30_000),
  });
  const runs = data?.pages.flatMap((p) => p.runs) ?? [];

  return (
    <div style={{ padding: "var(--page-pad)", maxWidth: 1100 }}>
      <PageTitle icon={FlaskConical} title={t("testRuns.title")} subtitle={t("testRuns.subtitle")} />
      {data && !data.pages[0].enabled && <p role="status" style={{ fontSize: 13, color: "var(--c-am)", margin: "0 0 14px" }}>{t("testRuns.off")}</p>}

      {isError && !data ? (
        <ErrorState onRetry={() => refetch()} />
      ) : isLoading ? (
        <SkeletonTable rows={6} />
      ) : runs.length === 0 ? (
        <EmptyState icon={FlaskConical} title={t("testRuns.emptyTitle")}>{t("testRuns.empty")}</EmptyState>
      ) : (
        <DataTable
          label={t("testRuns.title")}
          rows={runs}
          rowKey={(r) => r.id}
          columns={[
            { id: "profile", label: t("testRuns.profile"), wide: true, cell: (r) => <Link className="tg-link" href={`/test-runs/${r.id}`}>{r.profileName}</Link> },
            { id: "commit", label: t("testRuns.commit"), cell: (r) => <code style={{ fontSize: 12 }}>{r.commit.slice(0, 12)}</code> },
            {
              id: "status",
              label: t("testRuns.status"),
              cell: (r) => {
                const s = testRunStatus(r);
                return (
                  <div>
                    <StatusPill label={t(s.key)} color={s.color} />
                    {r.reason && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 4 }}>{t(`testRuns.reason.${r.reason}`)}</div>}
                  </div>
                );
              },
            },
            { id: "server", label: t("testRuns.server"), cell: (r) => <span style={{ color: "var(--c-tx2)" }}>{r.serverName ?? ((r.shards ?? 1) > 1 ? t("testRuns.shardsValue", { n: r.shards! }) : "—")}</span> },
            { id: "duration", label: t("testRuns.duration"), cell: (r) => <span style={{ color: "var(--c-tx2)", whiteSpace: "nowrap" }}>{formatSeconds(t, testRunSeconds(r))}</span> },
            { id: "created", label: t("testRuns.created"), cell: (r) => <span style={{ color: "var(--c-tx3)", whiteSpace: "nowrap" }}>{relativeTime(r.createdAt)}</span> },
          ]}
        />
      )}
      {hasNextPage && (
        <div style={{ display: "flex", justifyContent: "center", marginTop: 14 }}>
          <Btn variant="ghost" onClick={() => fetchNextPage()} loading={isFetchingNextPage}>{t("testRuns.loadMore")}</Btn>
        </div>
      )}
      <TestProfilesCard teamId={teamId} />
    </div>
  );
}
