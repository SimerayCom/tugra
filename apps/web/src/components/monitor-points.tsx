"use client";

import Link from "next/link";
import { useT } from "../i18n/provider";
import { relativeTime } from "../lib/fleet";
import { ApiError } from "../lib/api";
import type { Monitor, MonitorPoint, ServerView } from "../lib/types";
import { Checkbox } from "./form";
import { RetryNote } from "./retry-note";
import { Skeleton } from "./skeleton";
import { Card } from "./ui";

/** As in the hub (monitors/points/target.ts). */
export const MAX_POINTS = 8;

/** Can servers check this monitor as well? The hub looks at the address itself and says when it is not a public one. */
export const takesPoints = (m: Pick<Monitor, "type" | "method" | "hasRequestOptions">): boolean =>
  (m.type === "HTTP" || m.type === "TCP") && ["GET", "HEAD"].includes(m.method ?? "GET") && !m.hasRequestOptions;

const PROBLEMS = ["points_type", "points_method", "points_request_options", "points_target"];
/** Why the hub refused the servers, as a text key; null for any other error. */
export const pointsErrorKey = (e: unknown): string | null => (e instanceof ApiError && e.code && PROBLEMS.includes(e.code) ? `monitors.points.error.${e.code}` : null);

/** The servers a monitor is also checked from. */
export function PointChecks({ servers, retry, value, onChange }: { /** The team's servers; undefined until they are read. */ servers?: Pick<ServerView, "id" | "name" | "capabilities">[]; /** Set when they could not be read. */ retry?: () => void; value: string[]; onChange: (ids: string[]) => void }) {
  const t = useT();
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  const small: React.CSSProperties = { fontSize: 12, lineHeight: 1.5, color: "var(--c-tx3)" };
  return (
    <fieldset style={{ border: 0, margin: 0, padding: 0, display: "grid", gap: 8 }}>
      <legend style={{ fontSize: 12, fontWeight: 600, color: "var(--c-tx2)", padding: 0, marginBottom: 6 }}>{t("monitors.points.title")}</legend>
      <p style={{ ...small, margin: 0 }}>{t("monitors.points.hint")}</p>
      {!servers ? (
        retry ? <RetryNote text={t("monitors.points.failed")} onRetry={retry} /> : <Skeleton width={160} height={18} />
      ) : servers.length === 0 ? (
        <div style={small}>{t("monitors.points.none")}</div>
      ) : (
        <div style={{ display: "grid", gap: 8, maxHeight: 260, overflowY: "auto" }}>
          {servers.map((s) => {
            const on = value.includes(s.id);
            const granted = s.capabilities.includes("probe");
            return (
              <div key={s.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "2px 10px" }}>
                <Checkbox checked={on} disabled={!on && (!granted || value.length >= MAX_POINTS)} onChange={() => toggle(s.id)} label={s.name} />
                {!granted && (
                  <span style={small}>
                    {t("monitors.points.notGranted")} <Link href={`/servers/${s.id}`} className="tg-textlink" style={{ color: "var(--c-lapis)" }}>{t("monitors.points.openServer")}</Link>
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}

const COLOR = { up: "var(--c-g)", down: "var(--c-r)", unknown: "var(--c-tx3)" } as const;

/** What each server saw last. One that could not look is not counted, and says why. */
export function PointResults({ points }: { points: MonitorPoint[] }) {
  const t = useT();
  if (!points.length) return null;
  return (
    <Card style={{ padding: 16, marginBottom: 18 }}>
      <div style={{ fontSize: 12, color: "var(--c-tx3)", marginBottom: 10 }}>{t("monitors.points.seen")}</div>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8 }}>
        {points.map((p) => (
          <li key={p.serverId} style={{ display: "flex", flexWrap: "wrap", gap: "2px 10px", fontSize: 13 }}>
            <span style={{ fontWeight: 600 }}>{p.name}</span>
            <span style={{ color: COLOR[p.state], fontWeight: 600 }}>{t(`monitors.points.state.${p.state}`)}</span>
            <span style={{ color: "var(--c-tx3)" }}>
              {p.state === "unknown" ? t(`monitors.points.reason.${p.reason ?? "waiting"}`) : `${p.msg ?? ""} · ${p.ms}ms`}
              {p.checkedAt && ` · ${relativeTime(p.checkedAt, t)}`}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
