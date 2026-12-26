"use client";

import { useT } from "../../../../i18n/provider";
import { stageRows } from "../../../../lib/deployment-timeline";
import type { DeploymentStageTimings } from "../../../../lib/types";
import { formatDuration } from "./app-detail-shared";

const small: React.CSSProperties = { fontSize: 12, color: "var(--c-tx3)" };

/** Where the time of one deployment went: a bar per stage, with what BuildKit said about the build under it. Nothing when it was not measured. */
export function StageTimings({ timings, heading }: { timings: DeploymentStageTimings | null | undefined; heading: React.CSSProperties }) {
  const t = useT();
  const rows = stageRows(timings);
  if (!rows.length) return null;
  const build = timings?.build;
  const notes = build
    ? [
        ...(build.steps > 0 ? [t("apps.depStages.cache", { cached: build.cached, steps: build.steps })] : []),
        ...(build.installMs != null ? [t("apps.depStages.install", { time: formatDuration(build.installMs) })] : []),
        ...(build.exportMs != null ? [t("apps.depStages.export", { time: formatDuration(build.exportMs) })] : []),
      ]
    : [];
  return (
    <div style={{ marginBottom: 14 }}>
      <div style={heading}>{t("apps.depStages.title")}</div>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6, maxWidth: 560 }} aria-label={t("apps.depStages.title")}>
        {rows.map((r) => (
          <li key={r.stage}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 12, fontSize: 12, color: "var(--c-tx)" }}>
              <span>{t(`apps.depStages.${r.stage}`)}</span>
              <span style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{formatDuration(r.ms)}</span>
            </div>
            <div aria-hidden style={{ height: 4, borderRadius: 2, background: "var(--c-el)", overflow: "hidden", marginTop: 3 }}>
              <div style={{ width: `${r.percent}%`, height: "100%", background: "var(--c-lapis)" }} />
            </div>
            {r.stage === "build" && notes.length > 0 && <div style={{ ...small, marginTop: 3 }}>{notes.join(" · ")}</div>}
          </li>
        ))}
      </ul>
    </div>
  );
}
