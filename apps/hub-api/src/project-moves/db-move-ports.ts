import type { Plan, PlanBlocker } from "./project-move-plan";

/**
 * A database that publishes a host port (so a tool outside can reach it) keeps that port on the new server, or the owner says what to do
 * instead. The port is never changed or dropped silently: with a conflict on the target the move does not start until the owner chose a
 * different port or internal-only for that database (pure: the facts come in, the verdicts go out).
 */

export type DbPortChoice = { mode: "keep" } | { mode: "internal" } | { mode: "port"; port: number };

/** What the preview says about one published port. */
export interface DbPortInfo {
  databaseId: string;
  name: string;
  /** The port the database publishes on the old server. */
  port: number;
  /** That port is taken on the new server (by another database, an app, or a process listening there). */
  conflict: boolean;
  /** A free port on the new server the owner may pick instead; null when none is free in the range. */
  suggestedPort: number | null;
  /** What the owner chose (absent = keep the same port). */
  choice: DbPortChoice["mode"];
  /** The port the copy will publish: null = internal only. */
  final: number | null;
}

export interface PortFacts {
  dbs: Array<{ id: string; name: string; hostPort: number | null }>;
  /** Host ports the target has taken: other databases', apps' published ports, and every port something listens on there. */
  taken: ReadonlySet<number>;
  /** Host ports the project's own apps publish: they land on the target together with the databases. */
  appPorts: ReadonlySet<number>;
  choices: Record<string, DbPortChoice | undefined>;
  range: { min: number; max: number };
}

export interface PortVerdict {
  infos: DbPortInfo[];
  blockers: PlanBlocker[];
  warnings: Plan["warnings"];
}

const validPort = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65535;

function firstFree(used: ReadonlySet<number>, range: { min: number; max: number }): number | null {
  for (let p = range.min; p <= range.max; p++) if (!used.has(p)) return p;
  return null;
}

export function judgePorts(f: PortFacts): PortVerdict {
  const infos: DbPortInfo[] = [];
  const blockers: PlanBlocker[] = [];
  const warnings: Plan["warnings"] = [];
  // ports the copies will hold on the target, so two databases never pick the same one
  const claimed = new Set<number>(f.appPorts);
  const blocked = (name: string, port: number, code: "db_port_conflict" | "db_port_invalid") => blockers.push({ code, ref: name, codes: [String(port)] });

  // databases that keep their port first: a chosen new port may not take it
  for (const d of f.dbs) {
    if (d.hostPort === null || !validPort(d.hostPort)) continue;
    const c = f.choices[d.id];
    if (!c || c.mode === "keep") claimed.add(d.hostPort);
  }
  for (const d of f.dbs) {
    if (d.hostPort === null || !validPort(d.hostPort)) continue;
    const c = f.choices[d.id] ?? { mode: "keep" as const };
    const conflict = f.taken.has(d.hostPort) || f.appPorts.has(d.hostPort);
    const suggestedPort = firstFree(new Set([...f.taken, ...claimed]), f.range);
    const info: DbPortInfo = { databaseId: d.id, name: d.name, port: d.hostPort, conflict, suggestedPort, choice: c.mode, final: d.hostPort };
    if (c.mode === "internal") {
      info.final = null;
      warnings.push({ code: "db_port_internal", ref: d.name });
    } else if (c.mode === "port") {
      if (!validPort(c.port) || f.taken.has(c.port) || claimed.has(c.port)) {
        blocked(d.name, c.port, "db_port_invalid");
        info.final = d.hostPort;
      } else {
        claimed.add(c.port);
        info.final = c.port;
        warnings.push({ code: "db_port_changed", ref: d.name });
      }
    } else if (conflict) {
      blocked(d.name, d.hostPort, "db_port_conflict");
    } else {
      warnings.push({ code: "db_port_kept", ref: d.name });
    }
    infos.push(info);
  }
  return { infos, blockers, warnings };
}
