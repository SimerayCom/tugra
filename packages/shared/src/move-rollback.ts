/**
 * What a move that could not be fully rolled back leaves behind, and the steps the owner takes to finish the job. The runners record the
 * list of leftovers (`RollbackRemainingItem`, fixed kinds and names, never output or secrets); the steps are generated from that list only,
 * so an instruction always matches what is really left. The web translates every `code` (`moveRollback.step_<code>`).
 */

export const ROLLBACK_REMAINING_KINDS = [
  /** The app stopped for the move could not be started again where it ran. */
  "app_not_restarted",
  /** The app's record still points at the new server (the undo of the cutover did not finish). */
  "app_on_target",
  /** A container of the move still exists on a server. */
  "container",
  /** A volume the move created on the target. */
  "volume",
  /** The copy kept of data the transfer replaced: the only intact copy, so it is never removed for the owner. */
  "snapshot",
  /** The move's temporary files on a server. */
  "staging",
  /** A database copy made on the new server. */
  "db_copy",
  /** The old database is still stopped or renamed (it is the safety copy). */
  "db_source",
  /** A link between an app and a database that the move took off and did not put back. */
  "app_link",
  /** An app of a project move that is still on the new server. */
  "app_not_moved_back",
] as const;
export type RollbackRemainingKind = (typeof ROLLBACK_REMAINING_KINDS)[number];

export interface RollbackRemainingItem {
  kind: RollbackRemainingKind;
  /** The server's name (for display), when the item is on one. */
  server?: string;
  /** The object's name: a docker name, an app, a database, or an environment variable. */
  name?: string;
}

export interface RollbackStep {
  /** Same as the item's kind: the web text is `moveRollback.step_<code>`. */
  code: RollbackRemainingKind;
  server: string;
  name: string;
  /** A shell command for the owner to run on that server (only for a name that is safe to put in one), else "". */
  command: string;
}

const SAFE_NAME = /^\/?[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,200}$/;

/** The order a person should do things in: bring the app back first, then remove what is in its way, then the leftovers. */
const ORDER = new Map<RollbackRemainingKind, number>(
  (["app_not_restarted", "app_on_target", "app_not_moved_back", "app_link", "db_source", "container", "db_copy", "volume", "snapshot", "staging"] as const).map((k, i) => [k, i]),
);

function commandFor(item: RollbackRemainingItem): string {
  const n = item.name ?? "";
  if (!SAFE_NAME.test(n)) return "";
  switch (item.kind) {
    case "container":
      return `docker rm -f ${n}`;
    case "volume":
    case "snapshot":
      return `docker volume rm ${n}`;
    case "staging":
      return n.startsWith("/etc/tugra/app-moves/") && !n.includes("..") ? `rm -rf ${n}` : "";
    default:
      return "";
  }
}

/** Step-by-step instructions for the owner, generated from the leftovers: ordered, de-duplicated, one step per item. */
export function rollbackSteps(items: readonly RollbackRemainingItem[]): RollbackStep[] {
  const seen = new Set<string>();
  const steps: RollbackStep[] = [];
  for (const it of items) {
    const key = `${it.kind}|${it.server ?? ""}|${it.name ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const raw = it.name ?? "";
    steps.push({ code: it.kind, server: it.server ?? "", name: raw, command: commandFor(it) });
  }
  return steps.sort((a, b) => (ORDER.get(a.code) ?? 99) - (ORDER.get(b.code) ?? 99));
}

/** The view a move page shows for a move whose rollback did not finish. */
export interface RollbackReport {
  remaining: RollbackRemainingItem[];
  steps: RollbackStep[];
}

export function rollbackReport(items: readonly RollbackRemainingItem[]): RollbackReport | null {
  const remaining = items.filter((i) => ROLLBACK_REMAINING_KINDS.includes(i.kind));
  return remaining.length ? { remaining, steps: rollbackSteps(remaining) } : null;
}

/** A stored value (JSON column) back into a clean item list. */
export function parseRemaining(v: unknown): RollbackRemainingItem[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is RollbackRemainingItem => !!x && typeof x === "object" && (ROLLBACK_REMAINING_KINDS as readonly string[]).includes((x as { kind?: string }).kind ?? ""))
    .map((x) => ({ kind: x.kind, ...(typeof x.server === "string" ? { server: x.server } : {}), ...(typeof x.name === "string" ? { name: x.name } : {}) }));
}
