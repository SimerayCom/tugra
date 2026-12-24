"use client";

import type { CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { ContainerCrashEvent, ContainerRuntimeState } from "../lib/types";
import { useT } from "../i18n/provider";
import { Badge, EmptyState, Spinner } from "./ui";
import { relativeTime } from "../lib/fleet";
import { formatDateTime } from "../lib/format-time";
import { containerBadges } from "../lib/container-badges";
import { friendlyContainer } from "../lib/log-container";
import { TERMINAL_PRE_STYLE } from "../lib/terminal-theme";
import { LevelLog } from "./level-log";

// Frozen pre-crash log tail: the shared terminal look with this card's own tighter sizing and a bounded
// height (the tail is already clamped server-side). Colours/surface come from the one shared source.
const LOG_PRE_STYLE: CSSProperties = {
  ...TERMINAL_PRE_STYLE,
  margin: "8px 0 0",
  padding: "10px 12px",
  fontSize: 11,
  lineHeight: 1.5,
  maxHeight: 280,
};

/** True while a container is mid-transition (created / restarting / healthcheck starting / exited moments ago),
 *  i.e. its row is likely to change within seconds. A container that has been down for a while is not. */
function isTransitioning(c: ContainerRuntimeState): boolean {
  const status = c.status.toLowerCase();
  if (status === "created" || status === "restarting") return true;
  if (status === "running") return c.health === "starting";
  const finished = c.finishedAt ? Date.parse(c.finishedAt) : NaN;
  return (status === "exited" || status === "dead") && Number.isFinite(finished) && Date.now() - finished < 120_000;
}

/** "Crash timeline" card: why this app's containers died — exit code, OOM kills, restart deltas and the
 *  log lines frozen at crash time. Read-level, DB-only (no live agent needed); the raw log tail is
 *  redacted server-side for callers without read:secrets + apps:config. */
export function AppCrashTimelineCard({ id }: { id: string }) {
  const t = useT();
  const { data, isLoading, isError } = useQuery({
    queryKey: ["appRuntimeState", id],
    queryFn: () => api.getAppRuntimeState(id),
    // Follow a container that is coming back (starting / restarting / just exited) at the same pace as the app
    // header, so the card shows it running and healthy within a poll or two; settled apps poll slowly.
    refetchInterval: (q) => (q.state.data?.containers.some(isTransitioning) ? 5000 : 10000),
  });
  const containers = data?.containers ?? [];
  const events = data?.events ?? [];

  // Keep showing the last good data on a failed refetch; only surface the error when we have nothing to
  // show. "Couldn't load" must stay distinct from "no crashes" — this card's whole job is diagnosis, so a
  // failed fetch must never read as a clean bill of health. (The card is mounted inside a SectionCard,
  // which supplies the surrounding Card + padding, so every branch here returns bare content.)
  if (isError && !data) {
    return <EmptyState>{t("apps.crash.error")}</EmptyState>;
  }
  if (isLoading && !data) {
    return <div style={{ display: "flex", justifyContent: "center", padding: 8 }}><Spinner /></div>;
  }
  if (containers.length === 0 && events.length === 0) {
    return <EmptyState>{t("apps.crash.empty")}</EmptyState>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      {containers.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx3)", textTransform: "uppercase", letterSpacing: "0.04em" }}>
            {t("apps.crash.current")}
          </div>
          {containers.map((c) => (
            <ContainerSummary key={c.containerName} c={c} />
          ))}
        </div>
      )}
      {events.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx3)", textTransform: "uppercase", letterSpacing: "0.04em" }}>
            {t("apps.crash.timeline")}
          </div>
          {events.map((e) => (
            <CrashRow key={e.id} e={e} />
          ))}
        </div>
      )}
    </div>
  );
}

function ContainerSummary({ c }: { c: ContainerRuntimeState }) {
  const t = useT();
  const running = c.status.toLowerCase() === "running";
  const badges = containerBadges(c);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <span style={{ fontWeight: 600, wordBreak: "break-all" }} title={c.containerName}>{friendlyContainer(c.containerName)}</span>
      <Badge tone={running ? "ok" : "danger"}>{c.status}</Badge>
      {badges.map((b) => (
        <Badge key={b.key} tone={b.tone}>{t(`apps.crash.badge_${b.key}`, b.vars)}</Badge>
      ))}
      {c.finishedAt && !running && (
        <span style={{ fontSize: 12, color: "var(--c-tx3)" }} title={formatDateTime(c.finishedAt)}>
          {t("apps.crash.finished")} {relativeTime(c.finishedAt)}
        </span>
      )}
    </div>
  );
}

function CrashRow({ e }: { e: ContainerCrashEvent }) {
  const t = useT();
  const kindLabel = e.kind === "oom" ? t("apps.crash.kind_oom") : t("apps.crash.kind_crash");
  return (
    <div style={{ border: "1px solid var(--c-bd)", borderRadius: "var(--r1)", padding: "10px 12px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Badge tone="danger">{kindLabel}</Badge>
        <span style={{ fontWeight: 600, wordBreak: "break-all" }} title={e.containerName}>{friendlyContainer(e.containerName)}</span>
        {e.exitCode !== 0 && <Badge tone="danger">{t("apps.crash.badge_exit", { code: e.exitCode })}</Badge>}
        {e.restartDelta > 0 && <Badge tone="warn">{t("apps.crash.restartDelta", { n: e.restartDelta })}</Badge>}
        <span style={{ fontSize: 12, color: "var(--c-tx3)", marginLeft: "auto" }} title={e.ts}>{relativeTime(e.ts)}</span>
      </div>
      {e.reason && <div style={{ fontSize: 13, color: "var(--c-tx)", marginTop: 6 }}>{e.reason}</div>}
      {e.logTail ? (
        <details style={{ marginTop: 6 }}>
          <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--c-lapis)" }}>{t("apps.crash.showLog")}</summary>
          {/* tabIndex+role: the tail scrolls, so keyboard-only users must be able to focus it (WCAG 2.1.1). */}
          <pre className="mono" tabIndex={0} role="region" aria-label={t("apps.crash.logRegion")} style={LOG_PRE_STYLE}><LevelLog text={e.logTail} /></pre>
        </details>
      ) : e.logRedacted ? (
        <div style={{ fontSize: 12, color: "var(--c-tx3)", marginTop: 6 }}>{t("apps.crash.logRedacted")}</div>
      ) : null}
    </div>
  );
}
