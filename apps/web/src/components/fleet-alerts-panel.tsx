"use client";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { api } from "../lib/api";
import { useT } from "../i18n/provider";
import type { Monitor } from "../lib/types";

/** The monitors that are down right now (enabled ones only), in the team the fleet page is scoped to; nothing when none is. */
export function downMonitors(monitors: readonly Monitor[], teamId: string | null): Monitor[] {
  return monitors.filter((m) => m.enabled && m.status === "DOWN" && (teamId === null || m.teamId === teamId)).sort((a, b) => a.name.localeCompare(b.name));
}

/** The fleet page's "down now" panel: what is failing at this moment, one line each, linked to its monitor. Read-only. */
export function FleetAlertsPanel({ teamId }: { teamId: string | null }) {
  const t = useT();
  const { data } = useQuery({ queryKey: ["monitors"], queryFn: () => api.listMonitors(), refetchInterval: 30_000 });
  const down = downMonitors(data ?? [], teamId);
  if (down.length === 0) return null;
  return (
    <section
      role="alert"
      aria-label={t("fleet.alertsTitle", { n: down.length })}
      data-testid="fleet-alerts"
      style={{ marginBottom: 14, padding: "10px 14px", borderRadius: "var(--r2)", border: "1px solid var(--c-r)", background: "color-mix(in srgb, var(--c-r) 7%, transparent)" }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600, fontSize: 13.5, color: "var(--c-r)" }}>
        <TriangleAlert size={15} aria-hidden style={{ flexShrink: 0 }} />
        {t("fleet.alertsTitle", { n: down.length })}
      </div>
      <ul style={{ listStyle: "none", margin: "6px 0 0", padding: 0, display: "flex", flexDirection: "column", gap: 2 }}>
        {down.slice(0, 20).map((m) => (
          <li key={m.id} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "baseline", fontSize: 12.5, minHeight: 28 }}>
            <Link href={`/monitors/${encodeURIComponent(m.id)}`} className="tg-link" style={{ fontWeight: 500 }}>{m.name}</Link>
            <span className="mono" style={{ color: "var(--c-tx3)", fontSize: 11.5, wordBreak: "break-all" }}>{m.target}</span>
          </li>
        ))}
      </ul>
      {down.length > 20 && <p style={{ margin: "4px 0 0", fontSize: 12, color: "var(--c-tx3)" }}>{t("fleet.alertsMore", { n: down.length - 20 })}</p>}
    </section>
  );
}
