function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

export const NET_GRANT_LABEL = "tugra.net.grant";
export const NET_MANAGED_LABEL = "tugra.managed=true";

export interface NetworkGrantRef {
  id: string;
  /** Claimed for an app that already used the name before grants: its unlabeled (but tugra.managed) Docker network is accepted. */
  legacy: boolean;
  /**
   * A legacy network another tool made (no labels at all), tied to this project by Tugra's own takeover or import record
   * (see applications/adopted-networks.ts): `members` are the container-name patterns of this project's apps and databases.
   */
  /** Who may be on a LEGACY network: this project's containers (see applications/adopted-networks.ts). Absent for an admin-excused grant. */
  members?: { apps: string[]; composeApps: string[]; dbs: string[] };
  /** A network another tool made (no labels): tied to this project by Tugra's own takeover record. */
  adopted?: { record: string };
}

const ID = /^[a-z0-9]{20,32}$/;

/** The member check again, right before a container joins the network (the network step ran earlier in the script): another
 *  project's container that joined in between stops the attach. */
export function adoptedRecheck(name: string): string {
  return `{ ${adoptedCheckName(name)} || { echo "TUGRA: the Docker network ${name.replace(/["$`\\]/g, "")} changed before the attach (a container of another project or team, or unreadable), so it was not attached"; false; }; }`;
}

/** A shell-safe function name for the member check of one network. */
export function adoptedCheckName(name: string): string {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `tugra_adopted_members_${h.toString(16)}`;
}

/**
 * Shell function: every container on network `name` is this project's, by what Docker says about it - a compose member has the name Tugra
 * gives that app's services (`tugra_<id>-...`) AND carries THIS project's compose project label and the working directory Tugra gave it
 * (an image can bake labels in, but a docker-run container is always named `tugra_<its own id>`, and names are unique per host); a
 * docker-run member has an exact Tugra name of this project and no compose label at all (Compose always sets one). Returns 0 (only this project), 1 (another project's or team's container is on it) or 2 (unreadable).
 */
export function adoptedMembersFunction(name: string, adopted: NonNullable<NetworkGrantRef["members"]>): string {
  for (const id of [...adopted.apps, ...adopted.composeApps, ...adopted.dbs]) if (!ID.test(id)) throw new Error(`invalid id: ${JSON.stringify(id)}`);
  const pats = [
    ...adopted.apps.flatMap((id) => [`'/tugra_${id}||'`, `'/tugra_${id}__'*'||'`]),
    ...adopted.dbs.map((id) => `'/tugra_db_${id}||'`),
    ...adopted.composeApps.map((id) => `'/tugra_${id}-'*'|tugra_${id}|/etc/tugra/compose/${id}'`),
  ];
  const arms = pats.length ? `${pats.join("|")}) ;;` : "";
  return [
    `${adoptedCheckName(name)}() {`,
    `  TUGRA_IDS=$(docker network inspect -f '{{range $k,$v := .Containers}}{{$k}} {{end}}' ${shq(name)} 2>/dev/null) || return 2`,
    `  for TUGRA_I in $TUGRA_IDS; do`,
    `    TUGRA_L=$(docker inspect -f '{{.Name}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$TUGRA_I" 2>/dev/null) || return 2`,
    `    case "$TUGRA_L" in ${arms} *) return 1 ;; esac`,
    `  done`,
    `  return 0`,
    `}`,
  ].join("\n");
}

/**
 * The `'|'` arm (no tugra labels) for a legacy grant: accepted only with Tugra's takeover record for this project, a network with no labels
 * at all, the app's own running container on it, and nothing but this project's containers on it. Refusals say which condition failed,
 * never whose container it is.
 */
function adoptedCase(name: string, n: string, label: string, grant: NetworkGrantRef, held: string | null): string {
  if (!grant.adopted || !grant.members || !held) {
    return `echo "TUGRA: the Docker network ${label} was made outside Tugra and no Tugra takeover record ties it to this project, so it was not attached"; exit 1`;
  }
  const record = grant.adopted.record.replace(/[^A-Za-z0-9 :._-]/g, "");
  const fn = adoptedCheckName(name);
  return [
    `[ "$(docker network inspect -f '{{json .Labels}}' ${n} 2>/dev/null)" = "{}" ] || { echo "TUGRA: the Docker network ${label} carries labels of another tool, so it was not attached"; exit 1; }`,
    // inside an \`if\`: under \`set -e\` a bare call that returns non-zero would end the script before it says why
    `if ${fn}; then TUGRA_RC=0; else TUGRA_RC=$?; fi`,
    `if [ "$TUGRA_RC" = 1 ]; then echo "TUGRA: the Docker network ${label} also holds a container of another project or team, so it was not attached"; exit 1; fi`,
    `if [ "$TUGRA_RC" != 0 ]; then echo "TUGRA: the members of the Docker network ${label} could not be read, so it was not attached"; exit 1; fi`,
    `if ${held}; then echo "TUGRA: the network ${label} was made by Coolify for this project (${record}) and this app's running container is already on it, so it stays attached (legacy)"; else echo "TUGRA: the Docker network ${label} was made outside Tugra and this app's running container is not on it, so it was not attached"; exit 1; fi`,
  ].join("; ");
}

/** Whose current use of a network proves an app was on it before grants: the app's own container, or the running containers of its compose project. */
export interface NetworkHolder {
  container?: string;
  composeProject?: string;
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Shell condition: a running container of the holder is attached to network `n` (already quoted). False when there is no holder. */
function heldBy(n: string, holder: NetworkHolder | undefined): string | null {
  if (holder?.container !== undefined) {
    if (!SAFE_NAME.test(holder.container)) throw new Error(`invalid container name: ${JSON.stringify(holder.container)}`);
    // running, and this network among the ones it is attached to
    return `{ TUGRA_HELD=$(docker inspect -f '{{.State.Running}}|{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' ${shq(holder.container)} 2>/dev/null) && case "$TUGRA_HELD" in "true|"*) printf '%s' "\${TUGRA_HELD#true|}" | tr ' ' '\\n' | grep -qxF -- ${n} ;; *) false ;; esac; }`;
  }
  if (holder?.composeProject !== undefined) {
    if (!SAFE_NAME.test(holder.composeProject)) throw new Error(`invalid compose project: ${JSON.stringify(holder.composeProject)}`);
    // `docker ps` lists running containers only
    return `{ for TUGRA_C in $(docker ps -q --filter ${shq(`label=com.docker.compose.project=${holder.composeProject}`)} 2>/dev/null); do docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$TUGRA_C" 2>/dev/null; done | tr ' ' '\\n' | grep -qxF -- ${n}; }`;
  }
  return null;
}

/**
 * Shell lines that make a granted network exist and PROVE it is the grant's before anything attaches to it. The Docker network
 * is created with the grant id as a label; an existing network is used only when it carries that label (or, for a legacy grant,
 * the old `tugra.managed=true` label alone). A network of the same name that belongs to anything else - another team's, one an
 * operator made by hand - stops the deploy before any container joins it.
 *
 * One more case for a LEGACY grant (10 Dec 2026): a network another tool made, with no labels at all (an app taken over from Coolify
 * still joins the network Coolify created), is accepted only when the app's OWN running container (or a running container of its
 * compose project) is attached to it right now - the proof that this app used it before grants existed. Nothing else is accepted.
 */
export function networkGrantSteps(name: string, grant: NetworkGrantRef, holder?: NetworkHolder): string[] {
  const n = shq(name);
  const label = name.replace(/["$`\\]/g, "");
  const fmt = `'{{index .Labels "${NET_GRANT_LABEL}"}}|{{index .Labels "tugra.managed"}}'`;
  const refuse = `echo "TUGRA: the Docker network ${label} on this server is not this project's granted network, so it was not attached"; exit 1`;
  const held = grant.legacy && grant.adopted && grant.members ? heldBy(n, holder) : null;
  return [
    ...(grant.legacy && grant.members ? [adoptedMembersFunction(name, grant.members)] : []),
    `docker network inspect -f ${fmt} ${n} >/dev/null 2>&1 || docker network create --label ${NET_MANAGED_LABEL} --label ${NET_GRANT_LABEL}=${grant.id} ${n} >/dev/null 2>&1 || true`,
    `TUGRA_NG=$(docker network inspect -f ${fmt} ${n} 2>/dev/null) || { echo "TUGRA: the Docker network ${label} does not exist and could not be created"; exit 1; }`,
    `case "$TUGRA_NG" in`,
    `  ${shq(`${grant.id}|`)}*) ;;`,
    ...(grant.legacy
      ? [
          grant.members
            ? // a network Tugra made before grants: kept only while nothing of another project or team is on it
              `  '|true') if ${adoptedCheckName(name)}; then echo "TUGRA: the network ${label} predates grants (legacy): it keeps working until it is recreated"; else echo "TUGRA: the Docker network ${label} also holds a container of another project or team (or could not be read), so it was not attached"; exit 1; fi ;;`
            : `  '|true') echo "TUGRA: the network ${label} predates grants (legacy): it keeps working until it is recreated" ;;`,
        ]
      : []),
    ...(grant.legacy ? [`  '|') ${adoptedCase(name, n, label, grant, held)} ;;`] : []),
    `  *) ${refuse} ;;`,
    `esac`,
  ];
}
