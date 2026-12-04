"use client";

import { useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import { useT } from "../i18n/provider";
import type { DotenvIssue } from "../lib/dotenv-lint";

const LINE_H = 20;
const PAD = 10;
const mono: CSSProperties = {
  fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
  fontSize: 13,
  lineHeight: `${LINE_H}px`,
  tabSize: 2,
  whiteSpace: "pre",
  margin: 0,
};

/** One line, coloured: comment, key, `=`, value. Purely visual; the textarea above it holds the real text. */
function paint(line: string): ReactNode {
  if (/^\s*#/.test(line)) return <span style={{ color: "var(--c-tx3)" }}>{line}</span>;
  const eq = line.indexOf("=");
  if (eq === -1) return <span style={{ color: "var(--c-tx)" }}>{line}</span>;
  return (
    <>
      <span style={{ color: "var(--c-lapis)" }}>{line.slice(0, eq)}</span>
      <span style={{ color: "var(--c-tx3)" }}>=</span>
      <span style={{ color: "var(--c-tx)" }}>{line.slice(eq + 1)}</span>
    </>
  );
}

/** The raw .env editor: line numbers, colours, and each problem underlined on its line with its message at the end of the line.
 *  A transparent textarea sits on a painted copy of the same text, so typing, selection and the caret stay native. */
export function EnvRawEditor({ value, onChange, issues, placeholder, label }: {
  value: string;
  onChange: (v: string) => void;
  issues: DotenvIssue[];
  placeholder?: string;
  label: string;
}) {
  const t = useT();
  const paintRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const lines = value.split("\n");
  const byLine = useMemo(() => {
    const m = new Map<number, DotenvIssue>();
    for (const i of issues) if (!m.has(i.line) || i.severity === "error") m.set(i.line, i);
    return m;
  }, [issues]);
  const height = Math.max(9, Math.min(lines.length + 1, 24)) * LINE_H + PAD * 2;
  return (
    <div style={{ display: "flex", border: "1px solid var(--c-bd)", borderRadius: 8, background: "var(--c-el)", overflow: "hidden", height, resize: "vertical", minHeight: 180 }}>
      <div ref={gutterRef} aria-hidden style={{ ...mono, padding: `${PAD}px 8px ${PAD}px 10px`, color: "var(--c-tx3)", textAlign: "right", userSelect: "none", overflow: "hidden", borderRight: "1px solid var(--c-bd)", minWidth: 36 }}>
        {lines.map((_, i) => (
          <div key={i} style={{ color: byLine.get(i + 1)?.severity === "error" ? "var(--c-r)" : undefined }}>{i + 1}</div>
        ))}
      </div>
      <div style={{ position: "relative", flex: 1, minWidth: 0 }}>
        <pre ref={paintRef} aria-hidden style={{ ...mono, position: "absolute", inset: 0, padding: PAD, overflow: "hidden", pointerEvents: "none" }}>
          {lines.map((line, i) => {
            const issue = byLine.get(i + 1);
            const bad = issue?.severity === "error";
            return (
              <div key={i}>
                <span style={issue ? { textDecoration: `underline wavy ${bad ? "var(--c-r)" : "var(--c-am)"}`, textUnderlineOffset: 3 } : undefined}>{paint(line) || " "}</span>
                {issue && (
                  <span style={{ color: bad ? "var(--c-r)" : "var(--c-am)", fontSize: 11, marginLeft: 12 }}>
                    {"← " + t(`apps.envLint.${issue.kind}`, { key: issue.key ?? "" })}
                  </span>
                )}
              </div>
            );
          })}
        </pre>
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onScroll={(e) => {
            const { scrollTop, scrollLeft } = e.currentTarget;
            if (paintRef.current) { paintRef.current.scrollTop = scrollTop; paintRef.current.scrollLeft = scrollLeft; }
            if (gutterRef.current) gutterRef.current.scrollTop = scrollTop;
          }}
          wrap="off"
          spellCheck={false}
          aria-label={label}
          aria-invalid={issues.some((i) => i.severity === "error") || undefined}
          placeholder={placeholder}
          style={{ ...mono, position: "absolute", inset: 0, width: "100%", height: "100%", padding: PAD, border: 0, outline: "none", resize: "none", background: "transparent", color: "transparent", caretColor: "var(--c-tx)", overflow: "auto" }}
        />
      </div>
    </div>
  );
}
