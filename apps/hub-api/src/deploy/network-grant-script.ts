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
  adopted?: { record: string; members: string[] };
}

const MEMBER = /^tugra_(db_)?[a-z0-9]{20,32}(-\*|__\*)?$/;

/**
 * The `'|'` arm (a network with no labels at all) for a legacy grant: accepted only with Tugra's record for this project, the app's own
 * running container on it, and nothing but this project's containers on it. Every refusal says which condition failed (never whose
 * container it is: only a count).
 */
function adoptedCase(n: string, label: string, grant: NetworkGrantRef, held: string | null): string {
  if (!grant.adopted || !held) {
    return `echo "TUGRA: the Docker network ${label} was made outside Tugra and no Tugra takeover or import record ties it to this project, so it was not attached"; exit 1`;
  }
  for (const m of grant.adopted.members) if (!MEMBER.test(m)) throw new Error(`invalid member pattern: ${JSON.stringify(m)}`);
  const record = grant.adopted.record.replace(/[^A-Za-z0-9 :._-]/g, "");
  const allowed = grant.adopted.members.length ? grant.adopted.members.join("|") : "TUGRA_NO_MEMBER";
  return [
    `TUGRA_M=$(docker network inspect -f '{{range $k,$v := .Containers}}{{$v.Name}} {{end}}' ${n} 2>/dev/null) || { echo "TUGRA: the members of the Docker network ${label} could not be read, so it was not attached"; exit 1; }`,
    `TUGRA_FOREIGN=0; for TUGRA_X in $TUGRA_M; do case "$TUGRA_X" in ${allowed}) ;; *) TUGRA_FOREIGN=$((TUGRA_FOREIGN+1)) ;; esac; done`,
    `if [ "$TUGRA_FOREIGN" -gt 0 ]; then echo "TUGRA: the Docker network ${label} also holds $TUGRA_FOREIGN container(s) of another project or team, so it was not attached"; exit 1; fi`,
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
  const held = grant.legacy && grant.adopted ? heldBy(n, holder) : null;
  return [
    `docker network inspect -f ${fmt} ${n} >/dev/null 2>&1 || docker network create --label ${NET_MANAGED_LABEL} --label ${NET_GRANT_LABEL}=${grant.id} ${n} >/dev/null 2>&1 || true`,
    `TUGRA_NG=$(docker network inspect -f ${fmt} ${n} 2>/dev/null) || { echo "TUGRA: the Docker network ${label} does not exist and could not be created"; exit 1; }`,
    `case "$TUGRA_NG" in`,
    `  ${shq(`${grant.id}|`)}*) ;;`,
    ...(grant.legacy ? [`  '|true') echo "TUGRA: the network ${label} predates grants (legacy): it keeps working until it is recreated" ;;`] : []),
    ...(grant.legacy ? [`  '|') ${adoptedCase(n, label, grant, held)} ;;`] : []),
    `  *) ${refuse} ;;`,
    `esac`,
  ];
}
