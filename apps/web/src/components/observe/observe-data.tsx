"use client";

import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useI18n, useT } from "../../i18n/provider";
import { api } from "../../lib/api";
import { formatClock, formatDateTime, formatMedium } from "../../lib/format-time";
import { LOG_LEVELS, OBSERVE_RANGES, formatMs, lineKeys, placeSpans, type Attributes, type LogLevel, type ObserveRange, type TraceRow, type TraceSpan } from "../../lib/observe";
import { MetricChart } from "../charts";
import { Checkbox, Select, TextInput } from "../form";
import { RetryNote } from "../retry-note";
import { Badge, Btn, Card, Spinner } from "../ui";
import { Button } from "@/components/shadcn/button";

/** A long window goes through many stored files each time: it is read again when the view is opened, not on its own. */
const refreshOf = (range: ObserveRange) => (OBSERVE_RANGES[range] <= OBSERVE_RANGES["1h"] ? 30_000 : false);
const small = { margin: 0, fontSize: 12, color: "var(--c-tx3)", lineHeight: 1.5 } as const;
const row = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 12px" } as const;
const rowButton = "block h-auto w-full shrink cursor-pointer rounded-none border-0 border-t border-t-border px-0 py-2.5 text-left font-normal whitespace-normal";
const windowOf = (range: ObserveRange) => {
  const to = Date.now();
  return { from: to - OBSERVE_RANGES[range], to };
};
const levelTone = (l: LogLevel) => (l === "error" || l === "fatal" ? "danger" : l === "warn" ? "warn" : "muted");

/** A search box that asks when Enter is pressed or the field is left, not at every key. */
function Search({ label, value, onSearch }: { label: string; value: string; onSearch: (q: string) => void }) {
  const [draft, setDraft] = useState(value);
  return (
    <form role="search" style={{ flex: "1 1 200px", minWidth: 0 }} onSubmit={(e) => { e.preventDefault(); onSearch(draft.trim()); }}>
      <TextInput type="search" aria-label={label} placeholder={label} value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={() => onSearch(draft.trim())} />
    </form>
  );
}

function Result({ query, empty, children }: { query: { isLoading: boolean; isError: boolean; error: Error | null; isFetching: boolean; refetch: () => unknown; data?: { partial: boolean; since: number } }; empty: string | null; children: ReactNode }) {
  const t = useT();
  if (query.isLoading) return <div style={{ padding: 16, display: "flex", justifyContent: "center" }}><Spinner /></div>;
  if (query.isError && !query.data) return <RetryNote text={query.error?.message ?? t("observe.readFailed")} busy={query.isFetching} onRetry={() => void query.refetch()} />;
  return (
    <>
      {query.data?.partial && <p role="status" style={{ ...small, color: "var(--c-am)" }}>{t("observe.partial", { time: formatMedium(query.data.since) })}</p>}
      {empty ? <p style={{ ...small, fontSize: 13 }}>{empty}</p> : children}
    </>
  );
}

function AttributeList({ of }: { of: Attributes }) {
  const list = Object.entries(of);
  if (!list.length) return null;
  return (
    <dl style={{ margin: 0, display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
      {list.map(([k, v]) => (
        <div key={k} style={{ display: "flex", flexWrap: "wrap", gap: "0 8px" }}>
          <dt className="mono" style={{ color: "var(--c-tx3)" }}>{k}</dt>
          <dd className="mono" style={{ margin: 0, color: "var(--c-tx2)", whiteSpace: "pre-wrap", overflowWrap: "anywhere", minWidth: 0 }}>{String(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

export function TracesPanel({ id, range, open, onOpen, onLogs }: { id: string; range: ObserveRange; open: Pick<TraceRow, "id" | "at"> | null; onOpen: (t: Pick<TraceRow, "id" | "at"> | null) => void; onLogs: (trace: string) => void }) {
  const { t } = useI18n();
  const [q, setQ] = useState("");
  const [errors, setErrors] = useState(false);
  const list = useQuery({ queryKey: ["observe-traces", id, range, q, errors], queryFn: () => api.getObserveTraces(id, { ...windowOf(range), q, errors }), refetchInterval: refreshOf(range), enabled: !open });
  if (open) return <TraceView id={id} trace={open} onBack={() => onOpen(null)} onLogs={() => onLogs(open.id)} />;
  const d = list.data;
  return (
    <Card style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={row}>
        <Search label={t("observe.searchTraces")} value={q} onSearch={setQ} />
        <Checkbox checked={errors} onChange={setErrors} label={t("observe.onlyErrors")} />
      </div>
      <Result query={list} empty={d && !d.traces.length ? t("observe.noTraces") : null}>
        {d && d.p50 !== null && d.p95 !== null && (
          <p style={small}>{t("observe.traceSummary", { count: d.count, failed: d.failed, p50: formatMs(d.p50), p95: formatMs(d.p95) })}</p>
        )}
        <div>
          {d?.traces.map((r) => (
            <Button variant="ghost" key={r.id} className={rowButton} onClick={() => onOpen(r)}>
              <span style={{ ...row, justifyContent: "space-between" }}>
                <span style={{ fontSize: 13, color: "var(--c-tx)", overflowWrap: "anywhere", minWidth: 0 }}>{r.name}</span>
                <span className="mono" style={{ fontSize: 12, color: "var(--c-tx2)" }}>{formatMs(r.ms)}</span>
              </span>
              <span style={{ ...row, ...small, marginTop: 4 }}>
                <span>{r.service}</span>
                <span>{formatDateTime(r.at)}</span>
                <span>{t(r.spans === 1 ? "observe.spanOne" : "observe.spanCount", { n: r.spans })}</span>
                {r.errors > 0 && <Badge tone="danger">{t(r.errors === 1 ? "observe.errorOne" : "observe.errorCount", { n: r.errors })}</Badge>}
              </span>
            </Button>
          ))}
        </div>
        {d && d.count > d.traces.length && <p style={small}>{t("observe.newestOf", { shown: d.traces.length, count: d.count })}</p>}
      </Result>
    </Card>
  );
}

function TraceView({ id, trace, onBack, onLogs }: { id: string; trace: Pick<TraceRow, "id" | "at">; onBack: () => void; onLogs: () => void }) {
  const t = useT();
  const [openSpan, setOpenSpan] = useState<TraceSpan | null>(null);
  const detail = useQuery({ queryKey: ["observe-trace", id, trace.id, trace.at], queryFn: () => api.getObserveTrace(id, trace.id, trace.at) });
  const placed = placeSpans(detail.data?.spans ?? []);
  return (
    <Card style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={row}>
        <Btn variant="ghost" onClick={onBack}>{t("observe.backToTraces")}</Btn>
        <Btn variant="ghost" onClick={onLogs}>{t("observe.logsOfTrace")}</Btn>
        <code className="mono" style={{ fontSize: 12, color: "var(--c-tx3)", overflowWrap: "anywhere" }}>{trace.id}</code>
      </div>
      <Result query={detail} empty={null}>
        <div>
          {placed.map(({ span, depth, left, width }, i) => (
            <div key={`${span.id}-${i}`}>
              <Button variant="ghost" aria-expanded={openSpan === span} className={rowButton} onClick={() => setOpenSpan(openSpan === span ? null : span)}>
                {/* deeper levels stop moving right, or nothing of the name is left on a phone */}
                <span style={{ ...row, justifyContent: "space-between", paddingLeft: Math.min(depth, 8) * 10 }}>
                  <span style={{ fontSize: 13, color: span.error ? "var(--c-r)" : "var(--c-tx)", overflowWrap: "anywhere", minWidth: 0 }}>
                    {span.name} <span style={{ fontSize: 12, color: "var(--c-tx3)" }}>{span.service}</span>
                  </span>
                  <span className="mono" style={{ fontSize: 12, color: "var(--c-tx2)" }}>{formatMs(span.ms)}</span>
                </span>
                <span aria-hidden style={{ display: "block", position: "relative", height: 6, marginTop: 6, borderRadius: 3, background: "var(--c-el)" }}>
                  <span style={{ position: "absolute", top: 0, bottom: 0, left: `${left}%`, width: `${width}%`, borderRadius: 3, background: span.error ? "var(--c-r)" : "var(--chart-1)" }} />
                </span>
              </Button>
              {openSpan === span && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "4px 0 14px" }}>
                  <p style={small}>{t("observe.spanFacts", { kind: t(`observe.kind${span.kind}`), time: formatDateTime(span.at) })}</p>
                  {span.message && <p style={{ ...small, color: span.error ? "var(--c-r)" : "var(--c-tx2)", overflowWrap: "anywhere" }}>{span.message}</p>}
                  <AttributeList of={span.attributes} />
                  {span.events.map((e, n) => (
                    <div key={n} style={{ borderLeft: "2px solid var(--c-bd)", paddingLeft: 10, display: "flex", flexDirection: "column", gap: 4 }}>
                      <p style={small}>{e.name} · {formatClock(e.at)}</p>
                      <AttributeList of={e.attributes} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </Result>
    </Card>
  );
}

export function LogsPanel({ id, range, trace, onTrace, onClearTrace }: { id: string; range: ObserveRange; trace: string | null; onTrace: (t: Pick<TraceRow, "id" | "at">) => void; onClearTrace: () => void }) {
  const t = useT();
  const [q, setQ] = useState("");
  const [least, setLeast] = useState<LogLevel>("trace");
  const [openAt, setOpenAt] = useState<string | null>(null);
  const levels = least === "trace" ? [] : LOG_LEVELS.slice(LOG_LEVELS.indexOf(least));
  const logs = useQuery({ queryKey: ["observe-logs", id, range, q, least, trace], queryFn: () => api.getObserveLogs(id, { ...windowOf(range), q, levels, trace }), refetchInterval: refreshOf(range) });
  // a line keeps its key when newer ones arrive above it: equal lines are counted from the oldest
  const keys = lineKeys(logs.data?.lines ?? []);
  return (
    <Card style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={row}>
        <Search label={t("observe.searchLogs")} value={q} onSearch={setQ} />
        <Select ariaLabel={t("observe.level")} value={least} onChange={(v) => setLeast(v as LogLevel)} options={LOG_LEVELS.map((l) => ({ value: l, label: t(`observe.level_${l}`) }))} style={{ width: "auto" }} />
      </div>
      {trace && <div style={row}><p style={small}>{t("observe.logsOnlyTrace")}</p><Btn variant="ghost" onClick={onClearTrace}>{t("observe.allLogs")}</Btn></div>}
      <Result query={logs} empty={logs.data && !logs.data.lines.length ? t("observe.noLogs") : null}>
        <div>
          {logs.data?.lines.map((l, i) => {
            const key = keys[i]!;
            const open = openAt === key;
            return (
              <div key={key}>
                <Button variant="ghost" aria-expanded={open} className={rowButton} onClick={() => setOpenAt(open ? null : key)}>
                  <span style={{ ...row, ...small }}>
                    <span>{formatDateTime(l.at)}</span>
                    <Badge tone={levelTone(l.level)}>{t(`observe.levelName_${l.level}`)}</Badge>
                    <span>{l.service}</span>
                  </span>
                  <span className="mono" style={{ display: open ? "block" : "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical", overflow: "hidden", marginTop: 4, fontSize: 12, color: "var(--c-tx)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{l.message}</span>
                </Button>
                {open && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "0 0 14px" }}>
                    <AttributeList of={l.attributes} />
                    {l.trace && <div><Btn variant="ghost" onClick={() => onTrace({ id: l.trace!, at: l.at })}>{t("observe.openTrace")}</Btn></div>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Result>
    </Card>
  );
}

export function MetricsPanel({ id, range }: { id: string; range: ObserveRange }) {
  const t = useT();
  const [picked, setPicked] = useState("");
  const data = useQuery({ queryKey: ["observe-metrics", id, range, picked], queryFn: () => api.getObserveMetrics(id, { ...windowOf(range), name: picked || undefined }), refetchInterval: refreshOf(range), placeholderData: (before) => before });
  const names = data.data?.names ?? [];
  const metric = data.data?.metric?.name === picked ? data.data.metric : null;
  const unit = metric ? [/^\{.*\}$|^1$/.test(metric.unit) ? "" : metric.unit, metric.shows === "perSecond" ? "/s" : ""].join("") : "";
  const top = Math.max(0, ...(metric?.series.flatMap((s) => s.values.map((v) => Math.abs(v ?? 0))) ?? []));
  return (
    <Card style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
      <Result query={data} empty={data.data && !names.length ? t("observe.noMetrics") : null}>
        <Select ariaLabel={t("observe.metric")} placeholder={t("observe.pickMetric")} value={names.some((n) => n.name === picked) ? picked : ""} onChange={setPicked} options={names.map((n) => ({ value: n.name, label: n.unit ? `${n.name} (${n.unit})` : n.name }))} />
        {metric && (
          <>
            <MetricChart
              label={metric.name}
              unit={unit && ` ${unit}`}
              decimals={top >= 100 ? 0 : top >= 1 ? 2 : 4}
              times={metric.times}
              series={metric.series.map((s) => ({ key: s.service, label: s.service, values: s.values.map((v) => v ?? NaN) }))}
              bare
              tableToggle
            />
            <p style={small}>{t(`observe.shows_${metric.shows}`)}</p>
          </>
        )}
      </Result>
    </Card>
  );
}
