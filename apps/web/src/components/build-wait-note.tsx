"use client";
import { Clock } from "lucide-react";
import { useT } from "../i18n/provider";
import type { BuildWait } from "../lib/types";
import { formatFixed } from "../lib/format";

const gb = (b: number | null | undefined): string => (b == null ? "?" : formatFixed(b / 1024 ** 3, 1));

/** Why a queued deploy waits for its build (the hub's build admission): one plain line, so the user sees why nothing happens yet. */
export function BuildWaitNote({ wait, compact }: { wait: BuildWait | null | undefined; compact?: boolean }) {
  const t = useT();
  if (!wait) return null;
  const text =
    wait.code === "ram"
      ? t("apps.buildWait_ram", { need: gb(wait.needBytes), free: gb(wait.freeBytes) })
      : wait.code === "cap"
        ? t("apps.buildWait_cap", { n: wait.limit ?? wait.running })
        : t(wait.code === "cleanup" ? "apps.buildWait_cleanup" : "apps.buildWait_unknown");
  return (
    <span role="status" style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: compact ? 12 : 12, color: "var(--c-run)", flexBasis: compact ? "100%" : undefined }}>
      <Clock size={compact ? 11 : 13} aria-hidden />
      {text}
    </span>
  );
}
