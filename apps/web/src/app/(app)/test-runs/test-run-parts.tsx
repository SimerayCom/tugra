"use client";

import { useQuery } from "@tanstack/react-query";
import { SectionCard, StatusPill } from "../../../components/ui";
import { useT } from "../../../i18n/provider";
import { DataTable } from "@/components/data-table";
import { api } from "../../../lib/api";
import { formatSeconds, partPlaces, testRunSeconds, testRunStatus, type PartPlace } from "../../../lib/test-runs";
import type { TestRunAttempt, TestRunPart } from "../../../lib/types";

const COLOR: Record<PartPlace["state"], string> = { waiting: "var(--c-tx3)", on: "var(--c-lapis)", left: "var(--c-tx2)", never: "var(--c-tx3)" };

/** How each part of a split run stands, on which server, and for how long. Without `parts` only where it is can be said. */
export function TestRunParts({ count, attempts, parts, over }: { count: number; attempts: TestRunAttempt[]; parts?: TestRunPart[]; over: boolean }) {
  const t = useT();
  const { data: servers = [] } = useQuery({ queryKey: ["servers"], queryFn: () => api.listServers(), enabled: attempts.length > 0 });
  return (
    <SectionCard title={t("testRuns.parts")} desc={t("testRuns.partsDesc")} style={{ marginTop: 16 }}>
      <DataTable
        label={t("testRuns.parts")}
        rows={partPlaces(count, attempts, over)}
        rowKey={(p) => String(p.part)}
        columns={[
          { id: "part", label: t("testRuns.part"), wide: true, cell: ({ part }) => <span style={{ whiteSpace: "nowrap" }}>{t("testRuns.partOf", { i: part, total: count })}</span> },
          {
            id: "status",
            label: t("testRuns.status"),
            cell: ({ part, state }) => {
              const own = parts?.find((p) => p.index === part - 1);
              const status = own ? testRunStatus(own) : { key: `testRuns.partState.${state}`, color: COLOR[state] };
              return (
                <div>
                  <StatusPill label={t(status.key)} color={status.color} />
                  {own?.reason && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 4 }}>{t(`testRuns.reason.${own.reason}`)}</div>}
                </div>
              );
            },
          },
          { id: "server", label: t("testRuns.server"), cell: ({ last }) => <span style={{ color: "var(--c-tx2)" }}>{last ? (servers.find((s) => s.id === last.serverId)?.name ?? "—") : "—"}</span> },
          { id: "duration", label: t("testRuns.duration"), cell: ({ last }) => <span style={{ color: "var(--c-tx2)", whiteSpace: "nowrap" }}>{formatSeconds(t, last && testRunSeconds({ startedAt: last.acquiredAt, endedAt: last.releasedAt }))}</span> },
          { id: "attempt", label: t("testRuns.attempt"), cell: ({ last }) => <span style={{ color: "var(--c-tx2)" }}>{last?.attempt ?? "—"}</span> },
        ]}
      />
    </SectionCard>
  );
}
