"use client";

import type { ProjectMoveDowntime } from "@tugra/shared";
import { useT } from "../i18n/provider";
import { Badge } from "./ui";

const li: React.CSSProperties = { borderTop: "1px solid var(--c-bd)", padding: "8px 0", display: "flex", gap: "4px 10px", flexWrap: "wrap", alignItems: "center", minWidth: 0, fontSize: 13 };

/** A length of time split into whole hours, minutes and seconds. */
export function durationParts(totalSeconds: number): { h: number; m: number; s: number } {
  const t = Math.max(0, Math.round(totalSeconds));
  return { h: Math.floor(t / 3600), m: Math.floor((t % 3600) / 60), s: t % 60 };
}

/**
 * How long the move kept things down, as it measured it: each app it stopped (until it served again), the whole move, and the database
 * freeze. An app that never stopped is not listed.
 */
export function ProjectMoveDowntimeReport({ downtime }: { downtime: ProjectMoveDowntime }) {
  const t = useT();
  const fmt = (seconds: number): string => {
    const { h, m, s } = durationParts(seconds);
    return h > 0 ? t("projectMove.downtime.duration.hms", { h, m, s }) : m > 0 ? t("projectMove.downtime.duration.ms", { m, s }) : t("projectMove.downtime.duration.s", { s });
  };
  const freeze = downtime.databaseFreeze;
  if (downtime.apps.length === 0 && !freeze) return null;
  return (
    <div data-testid="project-move-downtime">
      <h4 style={{ margin: "14px 0 4px", fontSize: 13 }}>{t("projectMove.downtime.title")}</h4>
      <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {downtime.apps.map((a) => (
          <li key={a.itemRef} style={li} data-testid={`project-move-downtime-${a.itemRef}`}>
            {a.seconds === null && <Badge tone="warn">!</Badge>}
            <span>{a.seconds === null ? t("projectMove.downtime.appNotServed", { name: a.name }) : t("projectMove.downtime.app", { name: a.name, duration: fmt(a.seconds) })}</span>
          </li>
        ))}
        {downtime.totalSeconds !== null && (
          <li style={li} data-testid="project-move-downtime-total">
            <span>{t("projectMove.downtime.total", { duration: fmt(downtime.totalSeconds) })}</span>
          </li>
        )}
        {freeze && (
          <li style={li} data-testid="project-move-downtime-freeze">
            <span>{freeze.seconds === null ? t("projectMove.downtime.freezeOpen") : t("projectMove.downtime.freeze", { duration: fmt(freeze.seconds) })}</span>
          </li>
        )}
      </ul>
    </div>
  );
}
