"use client";

import { useQuery } from "@tanstack/react-query";
import { SectionCard, StatusPill } from "../../../components/ui";
import { useT } from "../../../i18n/provider";
import { api } from "../../../lib/api";
import { formatSeconds, partPlaces, testRunSeconds, testRunStatus, type PartPlace } from "../../../lib/test-runs";
import type { TestRunAttempt, TestRunPart } from "../../../lib/types";

const cell = { padding: "8px 10px" } as const;
const COLOR: Record<PartPlace["state"], string> = { waiting: "var(--c-tx3)", on: "var(--c-lapis)", left: "var(--c-tx2)", never: "var(--c-tx3)" };

/** How each part of a split run stands, on which server, and for how long. Without `parts` only where it is can be said. */
export function TestRunParts({ count, attempts, parts, over }: { count: number; attempts: TestRunAttempt[]; parts?: TestRunPart[]; over: boolean }) {
  const t = useT();
  const { data: servers = [] } = useQuery({ queryKey: ["servers"], queryFn: () => api.listServers(), enabled: attempts.length > 0 });
  return (
    <SectionCard title={t("testRuns.parts")} desc={t("testRuns.partsDesc")} style={{ marginTop: 16 }}>
      <div className="tg-tablewrap">
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead>
            <tr style={{ textAlign: "left", color: "var(--c-tx3)" }}>
              {["part", "status", "server", "duration", "attempt"].map((h) => (
                <th key={h} style={{ ...cell, fontWeight: 600 }}>{t(`testRuns.${h}`)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {partPlaces(count, attempts, over).map(({ part, state, last }) => {
              const own = parts?.find((p) => p.index === part - 1);
              const status = own ? testRunStatus(own) : { key: `testRuns.partState.${state}`, color: COLOR[state] };
              return (
                <tr key={part} style={{ borderTop: "1px solid var(--c-bd)" }}>
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>{t("testRuns.partOf", { i: part, total: count })}</td>
                  <td style={cell}>
                    <StatusPill label={t(status.key)} color={status.color} />
                    {own?.reason && <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 4 }}>{t(`testRuns.reason.${own.reason}`)}</div>}
                  </td>
                  <td style={{ ...cell, color: "var(--c-tx2)" }}>{last ? (servers.find((s) => s.id === last.serverId)?.name ?? "—") : "—"}</td>
                  <td style={{ ...cell, color: "var(--c-tx2)", whiteSpace: "nowrap" }}>{formatSeconds(t, last && testRunSeconds({ startedAt: last.acquiredAt, endedAt: last.releasedAt }))}</td>
                  <td style={{ ...cell, color: "var(--c-tx2)" }}>{last?.attempt ?? "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </SectionCard>
  );
}
