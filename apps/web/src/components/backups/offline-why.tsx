"use client";

import { useT } from "../../i18n/provider";

/** Why the button beside it cannot be pressed: nothing starts on a server that is not connected. */
export function OfflineWhy({ id, server }: { id: string; server?: string | null }) {
  const t = useT();
  return (
    <span id={id} style={{ display: "block", marginTop: 6, maxWidth: 240, fontSize: 12, lineHeight: 1.5, color: "var(--c-tx3)", overflowWrap: "anywhere" }}>
      {server ? t("screenStates.offlineWhy", { server }) : t("screenStates.offlineWhyPlain")}
    </span>
  );
}
