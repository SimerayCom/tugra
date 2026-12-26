"use client";

import { AlertTriangle } from "lucide-react";
import { useT } from "../i18n/provider";
import { Btn } from "./ui";

/**
 * Shown in place of a list/detail when its query fails — so a failed fetch reads
 * as an error (with retry), not as a misleading empty state or an endless spinner.
 * Mirrors EmptyState's layout. `title` says what could not be read; what the hub answered (`error`) stays closed under it.
 */
export function ErrorState({ onRetry, title, error }: { onRetry?: () => void; title?: string; error?: unknown }) {
  const t = useT();
  return (
    <div style={{ padding: "44px 28px", textAlign: "center" }}>
      <div style={{ width: 44, height: 44, borderRadius: 12, background: "var(--c-el)", border: "1px solid var(--c-bd)", display: "inline-flex", alignItems: "center", justifyContent: "center", marginBottom: 14 }}>
        <AlertTriangle size={20} color="var(--c-r)" />
      </div>
      <div style={{ fontSize: 15, fontWeight: 600, color: "var(--c-tx)", marginBottom: 4 }}>{title ?? t("errors.errorTitle")}</div>
      {!title && <div style={{ fontSize: 13, color: "var(--c-tx3)", maxWidth: 380, margin: "0 auto", lineHeight: 1.5 }}>{t("errors.errorDesc")}</div>}
      {onRetry && (
        <div style={{ marginTop: 16 }}>
          <Btn variant="ghost" onClick={onRetry}>{t("errors.retry")}</Btn>
        </div>
      )}
      {error instanceof Error && error.message && (
        <details style={{ marginTop: 14, fontSize: 12, color: "var(--c-tx3)" }}>
          <summary style={{ cursor: "pointer", minHeight: 24 }}>{t("screenStates.details")}</summary>
          <p className="mono" style={{ margin: "6px 0 0", overflowWrap: "anywhere" }}>{error.message}</p>
        </details>
      )}
    </div>
  );
}
