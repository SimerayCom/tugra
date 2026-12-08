"use client";

import type { ProjectMoveReport } from "@tugra/shared";
import { useT } from "../i18n/provider";
import { Badge } from "./ui";

const li: React.CSSProperties = { borderTop: "1px solid var(--c-bd)", padding: "8px 0", display: "grid", gap: 2, minWidth: 0, fontSize: 13 };
const dim: React.CSSProperties = { fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere" };

/**
 * What a project move did for its databases beyond their data, as the finished report states it: point-in-time recovery on the new
 * database (on again, or exactly why not and what to click). Renders nothing when the report has none of it.
 */
export function ProjectMoveDbReport({ report }: { report: ProjectMoveReport }) {
  const t = useT();
  const pitr = report.pitr ?? [];
  if (pitr.length === 0) return null;
  return (
    <div data-testid="project-move-db-report">
      <h4 style={{ margin: "14px 0 4px", fontSize: 13 }}>{t("projectMove.db.pitrTitle")}</h4>
      <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {pitr.map((p) => (
          <li key={p.itemRef} style={li} data-testid={`project-move-pitr-${p.itemRef}`}>
            <span style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <Badge tone={p.state === "active" ? "ok" : "warn"}>{p.state === "active" ? "OK" : "!"}</Badge>
              <span>{t(`projectMove.db.pitr.${p.state}`, { name: p.name })}</span>
            </span>
            {p.state === "not_enabled" && p.reason && <span style={dim}>{t(`projectMove.db.pitr.reason.${p.reason}`, { detail: p.detail ?? "" })}</span>}
            {p.state === "active" && <span style={dim}>{t(`projectMove.db.pitr.base.${p.baseBackup}`)}</span>}
            {p.baseSchedule !== "none" && <span style={dim}>{t(`projectMove.db.pitr.schedule.${p.baseSchedule}`)}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
