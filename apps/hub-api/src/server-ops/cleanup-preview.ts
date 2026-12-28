/**
 * What a cleanup would remove, read with commands that change nothing (cleanup-script.ts is what removes it). The numbers are estimates:
 * docker counts layers that images share once per image, and how much build cache is older than a week is not known from a summary.
 */
import { z } from "zod";
import { CLEANUP_VOLUMES_MAX, type CleanupVolume } from "./cleanup-volumes";
import { BUILD_CACHE_KEEP_GB, BUILD_CACHE_KEEP_GB_MAX, BUILD_CACHE_KEEP_GB_MIN, JOURNAL_KEEP_MB, JOURNAL_KEEP_MB_MAX, JOURNAL_KEEP_MB_MIN, parseDiskUsage } from "./cleanup-script";

export const CleanupPreviewItemSchema = z.object({
  kind: z.enum(["images", "buildCache", "volumes", "journal"]),
  /** How many would go; null = not counted. */
  count: z.number().int().nullable(),
  /** Estimated bytes freed; null = not known. */
  bytes: z.number().nullable(),
});

/** The unused volumes: only what `candidates` names is removed when a person approves the preview. */
export const CleanupPreviewVolumesSchema = z.object({
  /** `agent_outdated` and `unreadable`: the volumes stay, the rest of the cleanup runs. */
  state: z.enum(["listed", "agent_outdated", "unreadable"]),
  /** All that were found; more than `candidates` when there are too many for one approval. */
  total: z.number().int(),
  candidates: z.array(z.object({ name: z.string(), createdAt: z.string() })).max(CLEANUP_VOLUMES_MAX),
});
export type CleanupPreviewVolumes = z.infer<typeof CleanupPreviewVolumesSchema>;

export const CleanupPreviewSchema = z.object({
  preparedAt: z.string().datetime(),
  items: z.array(CleanupPreviewItemSchema),
  /** The sum of the known estimates. */
  totalBytes: z.number(),
  /** The limits the estimate was made with. */
  cacheKeepGb: z.number(),
  journalKeepMb: z.number(),
  /** Absent when the server keeps its volumes, and for a member who may not clean up. */
  volumes: CleanupPreviewVolumesSchema.optional(),
});
export type CleanupPreview = z.infer<typeof CleanupPreviewSchema>;

/** What is kept on the server: the preview that waits, or (`manual`) the one a person looks at before "Clean up now". */
export const CleanupPendingSchema = CleanupPreviewSchema.extend({ manual: z.literal(true).optional() });

/** The kept preview that waits for approval; null = nothing waits. A protected server is left alone by the schedule, so nothing of it waits. */
export function waitingPreview(server: { cleanupAskFirst?: boolean; bulkProtected?: boolean; cleanupPending?: unknown }): CleanupPreview | null {
  const kept = server.cleanupAskFirst && !server.bulkProtected ? CleanupPendingSchema.safeParse(server.cleanupPending) : null;
  if (!kept?.success || kept.data.manual) return null;
  const preview = CleanupPreviewSchema.parse(kept.data);
  // one from before the volumes were named: approving it removes none, so it does not say that some go
  return preview.volumes ? preview : { ...preview, items: preview.items.filter((i) => i.kind !== "volumes") };
}

export const CleanupStateSchema = z.object({
  /** true = a scheduled or disk-triggered cleanup only prepares a preview and waits for a person. */
  askFirst: z.boolean(),
  /** The preview waiting for approval; null = nothing waits. */
  waiting: CleanupPreviewSchema.nullable(),
  /** The last automatic cleanup that was put off because something ran on the server (`busy`) or the hub could not find out; null once one ran. */
  deferred: z.object({ at: z.string().datetime(), reason: z.enum(["busy", "unknown"]) }).nullable(),
});
export type CleanupState = z.infer<typeof CleanupStateSchema>;

const VOLUMES_MARK = "TUGRA_VOLUMES";
const DANGLING_MARK = "TUGRA_DANGLING";

/** Read-only docker commands, no user input. Volumes are listed only when a cleanup would prune them. */
export function buildCleanupPreviewScript({ volumes }: { volumes: boolean }): string {
  return [
    "docker system df --format '{{json .}}' || exit 1",
    `echo ${DANGLING_MARK}`,
    "docker image ls --filter dangling=true --format '{{.Size}}' || exit 1",
    ...(volumes ? [`echo ${VOLUMES_MARK}`, "docker volume ls --filter dangling=true --format '{{.Name}}' || exit 1"] : []),
  ].join("; ");
}

/** Runs in the host namespaces (the agent container has no journalctl). */
export function buildJournalUsageScript(): string {
  return "command -v journalctl >/dev/null 2>&1 || exit 0; journalctl --disk-usage 2>&1";
}

const DECIMAL: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12 };

/** A docker human size ("845.2MB") in bytes; 0 when it cannot be read. */
function dockerBytes(size: string): number {
  const m = /^\s*([\d.]+)\s*([kmgt]?b)\b/i.exec(size);
  const n = m ? parseFloat(m[1]!) * (DECIMAL[m[2]!.toLowerCase()] ?? 0) : 0;
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/** `journalctl --disk-usage` ("... take up 1.2G in the file system.") in bytes, or null. */
export function parseJournalUsage(output: string): number | null {
  const m = /take up ([\d.]+)\s*([BKMGT])/i.exec(output);
  if (!m) return null;
  const n = parseFloat(m[1]!) * 1024 ** "BKMGT".indexOf(m[2]!.toUpperCase());
  return Number.isFinite(n) ? Math.round(n) : null;
}

const clamp = (v: number | null | undefined, def: number, min: number, max: number): number =>
  v == null || !Number.isFinite(v) ? def : Math.min(max, Math.max(min, Math.floor(v)));

export function toCleanupPreview(input: {
  output: string;
  /** null = the journal could not be read */
  journalOutput: string | null;
  /** null = the server keeps its volumes */
  volumes: { state: "listed"; total: number; candidates: CleanupVolume[] } | { state: "agent_outdated" | "unreadable" } | null;
  cacheKeepGb: number | null;
  journalKeepMb: number | null;
  now: Date;
}): CleanupPreview {
  const cacheKeepGb = clamp(input.cacheKeepGb, BUILD_CACHE_KEEP_GB, BUILD_CACHE_KEEP_GB_MIN, BUILD_CACHE_KEEP_GB_MAX);
  const journalKeepMb = clamp(input.journalKeepMb, JOURNAL_KEEP_MB, JOURNAL_KEEP_MB_MIN, JOURNAL_KEEP_MB_MAX);
  const lines = input.output.split("\n").map((l) => l.trim());
  const after = (mark: string): string[] => {
    const from = lines.indexOf(mark);
    if (from < 0) return [];
    const rest = lines.slice(from + 1);
    const to = rest.findIndex((l) => l.startsWith("TUGRA_"));
    return (to < 0 ? rest : rest.slice(0, to)).filter(Boolean);
  };
  const dangling = after(DANGLING_MARK);
  const cache = dockerBytes(parseDiskUsage(input.output).buildCache.size);
  const items: CleanupPreview["items"] = [
    { kind: "images", count: dangling.length, bytes: dangling.reduce((n, s) => n + dockerBytes(s), 0) },
    // the cache above the limit goes for certain (docker's GB is decimal); older entries under it go too, and are not counted
    { kind: "buildCache", count: null, bytes: Math.max(0, cache - cacheKeepGb * 1e9) },
  ];
  if (input.volumes?.state === "listed") items.push({ kind: "volumes", count: input.volumes.candidates.length, bytes: null });
  const journal = input.journalOutput === null ? null : parseJournalUsage(input.journalOutput);
  items.push({ kind: "journal", count: null, bytes: journal === null ? null : Math.max(0, journal - journalKeepMb * 1024 ** 2) });
  return {
    preparedAt: input.now.toISOString(),
    items,
    totalBytes: items.reduce((n, i) => n + (i.bytes ?? 0), 0),
    cacheKeepGb,
    journalKeepMb,
    ...(input.volumes ? { volumes: { total: 0, candidates: [], ...input.volumes } } : {}),
  };
}
