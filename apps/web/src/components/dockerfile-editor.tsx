"use client";

import { useT } from "../i18n/provider";
import { INLINE_DOCKERFILE_MAX, inlineDockerfileBytes, inlineDockerfileProblem } from "../lib/inline-dockerfile";

const PLACEHOLDER = "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\nCMD [\"npm\", \"start\"]";
/** For an app with no repository there is nothing to copy from the context. */
export const NO_REPO_PLACEHOLDER = "FROM nginx:alpine\nRUN echo hello > /usr/share/nginx/html/index.html";

/** The Dockerfile text box with its byte count and checks (the hub runs the same ones). */
export function DockerfileEditor({ value, onChange, hint, placeholder = PLACEHOLDER }: { value: string; onChange: (v: string) => void; hint: string; placeholder?: string }) {
  const t = useT();
  const bytes = inlineDockerfileBytes(value);
  const problem = inlineDockerfileProblem(value);
  const flagged = !!problem && value !== "";
  return (
    <div>
      <textarea
        className="mono"
        value={value}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        aria-label={t("apps.buildInlineDockerfile")}
        aria-invalid={flagged}
        placeholder={placeholder}
        style={{ width: "100%", minHeight: 160, maxHeight: 420, resize: "vertical", fontSize: 12, lineHeight: 1.5, color: "var(--c-tx)", background: "var(--c-el)", border: `1px solid ${flagged ? "var(--c-r)" : "var(--c-bd)"}`, borderRadius: "var(--r1)", padding: 10, boxSizing: "border-box" }}
      />
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: 11, color: bytes > INLINE_DOCKERFILE_MAX ? "var(--c-r)" : "var(--c-tx3)", marginTop: 4 }}>
        <span>{hint}</span>
        <span>{t("apps.buildInlineBytes", { used: bytes, max: INLINE_DOCKERFILE_MAX })}</span>
      </div>
      {problem && value !== "" && <div role="alert" style={{ fontSize: 12, color: "var(--c-r)", marginTop: 4 }}>{t(problem === "too_large" ? "apps.buildInlineTooLarge" : "apps.buildInlineInvalid")}</div>}
    </div>
  );
}
