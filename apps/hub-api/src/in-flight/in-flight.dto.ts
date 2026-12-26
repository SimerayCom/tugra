import { z } from "zod";

/** Every kind of work that must not be cut off by a hub or agent update. */
export const IN_FLIGHT_KINDS = [
  "migration-run",
  "takeover",
  "cutover",
  "project-move",
  "app-move",
  "volume-transfer",
  "object-migration",
  "cleanup",
  "import",
  "deployment",
  "backup",
  "restore",
  "pitr-restore",
  "restore-verify",
  "rollout",
  "agent-update",
  "swarm",
  "patch",
  "reboot",
  "bulk-command",
] as const;
export type InFlightKind = (typeof IN_FLIGHT_KINDS)[number];

/**
 * One piece of work in progress. `serverIds` are the Tugra servers it touches (a hub update ignores them: any item holds the hub),
 * `teamId` is null when the owning team cannot be told, `since` is an ISO time.
 */
export const InFlightItemSchema = z.object({
  kind: z.enum(IN_FLIGHT_KINDS),
  id: z.string(),
  label: z.string(),
  serverIds: z.array(z.string()),
  teamId: z.string().nullable(),
  since: z.string(),
  /** A restart now would leave a server half switched or a freeze half done (a takeover handing over ports, a run's FREEZE or DATA_FINAL running): even a forced update waits. */
  critical: z.boolean().optional(),
});
export type InFlightItem = z.infer<typeof InFlightItemSchema>;

/** Work that is overwriting data in place: cut off, it leaves that data incomplete. (A restore check fills a throwaway.) */
export const isRestore = (i: InFlightItem): boolean => i.kind === "restore" || i.kind === "pitr-restore";

/** The ids of the running restores the caller agrees to cut off with a forced update. */
export const CutRestoresSchema = z.array(z.string().max(200)).max(200).optional();

/** "Force" alone never cuts a restore off: does `items` hold one the caller has not named? */
export const cutsUnnamedRestore = (items: readonly InFlightItem[], cutRestores: readonly string[] = []): boolean => items.some((i) => isRestore(i) && !cutRestores.includes(i.id));
