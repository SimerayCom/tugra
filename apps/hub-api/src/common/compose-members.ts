import { shq } from "../backups/destination";

const PROJECT = /^[a-z0-9][a-z0-9_-]*$/;
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** The compose project the hub stack runs under (docker-compose.yml `name: tugra`); overridable via env. */
export function hubComposeProject(): string {
  return process.env.COMPOSE_PROJECT_NAME || "tugra";
}

/**
 * The name of a short-lived container Tugra starts from an image it did not make (an app's, a database's). It must have one: Docker would invent a
 * name that says nothing about whose it is. The process and the time tell two runs apart, also when one was left behind by a script that was
 * killed; the ending keeps it clear of every name a stack gives.
 */
export const PROBE_NAME = "--name tugra_x-probe-$$-$(date +%s)-x";

/**
 * The command that lists the containers of a compose project, one ID per line, newest first (like `docker ps -q`, which it replaces).
 *
 * The compose labels alone do not say who a container belongs to: a container started with `docker run` has the labels of its IMAGE, so an app's
 * image can carry the project and service of another stack. Its NAME cannot be chosen that way. For the hub's own stack the name must be the one
 * compose gives that service (apps may not take a `tugra-` name). For an app's stack, which may name its containers itself, a `tugra_` name is
 * a member only when this project gives it: every other app, database, cluster task and probe has one.
 */
export function composeMembersCmd(project: string, o: { service?: string | null; all?: boolean } = {}): string {
  if (!PROJECT.test(project)) throw new Error("invalid compose project name");
  if (o.service && !SERVICE.test(o.service)) throw new Error("invalid compose service name");
  const filters = [`label=com.docker.compose.project=${project}`, ...(o.service ? [`label=com.docker.compose.service=${o.service}`] : [])];
  let rule: string;
  if (project === hubComposeProject()) {
    // `-` is compose's separator, `_` that of COMPOSE_COMPATIBILITY and compose v1; while compose recreates one, its old container has `<hash>_` in front
    const svc = o.service ? o.service.replace(/\./g, "[.]") : "[a-z0-9-]+";
    rule = `$2 ~ /^([0-9a-f]+_)?${project}[-_]${svc}[-_][0-9]+$/ || $2 ~ /^([0-9a-f]+_)?tugra-updater$/`;
  } else {
    rule = `$2 !~ /^tugra_/${project.startsWith("tugra_") ? ` || $2 ~ /^${project}[-_]/` : ""}`;
  }
  return `docker ps ${o.all ? "-a " : ""}${filters.map((f) => `--filter ${shq(f)}`).join(" ")} --format '{{.ID}} {{.Names}}' | awk '${rule} { print $1 }'`;
}
