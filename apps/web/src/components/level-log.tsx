"use client";

import { useMemo } from "react";
import { logLineLevel } from "../lib/log-lines";

/**
 * Plain-text log body with ERROR/WARN lines tinted (same heuristic as the live container logs).
 * Lines are inline spans ending in a literal newline so selecting + copying the pane yields the
 * original text unchanged.
 */
export function LevelLog({ text, marked }: { text: string; /** Index of a line to point out. */ marked?: number | null }) {
  const lines = useMemo(() => text.split("\n"), [text]);
  return (
    <>
      {lines.map((line, i) => {
        const level = logLineLevel(line);
        const color = level === "error" ? "var(--c-r)" : level === "warn" ? "var(--c-am)" : undefined;
        const nl = i < lines.length - 1 ? "\n" : "";
        const mark = i === marked ? { background: "color-mix(in srgb, var(--c-lapis) 35%, transparent)" } : undefined;
        return color ? (
          <span key={i} data-level={level} style={{ color, ...mark }}>
            {line}
            {nl}
          </span>
        ) : (
          <span key={i} style={mark}>
            {line}
            {nl}
          </span>
        );
      })}
    </>
  );
}
