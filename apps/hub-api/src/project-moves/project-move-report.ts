import type { MoveDomainsReport, ProjectMoveCheck, ProjectMoveDnsStep, ProjectMoveReport } from "@tugra/shared";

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
  /** What the app's own move recorded for each name (DNS, certificate, page by address); absent for a move that predates it. */
  domains?: MoveDomainsReport | null;
  /** The app's generated host: it follows the server by itself and is not a DNS step. */
  magicHost?: string | null;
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
  const add = (code: ProjectMoveCheck["code"], itemRef: string, name: string, ok: boolean) => checks.push({ code, itemRef, name, ok });

  for (const a of f.apps) add("app_running", a.id, a.name, a.serverId === f.targetServerId && (!a.wasRunning || a.status === "RUNNING"));
  for (const d of f.dbs) {
    // A database that was never deployed has nothing running to check: it only has to sit on the target.
    const up = d.target !== null && (d.configOnly ? d.target.status === "NEW" || d.target.status === "RUNNING" : d.target.status === "RUNNING");
    add("db_running", d.sourceId, d.name, d.target?.serverId === f.targetServerId && up);
    if (!d.configOnly) {
      add("db_restored", d.sourceId, d.name, d.restoreOk);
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
      if (!host || seen.has(host) || host === (a.magicHost ?? "").toLowerCase()) continue;
      seen.add(host);
      const d = a.domains?.domains.find((x) => x.hostname === host);
      // "repointed" is what was proven (the provider read again, or the name already answering with the new address), never what was asked for
      const proven = d?.dns?.outcome === "repointed" || d?.dns?.outcome === "already_target";
      dns.push({
        hostname: host,
        targetIp: f.targetIp,
        repointed: proven,
        ...(d?.dns ? { outcome: d.dns.outcome, ...(d.dns.reason ? { reason: d.dns.reason } : {}), records: d.dns.records } : {}),
        ...(d?.early ? { early: true } : {}),
        ...(d?.temp ? { temp: d.temp } : {}),
        ...(d?.cert ? { cert: d.cert } : {}),
      });
      // a repoint the owner asked for that failed is open work for the owner, shown with the DNS list: the workloads and the data are on the new
      // server, so the move completes, flagged as action required (never a quiet line, and never FAILED, which would hide the list)
      if (f.repointDns && d?.dns?.outcome === "failed") checks.push({ code: "dns_repointed", itemRef: a.id, name: host, ok: false, advisory: true });
    }
  }
  // the plain "Now repoint DNS" list (manual, with records) is the normal finish; open work is what automation or the list cannot settle, and a
  // name with no recorded outcome at all (nothing proves what happened to it) is open work too
  const needsAction = (s: ProjectMoveDnsStep) => s.outcome === undefined || s.outcome === "failed" || s.outcome === "review" || s.outcome === "points_at_target";
  const actionRequired = dns.some(needsAction) || checks.some((c) => !c.ok && c.advisory);
  return { checks, dns, warnings: f.warnings, ...(actionRequired ? { actionRequired: true } : {}) };
}

/** The move's own facts hold. Advisory checks (DNS the owner has to finish) are open work, not a failed move. */
export const reportOk = (r: ProjectMoveReport): boolean => r.checks.every((c) => c.ok || c.advisory);

/**
 * The report with the part that keeps changing after the move finished (the certificate of each name) taken fresh from the app moves, and,
 * for a move that ended badly, the names that point at the new server and must go back. After the owner's undo the names come from the
 * REVERSE moves (the undo's own app moves), marked as reverse: the records then point the name back at the old server.
 */
export function overlayDomains(report: ProjectMoveReport | null, children: Array<MoveDomainsReport | null>, targetIp: string | null, reverse: Array<MoveDomainsReport | null> = [], undone = false): ProjectMoveReport | null {
  const live = new Map(children.flatMap((c) => c?.domains ?? []).map((d) => [d.hostname, d]));
  const back = new Map(reverse.flatMap((c) => c?.domains ?? []).filter((d) => d.dns).map((d) => [d.hostname, d]));
  const dns: ProjectMoveDnsStep[] = (report?.dns ?? []).filter((s) => !back.has(s.hostname)).map((s) => {
    // after an undo a forward row says nothing about where the name points now: with no reverse result for it, it is open work, never "done"
    if (undone) return { hostname: s.hostname, targetIp: null, repointed: false, direction: "reverse" as const, outcome: "review" as const, reason: "unverified" as const, records: [] };
    const d = live.get(s.hostname);
    return d?.cert ? { ...s, cert: d.cert } : s;
  });
  const have = new Set(dns.map((s) => s.hostname));
  // names only a rollback knows about: still pointing at the new server, or pointed back
  for (const d of live.values()) {
    if (have.has(d.hostname) || back.has(d.hostname) || !d.dns || (d.dns.outcome !== "points_at_target" && d.dns.outcome !== "repointed_back" && !(d.early && d.dns.outcome !== "already_target"))) continue;
    dns.push({ hostname: d.hostname, targetIp, repointed: false, outcome: d.dns.outcome, ...(d.dns.reason ? { reason: d.dns.reason } : {}), records: d.dns.records, ...(d.dns.observed?.length ? { observed: d.dns.observed } : {}), ...(d.dns.direction ? { direction: d.dns.direction } : {}), ...(d.early ? { early: true } : {}) });
  }
  // after an undo: the instructions are the reverse moves' own, and say which way they point
  for (const d of back.values()) {
    const first = d.dns!.records.find((r) => r.newValue !== null)?.newValue ?? null;
    const proven = d.dns!.outcome === "repointed" || d.dns!.outcome === "already_target" || d.dns!.outcome === "repointed_back";
    dns.push({ hostname: d.hostname, targetIp: first, repointed: proven, direction: "reverse", outcome: d.dns!.outcome, ...(d.dns!.reason ? { reason: d.dns!.reason } : {}), records: d.dns!.records, ...(d.dns!.observed?.length ? { observed: d.dns!.observed } : {}), ...(d.temp ? { temp: d.temp } : {}), ...(d.cert ? { cert: d.cert } : {}) });
  }
  if (!report && dns.length === 0) return null;
  const needs = dns.some((s) => s.outcome === undefined || s.outcome === "failed" || s.outcome === "review" || s.outcome === "points_at_target");
  const stale = report?.checks.some((c) => !c.ok && c.advisory) && !undone;
  return { checks: undone ? (report?.checks ?? []).filter((c) => c.code !== "dns_repointed") : (report?.checks ?? []), dns, warnings: report?.warnings ?? [], ...(needs || stale ? { actionRequired: true } : {}) };
}
