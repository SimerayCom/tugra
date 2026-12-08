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
  const consistency = report.consistency ?? [];
  const roles = report.roles ?? [];
  const jobs = report.jobs ?? [];
  if (pitr.length === 0 && consistency.length === 0 && roles.length === 0 && jobs.length === 0) return null;
  return (
    <div data-testid="project-move-db-report">
      {consistency.length > 0 && (
        <>
          <h4 style={{ margin: "14px 0 4px", fontSize: 13 }}>{t("projectMove.db.consistencyTitle")}</h4>
          <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {consistency.flatMap((c) =>
              c.databases.map((d) => (
                <li key={`${c.itemRef}:${d.database}`} style={li} data-testid={`project-move-consistency-${c.itemRef}-${d.database}`}>
                  <span style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <Badge tone={d.state === "ok" ? "ok" : "danger"}>{d.state === "ok" ? "OK" : "!"}</Badge>
                    <span>{t(`projectMove.db.consistency.${d.state === "ok" && d.tablesSampled === 0 ? "okAll" : d.state}`, { database: d.database, full: d.tablesFull, sampled: d.tablesSampled })}</span>
                  </span>
                  {d.tables.map((x) => (
                    <span key={`${x.kind}:${x.table}`} style={dim} className="mono">
                      {t(`projectMove.db.consistency.diff.${x.kind === "missing" ? (x.copy === null ? "missingNew" : "missingOld") : x.kind}`, { table: x.table, source: x.source ?? "", copy: x.copy ?? "" })}
                      {x.sampled ? t("projectMove.db.consistency.diff.sampled") : ""}
                    </span>
                  ))}
                </li>
              )),
            )}
          </ul>
        </>
      )}
      {roles.length > 0 && (
        <>
          <h4 style={{ margin: "14px 0 4px", fontSize: 13 }}>{t("projectMove.db.rolesTitle")}</h4>
          <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {roles.map((r) => (
              <li key={r.itemRef} style={li} data-testid={`project-move-roles-${r.itemRef}`}>
                <span style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <Badge tone={r.state === "partial" ? "warn" : "ok"}>{r.state === "partial" ? "!" : "OK"}</Badge>
                  <span>{t(`projectMove.db.roles.${r.state}`, { name: r.name })}</span>
                </span>
                {r.missing.length > 0 && <span style={dim} className="mono">{t("projectMove.db.roles.missing", { names: r.missing.join(", ") })}</span>}
                {r.errors > 0 && <span style={dim}>{t("projectMove.db.roles.errors", { errors: r.errors })}</span>}
                {r.state !== "none" && <span style={dim}>{t("projectMove.db.roles.grants")}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {jobs.length > 0 && (
        <>
          <h4 style={{ margin: "14px 0 4px", fontSize: 13 }}>{t("projectMove.db.jobsTitle")}</h4>
          <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {jobs.map((j) => (
              <li key={j.itemRef} style={li} data-testid={`project-move-jobs-${j.itemRef}`}>
                <span style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <Badge tone={j.state === "moved" ? "ok" : "warn"}>{j.state === "moved" ? "OK" : "!"}</Badge>
                  <span>{t(`projectMove.db.jobs.${j.state}`, { name: j.name, reasons: j.reasons.map((r) => t(`projectMove.db.jobs.reason.${r}`)).join(", ") })}</span>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {pitr.length > 0 && <h4 style={{ margin: "14px 0 4px", fontSize: 13 }}>{t("projectMove.db.pitrTitle")}</h4>}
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
