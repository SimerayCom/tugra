import type { RunResult } from "../components/progress-view";
import type { FleetJobItem } from "./types";

type Tr = (key: string, vars?: Record<string, string | number>) => string;

const KINDS = ["patch-check", "patch-apply", "server-scan", "cleanup"];

/** What a background run is called on screen; a kind this panel does not know keeps its own word. */
export function runKindName(t: Tr, kind: string): string {
  return KINDS.includes(kind) ? t(`progressRun.kind_${kind}`) : kind;
}

/** One finished line of a run in words. Null: its state says it all. */
export function runResult(t: Tr, kind: string, it: FleetJobItem<unknown>): RunResult | null {
  const r = (it.result ?? {}) as { error?: unknown; reclaimed?: unknown; volumes?: { removed?: unknown; left?: unknown } };
  if (it.state === "failed") return { text: t("progressRun.state_failed"), tone: "bad", ...(typeof r.error === "string" ? { detail: r.error.slice(-500) } : {}) };
  if (it.state !== "done") return null;
  if (kind === "server-scan") return { text: t("progressRun.scanned"), tone: "ok" };
  if (kind === "cleanup") {
    const freed = typeof r.reclaimed === "string" && r.reclaimed && r.reclaimed !== "0B" ? t("servers.cleanOk", { reclaimed: r.reclaimed }) : null;
    const { removed, left } = r.volumes ?? {};
    const volumes = typeof removed === "number" && typeof left === "number" ? t("servers.cleanVolumesDone", { removed, left }) : null;
    return { text: [freed, volumes].filter(Boolean).join(" ") || t("servers.cleanOkNothing"), tone: "ok" };
  }
  return null;
}
