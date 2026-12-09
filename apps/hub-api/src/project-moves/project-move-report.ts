import type { DbConsistencySummary, ProjectMoveCheck, ProjectMoveConsistency, ProjectMoveDnsStep, ProjectMovePitrResult, ProjectMoveJobsResult, ProjectMoveReport, ProjectMoveRolesResult } from "@tugra/shared";
import type { DbPost } from "./project-move-state";

/**
 * The verification report of a finished project move (lane H), pure. One check per fact the owner would otherwise have to go and look at.
 * `ok: false` on any check keeps the move from "completed": it ends FAILED and says which.
 */

export interface ReportApp {
  id: string;
  name: string;
  serverId: string;
  status: string;
  wasRunning: boolean;
  hostnames: string[];
}
export interface ReportDb {
  sourceId: string;
  name: string;
  configOnly: boolean;
  /** The copy (or, for a config-only move, the same row). */
  target: { status: string; serverId: string } | null;
  restoreOk: boolean;
  /** Every link the move removed from an app is back, on the copy. */
  relinked: boolean;
  /** The source database after the move (null when it is the same row). */
  source: { status: string } | null;
  setAside: boolean;
  /** What the copy got beyond its data (see DbPost); absent for a database that needed nothing. */
  post?: DbPost;
  /** The comparison of the restored copy with the source (see db-consistency-other.ts); absent for an engine it does not cover. */
  consistency?: { countsOk: boolean; schemaOk: boolean; usersOk: boolean; summary: DbConsistencySummary };
}

export interface ReportFacts {
  targetServerId: string;
  targetIp: string | null;
  apps: ReportApp[];
  dbs: ReportDb[];
  repointDns: boolean;
  retainDays: number;
  warnings: string[];
}

export function buildReport(f: ReportFacts): ProjectMoveReport {
  const checks: ProjectMoveCheck[] = [];
  const add = (code: ProjectMoveCheck["code"], itemRef: string, name: string, ok: boolean, consistency?: DbConsistencySummary) => checks.push({ code, itemRef, name, ok, ...(consistency ? { consistency } : {}) });

  for (const a of f.apps) add("app_running", a.id, a.name, a.serverId === f.targetServerId && (!a.wasRunning || a.status === "RUNNING"));
  for (const d of f.dbs) {
    // A database that was never deployed has nothing running to check: it only has to sit on the target.
    const up = d.target !== null && (d.configOnly ? d.target.status === "NEW" || d.target.status === "RUNNING" : d.target.status === "RUNNING");
    add("db_running", d.sourceId, d.name, d.target?.serverId === f.targetServerId && up);
    if (!d.configOnly) {
      add("db_restored", d.sourceId, d.name, d.restoreOk);
      // a Postgres copy was compared with its source after the restore (a mismatch stopped the move before this report was built)
      if (d.post?.consistency) add("db_consistent", d.sourceId, d.name, d.post.consistency.every((c) => c.state === "ok"));
      // rows (rows of tables, documents, keys), the schema and the accounts of the copy against the source: counts only, large tables labelled estimated
      if (d.consistency) {
        add("db_counts_match", d.sourceId, d.name, d.consistency.countsOk, d.consistency.summary);
        if (d.consistency.summary.schemaChecked) add("db_schema_match", d.sourceId, d.name, d.consistency.schemaOk, d.consistency.summary);
        if (d.consistency.summary.usersChecked) add("db_users_match", d.sourceId, d.name, d.consistency.usersOk, d.consistency.summary);
      }
      add("db_relinked", d.sourceId, d.name, d.relinked);
      add("source_stopped", d.sourceId, d.name, d.source?.status === "STOPPED");
      if (f.retainDays > 0) add("safety_copy_kept", d.sourceId, d.name, d.setAside && d.source !== null);
    }
  }

  const seen = new Set<string>();
  const dns: ProjectMoveDnsStep[] = [];
  for (const a of f.apps) {
    for (const h of a.hostnames) {
      const host = h.trim().toLowerCase();
      if (!host || seen.has(host)) continue;
      seen.add(host);
      dns.push({ hostname: host, targetIp: f.targetIp, repointed: f.repointDns });
    }
  }
  const pitr: ProjectMovePitrResult[] = f.dbs.flatMap((d) => {
    const p = d.post?.pitr;
    return p ? [{ itemRef: d.sourceId, name: d.name, state: p.state, baseBackup: p.baseBackup ?? "skipped", baseSchedule: p.baseSchedule ?? "none", ...(p.reason ? { reason: p.reason } : {}), ...(p.detail ? { detail: p.detail } : {}) }] : [];
  });
  const consistency: ProjectMoveConsistency[] = f.dbs.flatMap((d) => (d.post?.consistency ? [{ itemRef: d.sourceId, name: d.name, databases: d.post.consistency }] : []));
  const roles: ProjectMoveRolesResult[] = f.dbs.flatMap((d) => (d.post?.roles ? [{ itemRef: d.sourceId, name: d.name, ...d.post.roles }] : []));
  const jobs: ProjectMoveJobsResult[] = f.dbs.flatMap((d) => (d.post?.jobsHandOver ? [{ itemRef: d.sourceId, name: d.name, state: d.post.jobsHandOver.moved ? ("moved" as const) : ("kept_on_source" as const), reasons: d.post.jobsHandOver.reasons }] : []));
  return { checks, dns, warnings: f.warnings, ...(jobs.length ? { jobs } : {}), ...(pitr.length ? { pitr } : {}), ...(consistency.length ? { consistency } : {}), ...(roles.length ? { roles } : {}) };
}

export const reportOk = (r: ProjectMoveReport): boolean => r.checks.every((c) => c.ok);
