/**
 * Who else on the box uses a database this move takes over. A Coolify database answers on the box by its uuid (its container name on
 * Coolify's network). An in-place move stops that container at the switch, and Tugra's database answers to the uuid on Tugra's own network
 * only, so anything NOT in the move that reaches it by that name (an app of another team, a stack left out of the move, a hand-run
 * container) loses its database at the switch. PREFLIGHT names each of them, so the owner moves it too or points it at the new name first.
 *
 * The read runs inside the agent with the docker client: per running container, its variables and command are matched against the uuids,
 * and only the container's name and the uuid it mentions are printed. No value is printed, sent or kept. Pure helpers plus the script.
 */
import type { GateCheck } from "../../../core/dto";

export const CONSUMER_MARK = "TUGRA_DBUSER";
export const CONSUMER_DONE = "TUGRA_DBUSER_DONE";
/** A Coolify uuid, and the only thing that is put in the script: letters, digits, '-' and '_'. */
const UUID_RE = /^[A-Za-z0-9_-]{4,64}$/;
/** Coolify's own containers: they reach the database through Coolify itself, and leave with it. */
const CONTROL_PLANE = ["coolify", "coolify-db", "coolify-redis", "coolify-realtime", "coolify-proxy", "coolify-sentinel"];

export interface OutsideConsumer {
  /** The container's name (what `docker ps` shows). */
  container: string;
  /** The uuids of the moved databases it names. */
  databases: string[];
}

/**
 * The read-only script. `dbUuids` are the moved databases; `movedUuids` every resource of the move (its own containers carry those uuids in
 * their names and are not outside users). Tugra's containers are skipped by their label. Prints one line per (container, database) and a
 * final marker, so a cut answer is never read as "nobody uses it".
 */
export function outsideConsumersScript(dbUuids: readonly string[], movedUuids: readonly string[]): string {
  const dbs = [...new Set(dbUuids.filter((u) => UUID_RE.test(u)))];
  const moved = [...new Set([...movedUuids, ...dbs].filter((u) => UUID_RE.test(u)))];
  if (!dbs.length) return `echo ${CONSUMER_DONE}`;
  return [
    "command -v docker >/dev/null 2>&1 || exit 0",
    `DBS='${dbs.join(" ")}'`,
    `MOVED='${moved.join(" ")}'`,
    `CP=' ${CONTROL_PLANE.join(" ")} '`,
    "docker ps --format '{{.Names}}' | while IFS= read -r c; do",
    '  [ -n "$c" ] || continue',
    '  case "$CP" in *" $c "*) continue ;; esac',
    "  own=0; for u in $MOVED; do case \"$c\" in *\"$u\"*) own=1; break ;; esac; done",
    '  [ "$own" = 1 ] && continue',
    `  [ "$(docker inspect --format '{{index .Config.Labels "tugra.managed"}}' "$c" 2>/dev/null)" = "true" ] && continue`,
    // the variables and the command, held in the shell only and matched there: only the uuid that matched is printed, never the text
    "  t=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}{{range .Config.Cmd}}{{println .}}{{end}}{{range .Config.Entrypoint}}{{println .}}{{end}}' \"$c\" 2>/dev/null) || continue",
    `  for u in $DBS; do case "$t" in *"$u"*) echo "${CONSUMER_MARK} $c $u" ;; esac; done`,
    "  t=",
    "done",
    `echo ${CONSUMER_DONE}`,
    "exit 0",
  ].join("\n");
}

/** The agent's answer, per container. `null` when the answer is cut or missing (the read could not be made): unknown, never "nobody". */
export function parseOutsideConsumers(output: string, dbUuids: readonly string[]): OutsideConsumer[] | null {
  if (!output.split("\n").some((l) => l.trim() === CONSUMER_DONE)) return null;
  const known = new Set(dbUuids);
  const by = new Map<string, Set<string>>();
  for (const line of output.split("\n")) {
    const m = new RegExp(`^${CONSUMER_MARK} ([A-Za-z0-9][A-Za-z0-9_.-]{0,127}) ([A-Za-z0-9_-]{4,64})$`).exec(line.trim());
    if (!m || !known.has(m[2])) continue;
    by.set(m[1], new Set([...(by.get(m[1]) ?? []), m[2]]));
  }
  return [...by.entries()].map(([container, set]) => ({ container, databases: [...set].sort() })).sort((a, b) => (a.container < b.container ? -1 : a.container > b.container ? 1 : 0));
}

/**
 * One line per outside user (fail, the owner can accept it), or one line that says the check could not be made (unknown, also acceptable
 * by the owner). `dbNames` maps a moved database's uuid to its name. Names only.
 */
export function outsideConsumerChecks(found: OutsideConsumer[] | null | undefined, dbNames: ReadonlyMap<string, string>): GateCheck[] {
  if (found === undefined) return [];
  if (found === null) return [{ id: "preflight.db-users", status: "unknown", code: "preflight.db-users-unreadable", ackable: true, evidence: "hub-verified" }];
  if (!found.length) return [{ id: "preflight.db-users", status: "pass", code: "preflight.db-users-none", params: { count: dbNames.size }, evidence: "hub-verified" }];
  return found.map((f) => ({
    id: `preflight.db-users.${f.container}`,
    subject: f.container,
    status: "fail" as const,
    code: "preflight.db-user-outside",
    params: { container: f.container, databases: f.databases.map((u) => dbNames.get(u) ?? u).join(", ") },
    ackable: true,
    evidence: "hub-verified" as const,
  }));
}
