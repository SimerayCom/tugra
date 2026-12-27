import type { FleetAppRow, FleetServerRow } from "../client";

/** The hub takes at most this many servers in one job. */
const MAX_SERVERS = 100;
export const APP_STATUSES = ["NEW", "RUNNING", "STOPPED", "FAILED"];

export interface LeftOut {
  name: string;
  why: string;
}

/** For an option that narrows a choice: an empty value (a variable that was never set) must not widen it to everything. */
export const filled = (option: string) => (v: string): string => {
  if (v.trim() === "") throw new Error(`${option} is empty`);
  return v;
};

/** One row by its id, or by its name when only one row has that name. */
export function find<T extends { id: string; name: string }>(rows: T[], ref: string, what: string): T {
  const byId = rows.find((r) => r.id === ref);
  if (byId) return byId;
  const named = rows.filter((r) => r.name === ref);
  if (named.length === 1) return named[0];
  if (named.length > 1) throw new Error(`${named.length} ${what}s are called ${JSON.stringify(ref)}; use an id: ${named.map((r) => r.id).join(", ")}`);
  throw new Error(`there is no ${what} with the id or name ${JSON.stringify(ref)} among those you can see`);
}

/**
 * The servers a command works on: the ones named, or with `--all` every one it can work on. What `--all` leaves out is told with the reason.
 * `touches`: the command changes something, so a server protected from fleet-wide operations sits it out, "unless-alone" when it is the only
 * one named, "never-protected" also then (the hub leaves it out of these jobs whatever is asked).
 */
export function pickServers(rows: FleetServerRow[], refs: string[], opts: { all?: boolean; team?: string; touches?: "unless-alone" | "never-protected" }): { picked: FleetServerRow[]; left: LeftOut[] } {
  if (refs.length > 0 && opts.all) throw new Error("name the servers or pass --all, not both");
  if (refs.length === 0 && !opts.all) throw new Error("name the servers (id or name), or pass --all");
  const mine = opts.team ? rows.filter((s) => s.teamId === opts.team) : rows;
  const wanted = opts.all ? mine : [...new Set(refs.map((r) => find(mine, r, "server")))];
  const left: LeftOut[] = [];
  const picked = wanted.filter((s) => {
    const why =
      opts.touches && s.bulkProtected && (opts.all || wanted.length > 1 || opts.touches === "never-protected")
        ? "protected from fleet-wide operations"
        : !opts.all
          ? null
          : s.canOps === false
            ? "you may not operate it"
            : s.status !== "ONLINE"
              ? s.status.toLowerCase()
              : null;
    if (why) left.push({ name: s.name, why });
    return !why;
  });
  if (picked.length === 0) throw new Error(`there is no server to work on${left.length ? `; left out: ${left.map((l) => `${l.name} (${l.why})`).join(", ")}` : ""}`);
  if (picked.length > MAX_SERVERS) throw new Error(`${picked.length} servers are too many for one run (${MAX_SERVERS} at most): choose a team with --team, or name them`);
  return { picked, left };
}

/**
 * What the last update check says about a reboot. The hub keeps that answer until the next check, also over a reboot, so a server that
 * started after it no longer needs one. A later check that failed leaves an old answer behind: not known.
 */
export function rebootDue(s: FleetServerRow, now = Date.now()): "due" | "rebooted since" | "not known" | "no" {
  const p = s.patchCheck;
  if (!p || p.error || p.reboot === null) return "not known";
  if (!p.reboot) return "no";
  return s.uptimeSeconds != null && now - s.uptimeSeconds * 1000 > Date.parse(p.checkedAt) ? "rebooted since" : "due";
}

/** The servers that need a reboot, and those whose old answer says so but no longer counts. */
export function pickDue(rows: FleetServerRow[], team?: string, now?: number): { due: FleetServerRow[]; left: LeftOut[] } {
  const said = rows.filter((s) => s.patchCheck?.reboot && (!team || s.teamId === team)).map((s) => ({ s, state: rebootDue(s, now) }));
  return {
    due: said.filter((x) => x.state === "due").map((x) => x.s),
    left: said.filter((x) => x.state !== "due").map((x) => ({ name: x.s.name, why: x.state === "not known" ? "its last update check failed" : "rebooted since the last check" })),
  };
}

export interface AppFilter {
  server?: string;
  cluster?: string;
  status?: string;
  tag?: string;
  team?: string;
  search?: string;
}

export function filterApps(apps: FleetAppRow[], servers: FleetServerRow[], f: AppFilter): FleetAppRow[] {
  const status = f.status?.toUpperCase();
  if (status && !APP_STATUSES.includes(status)) throw new Error(`--status must be one of ${APP_STATUSES.join(", ").toLowerCase()}`);
  // without a list of servers (a token that may not read it) the id is taken as given
  const serverId = f.server && servers.length ? find(servers, f.server, "server").id : f.server;
  // a token for one project is not told which cluster an app is in
  if (f.cluster && apps.length && apps.every((a) => a.clusterId === undefined)) throw new Error("this token does not show which cluster an app is in, so --cluster cannot be used with it");
  const tag = f.tag?.trim().toLowerCase();
  const q = f.search?.toLowerCase();
  return apps.filter(
    (a) =>
      (!serverId || a.serverId === serverId) &&
      (!f.cluster || a.clusterId === f.cluster) &&
      (!status || a.status === status) &&
      (tag === undefined || (a.tags ?? []).includes(tag)) &&
      (!f.team || a.teamId === f.team) &&
      (!q || a.name.toLowerCase().includes(q) || !!a.domain?.toLowerCase().includes(q)),
  );
}

/**
 * The apps a command works on: the ones named, in that order, or the ones a filter finds. Every app only with `--all`. Those on a server that
 * is protected from fleet-wide operations are left out, unless the app or that server was named.
 */
export function pickApps(apps: FleetAppRow[], servers: FleetServerRow[], refs: string[], f: AppFilter & { all?: boolean }): { picked: FleetAppRow[]; left: LeftOut[] } {
  const { all, ...filter } = f;
  const filtered = Object.values(filter).some((v) => v !== undefined);
  if (refs.length > 0 && (all || filtered)) throw new Error("name the apps or choose them with --all and filters, not both");
  if (refs.length > 0) return { picked: [...new Set(refs.map((r) => find(apps, r, "app")))], left: [] };
  if (!all && !filtered) throw new Error("name the apps (id or name), choose them with a filter such as --server or --tag, or pass --all");
  const found = filterApps(apps, servers, filter);
  if (found.length === 0) throw new Error("no app matches");
  const shielded = new Set(filter.server ? [] : servers.filter((s) => s.bulkProtected).map((s) => s.id));
  const picked = found.filter((a) => !shielded.has(a.serverId));
  const left = found.filter((a) => shielded.has(a.serverId)).map((a) => ({ name: a.name, why: "its server is protected from fleet-wide operations" }));
  if (picked.length === 0) throw new Error(`every app that matches is on a server protected from fleet-wide operations; name the app or its server: ${left.map((l) => l.name).join(", ")}`);
  return { picked, left };
}
