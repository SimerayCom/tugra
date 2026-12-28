"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { DataTable } from "@/components/data-table";
import { useT } from "../i18n/provider";
import { api } from "../lib/api";
import { relativeTime } from "../lib/fleet";
import type { VariableAge } from "../lib/types";
import { ErrorState } from "./error-state";
import { Badge, Btn, SectionCard, Spinner } from "./ui";

const FIRST = 20;

/** Every variable of a team with the age of its value and its last read, the oldest first: what to renew next. Names only. */
export function VariableRotation({ teamId }: { teamId: string }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const { data, isLoading, isError, refetch } = useQuery({ queryKey: ["variableRotation", teamId], queryFn: () => api.getVariableRotation(teamId), enabled: !!teamId, retry: false });
  const place = (v: VariableAge) =>
    v.scope === "team" ? t("shared.scopeTeam") : v.scope === "project" ? t("shared.scopeProject", { project: v.name }) : v.scope === "environment" ? t("shared.scopeEnvironment", { project: v.projectName ?? "", environment: v.name }) : v.name;
  const items = data?.items ?? [];

  return (
    <SectionCard title={t("shared.rotation.title")} desc={t("shared.rotation.desc")}>
      {isError ? (
        <ErrorState onRetry={() => refetch()} />
      ) : isLoading ? (
        <Spinner />
      ) : items.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--c-tx3)" }}>{t("shared.rotation.empty")}</div>
      ) : (
        <DataTable
          label={t("shared.rotation.title")}
          rows={all ? items : items.slice(0, FIRST)}
          rowKey={(v) => `${v.scope}:${v.id}:${v.key}`}
          columns={[
            {
              id: "key", label: t("shared.rotation.variable"), wide: true, rowHeader: true,
              cell: (v) => <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap", overflowWrap: "anywhere" }}><span className="mono" style={{ fontWeight: 600, fontSize: 13 }}>{v.key}</span>{v.writeOnly && <Badge>{t("shared.writeOnly")}</Badge>}</span>,
            },
            { id: "place", label: t("shared.rotation.place"), cell: place },
            { id: "changed", label: t("shared.rotation.changed"), cell: (v) => (v.valueChangedAt ? relativeTime(v.valueChangedAt, t) : t("shared.rotation.unknown")) },
            { id: "read", label: t("shared.rotation.read"), cell: (v) => (v.lastReadAt ? relativeTime(v.lastReadAt, t) : t("shared.rotation.never")) },
          ]}
        />
      )}
      {!!data?.unread.length && (
        <div role="alert" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--c-am)", marginTop: 10 }}>
          <AlertTriangle size={13} aria-hidden style={{ flexShrink: 0 }} />
          <span>{t("shared.rotation.unread", { apps: data.unread.join(", ") })}</span>
        </div>
      )}
      {!all && items.length > FIRST && (
        <div style={{ display: "flex", justifyContent: "center", marginTop: 12 }}>
          <Btn variant="ghost" onClick={() => setAll(true)}>{t("shared.rotation.showAll", { count: String(items.length) })}</Btn>
        </div>
      )}
    </SectionCard>
  );
}
