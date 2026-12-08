import type { ProjectMoveConsistencyDb, ProjectMoveFailureCode } from "@tugra/shared";
import type { ProjectMoveConsistency } from "@tugra/shared";
import { scrubRunOutput } from "../backups/backup-script";
import type { DbSpec } from "../databases/database-script";
import { compareClusters, databasesNeedingDetail } from "./db-consistency";
import { parseInspect, pgInspectLines } from "./pg-inspect-script";

/** A step of a database copy that ended the move, with the words that say why (scrubbed, one line). */
export class DbMoveFailure extends Error {
  constructor(
    readonly code: ProjectMoveFailureCode,
    readonly detail: string,
    /** The comparison made so far, shown in the report of the move that stopped. */
    readonly consistency?: ProjectMoveConsistency,
  ) {
    super(code);
  }
}

/** Counting a big cluster's tables takes as long as reading them; this only stops a script that never answers. */
const INSPECT_TIMEOUT_MS = 6 * 3_600_000;

export interface RunDeps {
  agentWs: { sendCommand(serverId: string, command: string, capability: "database", timeoutMs: number): Promise<{ exitCode: number; output: string }> };
}
export interface ClusterSide {
  serverId: string;
  spec: DbSpec;
}

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(-300);

/**
 * Read both clusters and compare them, database by database. A cluster that cannot be read stops the move (a copy that cannot be shown to hold
 * the data is not a copy to cut over to); a mismatch is returned for the caller to act on. Tables are read a second time, with their counts
 * listed, only for the databases whose exact counts differ.
 */
export async function checkClusterConsistency(d: RunDeps, source: ClusterSide, copy: ClusterSide, opts: { exactBelow?: number } = {}): Promise<ProjectMoveConsistencyDb[]> {
  const read = async (side: ClusterSide, detail: boolean): Promise<Record<string, ReturnType<typeof parseInspect>[string]>> => {
    const r = await d.agentWs.sendCommand(side.serverId, pgInspectLines(side.spec, { detail, exactBelow: opts.exactBelow }).join("\n"), "database", INSPECT_TIMEOUT_MS);
    if (r.exitCode !== 0) throw new DbMoveFailure("db_consistency_failed", `the databases could not be read: ${oneLine(scrubRunOutput(r.output, [side.spec.credentials.password]))}`);
    return parseInspect(r.output);
  };
  let [s, c] = await Promise.all([read(source, false), read(copy, false)]);
  if (Object.keys(s).length === 0) throw new DbMoveFailure("db_consistency_failed", "the source reported no database to compare");
  let detail = false;
  if (databasesNeedingDetail(s, c).length > 0) {
    [s, c] = await Promise.all([read(source, true), read(copy, true)]);
    detail = true;
  }
  return compareClusters(s, c, detail);
}
