"use client";

import Link from "next/link";
import { useInfiniteQuery } from "@tanstack/react-query";
import { FlaskConical } from "lucide-react";
import { ErrorState } from "../../../components/error-state";
import { SkeletonTable } from "../../../components/skeleton";
import { useTeamScope } from "../../../components/team-scope";
import { Btn, Card, EmptyState, StatusPill } from "../../../components/ui";
import { useT } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import { relativeTime } from "../../../lib/fleet";
import { formatSeconds, testRunActive, testRunSeconds, testRunStatus } from "../../../lib/test-runs";
import { TestProfilesCard } from "./test-profiles-card";

const cell = { padding: "10px" } as const;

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
      <h1 style={{ fontSize: 22, fontWeight: 700, margin: "0 0 4px", display: "flex", alignItems: "center", gap: 8 }}>
        <FlaskConical size={20} color="var(--c-a)" aria-hidden /> {t("testRuns.title")}
      </h1>
      <p style={{ color: "var(--c-tx3)", fontSize: 14, margin: "0 0 22px" }}>{t("testRuns.subtitle")}</p>
      {data && !data.pages[0].enabled && <p role="status" style={{ fontSize: 13, color: "var(--c-am)", margin: "0 0 14px" }}>{t("testRuns.off")}</p>}

      {isError && !data ? (
        <ErrorState onRetry={() => refetch()} />
      ) : isLoading ? (
        <SkeletonTable rows={6} />
      ) : runs.length === 0 ? (
        <EmptyState icon={FlaskConical} title={t("testRuns.emptyTitle")}>{t("testRuns.empty")}</EmptyState>
      ) : (
        <Card>
          <div className="tg-tablewrap">
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: "left", color: "var(--c-tx3)" }}>
                  {["profile", "commit", "status", "server", "duration", "created"].map((h) => (
                    <th key={h} style={{ ...cell, fontWeight: 600 }}>{t(`testRuns.${h}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => {
                  const s = testRunStatus(r);
                  return (
                    <tr key={r.id} style={{ borderTop: "1px solid var(--c-bd)" }}>
                      <td style={cell}><Link className="tg-link" href={`/test-runs/${r.id}`}>{r.profileName}</Link></td>
                      <td style={cell}><code style={{ fontSize: 12 }}>{r.commit.slice(0, 12)}</code></td>
                      <td style={cell}>
                        <StatusPill label={t(s.key)} color={s.color} />
                        {r.reason && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 4 }}>{t(`testRuns.reason.${r.reason}`)}</div>}
                      </td>
                      <td style={{ ...cell, color: "var(--c-tx2)" }}>{r.serverName ?? ((r.shards ?? 1) > 1 ? t("testRuns.shardsValue", { n: r.shards! }) : "—")}</td>
                      <td style={{ ...cell, color: "var(--c-tx2)", whiteSpace: "nowrap" }}>{formatSeconds(t, testRunSeconds(r))}</td>
                      <td style={{ ...cell, color: "var(--c-tx3)", whiteSpace: "nowrap" }}>{relativeTime(r.createdAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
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
