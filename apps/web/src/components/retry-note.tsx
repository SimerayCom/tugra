"use client";

import { useT } from "../i18n/provider";
import { Btn } from "./ui";

/** One part of a page could not be read: what, and a button that reads it again. The rest of the page stays. */
export function RetryNote({ text, onRetry, busy = false, tone = "var(--c-r)" }: { text: string; onRetry: () => void; busy?: boolean; tone?: string }) {
  const t = useT();
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 12px" }}>
      <p role="alert" style={{ margin: 0, fontSize: 13, color: tone, overflowWrap: "anywhere" }}>{text}</p>
      <Btn variant="ghost" loading={busy} onClick={onRetry}>{t("errors.retry")}</Btn>
    </div>
  );
}
