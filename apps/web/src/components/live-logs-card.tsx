"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { API_BASE } from "../lib/api";
import { parseAnsi } from "../lib/ansi";
import { logLineLevel } from "../lib/log-lines";
import { useDebounce } from "../hooks/useDebounce";
import { useContainerLogStream } from "../hooks/useContainerLogStream";
import { useT } from "../i18n/provider";
import { Btn, Card, Spinner, btnClass } from "./ui";
import { TextInput, Select } from "./form";
import { CheckInput } from "@/components/native-controls";

// Strip the leading `docker logs --timestamps` ISO prefix for the "hide timestamps" view (display only;
// the raw line — timestamp included — is still what server-side search/grep matched).
const TS_RE = /^\d{4}-\d{2}-\d{2}T\S+\s/;

/**
 * Live `docker logs --follow` viewer, shared by apps, databases and server containers. `basePath`
 * is the resource's API prefix (`/apps/:id`, `/databases/:id`, `/servers/:id/containers`); the hook
 * reads `${basePath}/logs/stream` and the download button reads `${basePath}/logs/download`.
 *
 * `container` pins a specific container (a compose service, or a named server container). `active`
 * gates the stream — a compose app with no container chosen yet passes `active=false` and renders
 * `emptyHint` instead. `headerExtra` lets the caller drop a control (e.g. a container picker) into
 * the toolbar. The viewer owns follow/pause/search/since/tail state; it never shows secrets of its
 * own — the log text itself may contain them, which is why the endpoints are writer-only.
 */
export function LiveLogsCard({
  basePath,
  container,
  active = true,
  title,
  headerExtra,
  emptyHint,
  sinceDeploy = false,
}: {
  basePath: string;
  /** Offer "Since last deploy" (apps) and open on it. */
  sinceDeploy?: boolean;
  container?: string;
  active?: boolean;
  title?: string;
  headerExtra?: ReactNode;
  emptyHint?: ReactNode;
}) {
  const t = useT();
  const [following, setFollowing] = useState(true);
  const [paused, setPaused] = useState(false);
  const [wrap, setWrap] = useState(false); // soft-wrap long lines vs horizontal scroll
  const [showTs, setShowTs] = useState(true); // show/hide the docker --timestamps prefix
  // "deploy" | "all" | "5m" | "1h" — the hub maps "deploy" to the start of the last successful deploy and "all" to no --since
  const [since, setSince] = useState(sinceDeploy ? "deploy" : "all");
  const [tail, setTail] = useState(200);
  const [searchInput, setSearchInput] = useState("");
  const search = useDebounce(searchInput, 400); // each keystroke shouldn't restart the SSE stream
  const ref = useRef<HTMLDivElement>(null);
  const { lines, connected, ended } = useContainerLogStream(basePath, { container, follow: following, active, since, search, tail });

  // Auto-scroll to the newest line unless the user paused or turned off follow.
  useEffect(() => {
    const el = ref.current;
    if (el && following && !paused) el.scrollTop = el.scrollHeight;
  }, [lines, following, paused]);

  // The whole log for the chosen window, streamed by the hub straight to the browser's download (a long one comes as .log.gz);
  // a plain link, so a big file never sits in this page's memory.
  const downloadParams = new URLSearchParams();
  if (container) downloadParams.set("container", container);
  if (since) downloadParams.set("since", since);
  const downloadHref = `${API_BASE}${basePath}/logs/download${downloadParams.size ? `?${downloadParams.toString()}` : ""}`;

  return (
    <Card style={{ padding: 16, marginBottom: 16 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
        <div style={{ fontWeight: 600 }}>{title ?? t("apps.liveLogs")}</div>
        {headerExtra}
        <div style={{ flex: 1 }} />
        <TextInput
          placeholder={t("apps.logSearch")}
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          style={{ width: 160, fontSize: 12 }}
        />
        <Select
          value={since}
          onChange={setSince}
          ariaLabel={t("apps.logSince")}
          style={{ fontSize: 12 }}
          options={[
            ...(sinceDeploy ? [{ value: "deploy", label: t("apps.sinceDeploy") }] : []),
            { value: "all", label: t("apps.sinceAll") },
            { value: "5m", label: t("apps.since5m") },
            { value: "1h", label: t("apps.since1h") },
          ]}
        />
        <Select
          value={String(tail)}
          onChange={(v) => setTail(Number(v))}
          ariaLabel={t("apps.logTail")}
          style={{ fontSize: 12 }}
          options={[
            { value: "100", label: "100" },
            { value: "200", label: "200" },
            { value: "500", label: "500" },
            { value: "2000", label: "2000" },
          ]}
        />
        <Btn variant="ghost" onClick={() => setPaused((p) => !p)}>{paused ? t("apps.resume") : t("apps.pause")}</Btn>
        <a className={btnClass("ghost")} data-slot="button" href={downloadHref} download data-testid="logs-download" title={t("apps.downloadLogHint")}>
          {t("apps.download")}
        </a>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--c-tx2)" }}>
          <CheckInput checked={wrap} onChange={(e) => setWrap(e.target.checked)} />
          {t("apps.logWrap")}
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--c-tx2)" }}>
          <CheckInput checked={showTs} onChange={(e) => setShowTs(e.target.checked)} />
          {t("apps.logTimestamps")}
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--c-tx2)" }}>
          <CheckInput checked={following} onChange={(e) => setFollowing(e.target.checked)} />
          {t("apps.follow")}
        </label>
      </div>
      {!active ? (
        <div style={{ fontSize: 12, color: "var(--c-tx3)" }}>{emptyHint}</div>
      ) : (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, fontSize: 12, color: "var(--c-tx3)" }}>
            {connected && <Spinner />}
            <span>{connected ? (paused ? t("apps.logStreamPaused") : t("apps.streamingLogs")) : ended ? t("apps.logStreamEnded") : t("apps.logStreamConnecting")}</span>
          </div>
          <div
            ref={ref}
            className="mono"
            tabIndex={0}
            role="region"
            aria-label={title ?? t("apps.liveLogs")}
            // Resizable (height + resize:vertical): a sensible default the user can drag taller or shorter —
            // the fixed-height panel was the "logs area isn't resizable" complaint.
            style={{ margin: 0, fontSize: 12, color: "var(--c-tx2)", whiteSpace: wrap ? "pre-wrap" : "pre", wordBreak: wrap ? "break-word" : undefined, height: 380, minHeight: 160, maxHeight: "80vh", resize: "vertical", overflowY: "auto", overflowX: "auto", background: "var(--c-el)", padding: 10, borderRadius: "var(--r1)" }}
          >
            {lines.length
              ? lines.map((line, i) => {
                  const display = showTs ? line : line.replace(TS_RE, "");
                  const segs = parseAnsi(display);
                  // Only tint by level when the line carries NO colour of its own (an app that colours its
                  // logs via ANSI is left untouched); keeps our heuristic from fighting the app's intent.
                  const level = segs.some((s) => s.color) ? null : logLineLevel(display);
                  const lineColor = level === "error" ? "var(--c-r)" : level === "warn" ? "var(--c-am)" : undefined;
                  return (
                    <div key={i} style={lineColor ? { color: lineColor } : undefined}>
                      {segs.map((seg, j) => (
                        <span key={j} style={seg.color || seg.bold ? { color: seg.color, fontWeight: seg.bold ? 600 : undefined } : undefined}>
                          {seg.text}
                        </span>
                      ))}
                    </div>
                  );
                })
              : t("apps.logsEmpty")}
          </div>
        </>
      )}
    </Card>
  );
}
