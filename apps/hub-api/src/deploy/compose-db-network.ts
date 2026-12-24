import { composeMembersCmd } from "../common/compose-members";
import { DB_NET } from "../databases/database-script";

/**
 * A compose app that is linked to a managed database (`dbNetwork`) reaches it over the node-local managed-DB network. The PLATFORM joins
 * the stack's containers to that network after `up`; a tenant compose never names it (the `tugra-` prefix is reserved: see reserved-names.ts,
 * compose-safety.ts), and it never lists the network in an override either.
 *
 * Why `docker network connect` after `up` and not an override `networks:` entry: Compose gives every service its SERVICE NAME as a DNS
 * alias on each network it declares, so a service called `redis` or `api` on the shared managed-DB network would answer to that name next to
 * other apps' aliases there. A connect made by Docker carries only the container's own (project-prefixed, unique) name and short id. Nothing a
 * tenant writes becomes a name on the shared network.
 *
 * Every deploy re-attaches (a recreated container has lost it); an attachment that already exists is no error; any other failure stops the
 * deploy (an app that was asked to reach its database and cannot is never reported as deployed). One-off `compose run` containers (hooks)
 * are not attached: they are not the app.
 */
export function composeDbNetworkSteps(app: { dbNetwork?: boolean | null }, project: string): string[] {
  if (!app.dbNetwork) return [];
  return [
    `docker network create ${DB_NET} 2>/dev/null || true`,
    // the list is read FIRST: a failure inside `for c in $(...)` is swallowed (the loop just sees nothing), and a deploy must not pass over it
    `ids=$(${composeMembersCmd(project, { all: true, strict: true, flags: "--filter label=com.docker.compose.oneoff=False" })}) || { echo "TUGRA: could not list the stack's containers to attach them to ${DB_NET}" >&2; exit 1; }`,
    `for c in $ids; do`,
    `  out=$(docker network connect ${DB_NET} "$c" 2>&1) || case "$out" in *"already exists"*) ;; *) echo "TUGRA: could not attach a service container to ${DB_NET}: $out" >&2; exit 1;; esac`,
    "done",
  ];
}
