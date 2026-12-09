function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

export const NET_GRANT_LABEL = "tugra.net.grant";
export const NET_MANAGED_LABEL = "tugra.managed=true";

export interface NetworkGrantRef {
  id: string;
  /** Claimed for an app that already used the name before grants: its unlabeled (but tugra.managed) Docker network is accepted. */
  legacy: boolean;
}

/**
 * Shell lines that make a granted network exist and PROVE it is the grant's before anything attaches to it. The Docker network
 * is created with the grant id as a label; an existing network is used only when it carries that label (or, for a legacy grant,
 * the old `tugra.managed=true` label alone). A network of the same name that belongs to anything else - another team's, one an
 * operator made by hand - stops the deploy before any container joins it.
 */
export function networkGrantSteps(name: string, grant: NetworkGrantRef): string[] {
  const n = shq(name);
  const fmt = `'{{index .Labels "${NET_GRANT_LABEL}"}}|{{index .Labels "tugra.managed"}}'`;
  return [
    `docker network inspect -f ${fmt} ${n} >/dev/null 2>&1 || docker network create --label ${NET_MANAGED_LABEL} --label ${NET_GRANT_LABEL}=${grant.id} ${n} >/dev/null 2>&1 || true`,
    `TUGRA_NG=$(docker network inspect -f ${fmt} ${n} 2>/dev/null) || { echo "TUGRA: the Docker network ${name.replace(/["$`\\]/g, "")} does not exist and could not be created"; exit 1; }`,
    `case "$TUGRA_NG" in`,
    `  ${shq(`${grant.id}|`)}*) ;;`,
    ...(grant.legacy ? [`  '|true') echo "TUGRA: the network ${name.replace(/["$`\\]/g, "")} predates grants (legacy): it keeps working until it is recreated" ;;`] : []),
    `  *) echo "TUGRA: the Docker network ${name.replace(/["$`\\]/g, "")} on this server is not this project's granted network, so it was not attached"; exit 1 ;;`,
    `esac`,
  ];
}
