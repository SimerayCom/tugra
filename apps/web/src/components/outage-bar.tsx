"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { formatDateTime } from "../lib/format-time";
import type { Monitor } from "../lib/types";
import { useT } from "../i18n/provider";
import { Badge, Btn, SectionCard } from "./ui";

/** In a list: this monitor's alerts wait for the end of maintenance, or somebody has taken its outage. */
export function OutageBadge({ monitor: m }: { monitor: Monitor }) {
  const t = useT();
  if (m.silence) return <Badge tone="muted">{t("monitors.maint.badge")}</Badge>;
  if (m.status === "DOWN" && m.outage?.acknowledgedAt) return <Badge tone="lapis">{t("monitors.outage.badge")}</Badge>;
  return null;
}

/** On a monitor's page: what happens to its alerts now, and the one thing to do about an outage nobody has taken. */
export function OutageBar({ monitor: m }: { monitor: Monitor }) {
  const t = useT();
  const qc = useQueryClient();
  const act = useMutation({
    mutationFn: (take: boolean) => (take ? api.acknowledgeMonitor(m.id) : api.unacknowledgeMonitor(m.id)),
    onSuccess: (next) => {
      qc.setQueryData(["monitor", m.id], next);
      qc.invalidateQueries({ queryKey: ["monitors"] });
    },
  });
  const outage = m.status === "DOWN" ? m.outage : null;
  if (!outage && !m.silence) return null;
  const taken = outage?.acknowledgedAt;
  const later = m.escalation?.length ?? 0;
  const line: React.CSSProperties = { margin: 0, fontSize: 13, lineHeight: 1.5, color: "var(--c-tx2)" };
  return (
    <SectionCard title={t(outage ? "monitors.outage.title" : "monitors.maint.title")}>
      <div style={{ display: "grid", gap: 10 }}>
        {outage && <p style={line}>{t("monitors.outage.since", { when: formatDateTime(outage.startedAt) })}</p>}
        {m.silence && <p style={line}>{t(m.silence.title ? "monitors.maint.waiting" : "monitors.maint.waitingPlain", { title: m.silence.title, until: formatDateTime(m.silence.until) })}</p>}
        {outage &&
          (taken ? (
            <p style={line}>{outage.acknowledgedBy ? t("monitors.outage.takenBy", { who: outage.acknowledgedBy, when: formatDateTime(taken) }) : t("monitors.outage.taken", { when: formatDateTime(taken) })}</p>
          ) : (
            <p style={line}>
              {t("monitors.outage.nobody")}
              {outage.escalated > 0 ? ` ${t("monitors.outage.escalated", { count: outage.escalated })}` : later > 0 ? ` ${t("monitors.outage.willEscalate")}` : ""}
            </p>
          ))}
        {outage && m.canWrite && (
          <div>
            <Btn className="phone-wide" variant={taken ? "ghost" : "primary"} loading={act.isPending} onClick={() => act.mutate(!taken)}>
              {t(taken ? "monitors.outage.giveBack" : "monitors.outage.take")}
            </Btn>
          </div>
        )}
        {act.isError && <span role="alert" style={{ fontSize: 12, color: "var(--c-r)" }}>{(act.error as Error).message}</span>}
      </div>
    </SectionCard>
  );
}
