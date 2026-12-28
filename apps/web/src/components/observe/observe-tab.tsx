"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useT } from "../../i18n/provider";
import { api } from "../../lib/api";
import { formatNumber } from "../../lib/format";
import { OBSERVE_RANGES, type ObserveRange, type TraceRow } from "../../lib/observe";
import type { Application } from "../../lib/types";
import { ErrorState } from "../error-state";
import { Select } from "../form";
import { Btn, Card, LinkBtn, Spinner } from "../ui";
import { LogsPanel, MetricsPanel, TracesPanel } from "./observe-data";
import { ObserveError, ObserveHold, ObserveSetup, ObserveStatus, ObserveVariables } from "./observe-settings";

const VIEWS = ["traces", "logs", "metrics", "settings"] as const;
type View = (typeof VIEWS)[number];

/** What an app reports about itself over OpenTelemetry. Off until someone turns it on; then traces, logs and metrics, and their settings. */
export function ObserveTab({ app }: { app: Application }) {
  const t = useT();
  const qc = useQueryClient();
  const [view, setView] = useState<View>("traces");
  const [range, setRange] = useState<ObserveRange>("1h");
  const [trace, setTrace] = useState<Pick<TraceRow, "id" | "at"> | null>(null);
  const [logTrace, setLogTrace] = useState<string | null>(null);
  const { data: settings, isError, refetch } = useQuery({
    queryKey: ["observe", app.id],
    queryFn: () => api.getObserve(app.id),
    // until the first data arrives somebody is probably waiting for it
    refetchInterval: (q) => (q.state.data?.enabled ? (q.state.data.lastAt ? 60_000 : 10_000) : false),
  });
  const { data: sources } = useQuery({ queryKey: ["error-sources"], queryFn: () => api.listErrorSources(), enabled: !!settings?.enabled });
  const errors = sources?.find((s) => s.appId === app.id);
  if (!settings) return isError ? <Card style={{ padding: 16 }}><ErrorState onRetry={() => void refetch()} /></Card> : <Card style={{ padding: 16, display: "flex", justifyContent: "center" }}><Spinner /></Card>;

  const held = settings.lastAt !== null && settings.storedBytes > 0;
  if (!settings.enabled && !held) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <ObserveHold settings={settings} />
        <ObserveSetup app={app} settings={settings} />
      </div>
    );
  }

  const shown: View = settings.enabled ? view : view === "settings" ? "traces" : view;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <ObserveHold settings={settings} />
      {!settings.enabled && <ObserveSetup key="off" app={app} settings={settings} />}
      <ObserveError settings={settings} />
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div role="group" aria-label={t("observe.view")} style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {VIEWS.filter((v) => settings.enabled || v !== "settings").map((v) => (
            <Btn key={v} variant="ghost" aria-pressed={v === shown} style={v === shown ? { borderColor: "var(--c-a)", color: "var(--c-a)" } : undefined} onClick={() => setView(v)}>{t(`observe.view_${v}`)}</Btn>
          ))}
        </div>
        {errors && <LinkBtn href={`/errors?source=${errors.id}`} variant="ghost">{t("appErrors.openOf", { n: formatNumber(errors.open) })}</LinkBtn>}
        {shown !== "settings" && (
          <div style={{ display: "flex", gap: 6, marginLeft: "auto" }}>
            <Btn variant="ghost" onClick={() => void qc.invalidateQueries({ queryKey: [`observe-${shown}`, app.id] })}>{t("observe.refresh")}</Btn>
            <Select ariaLabel={t("observe.range")} value={range} onChange={(v) => setRange(v as ObserveRange)} options={Object.keys(OBSERVE_RANGES).map((r) => ({ value: r, label: t(`observe.range_${r}`) }))} style={{ width: "auto" }} />
          </div>
        )}
      </div>
      {shown === "settings" ? (
        <>
          <ObserveStatus app={app} settings={settings} />
          <ObserveSetup key="on" app={app} settings={settings} />
        </>
      ) : settings.lastAt === null ? (
        <Card style={{ padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
          <p role="status" style={{ margin: 0, fontSize: 13, color: "var(--c-tx2)", lineHeight: 1.55 }}>{t("observe.waiting")}</p>
          <ObserveVariables app={app} />
        </Card>
      ) : shown === "traces" ? (
        <TracesPanel id={app.id} range={range} open={trace} onOpen={setTrace} onLogs={(id) => { setLogTrace(id); setView("logs"); }} />
      ) : shown === "logs" ? (
        <LogsPanel id={app.id} range={range} trace={logTrace} onClearTrace={() => setLogTrace(null)} onTrace={(tr) => { setTrace(tr); setView("traces"); }} />
      ) : (
        <MetricsPanel id={app.id} range={range} />
      )}
    </div>
  );
}
