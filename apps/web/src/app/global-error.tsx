"use client";

// Catastrophic boundary: replaces the root layout, so it has no Providers.
// Keep it self-contained (own <html>/<body>, theme via globals.css); its texts come from the last language on the screen.
import "./globals.css";
import { useEffect } from "react";
import { activeLanguage, activeT } from "../i18n/active";
import { isStaleBuildError, reloadForNewBuild } from "../lib/stale-build";

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
    if (isStaleBuildError(error)) reloadForNewBuild();
  }, [error]);
  return (
    <html lang={activeLanguage()} data-theme="dark">
      <body>
        <div style={{ minHeight: "100dvh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 14, padding: 24, textAlign: "center" }}>
          <div style={{ fontSize: 22, fontWeight: 700 }}>{activeT("common.crash.title")}</div>
          <p style={{ color: "var(--c-tx3)", fontSize: 14, margin: 0, maxWidth: 420 }}>
            {activeT("common.crash.body")}
          </p>
          <button
            onClick={() => (isStaleBuildError(error) ? window.location.reload() : reset())}
            style={{ background: "var(--c-a)", color: "#0d0d11", fontWeight: 600, fontSize: 14, padding: "9px 16px", borderRadius: "var(--r1)", border: "none", cursor: "pointer", fontFamily: "inherit" }}
          >
            {activeT("common.crash.reload")}
          </button>
        </div>
      </body>
    </html>
  );
}
