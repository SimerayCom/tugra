/**
 * Which file of a repository a git compose app deploys. The stored default path means "not chosen": the repository root is searched for
 * the names below, in order. `docker-compose.yml` comes first so an app that deploys today keeps deploying the same file; the rest are in
 * Docker Compose's own order. Override files are never picked up. Any other path is used exactly as stored.
 */
export const DEFAULT_COMPOSE_PATH = "docker-compose.yml";
export const AUTO_COMPOSE_FILES: readonly string[] = [DEFAULT_COMPOSE_PATH, "compose.yaml", "compose.yml", "docker-compose.yaml"];
/** Printed by the render / preview script: the names found, comma separated, the chosen one first. */
export const COMPOSE_FILE_MARKER = "TUGRA_COMPOSE_FILE=";
export const NO_COMPOSE_FILE_MESSAGE = `TUGRA: no compose file found in the repository root (tried ${AUTO_COMPOSE_FILES.join(", ")}) - add one, or set the compose file path in the app's source settings`;

export interface ComposeFileChoice {
  file: string;
  /** The other candidate names the repository holds, which were not used. */
  others: string[];
}

export function isAutoComposePath(path: string | null | undefined): boolean {
  return path === DEFAULT_COMPOSE_PATH;
}

/** The marker's value, accepted only when every name is one of the fixed list (the output is the agent's, not the hub's). */
export function parseComposeFileChoice(value: string | null): ComposeFileChoice | null {
  const names = value ? value.split(",") : [];
  if (names.length === 0 || !names.every((n) => AUTO_COMPOSE_FILES.includes(n))) return null;
  return { file: names[0]!, others: names.slice(1) };
}

/** The line a deploy log says about the choice. */
export function composeFileNote(c: ComposeFileChoice): string {
  const unused = c.others.length ? `; also in the repository and not used: ${c.others.join(", ")}` : "";
  return `TUGRA: compose file ${c.file} (found automatically${unused})`;
}

/** Shell: look in `$CLONE` and leave the chosen name in `$TUGRA_CF`; `none` is what runs when there is no candidate. */
export function composeFileDiscoverySteps(none: string): string[] {
  return [
    "TUGRA_CF=; TUGRA_CF_ALL=",
    `for TUGRA_N in ${AUTO_COMPOSE_FILES.join(" ")}; do if [ -e "$CLONE/$TUGRA_N" ] || [ -L "$CLONE/$TUGRA_N" ]; then TUGRA_CF=\${TUGRA_CF:-$TUGRA_N}; TUGRA_CF_ALL=\${TUGRA_CF_ALL:+$TUGRA_CF_ALL,}$TUGRA_N; fi; done`,
    `[ -n "$TUGRA_CF" ] || ${none}`,
    `printf '%s%s\\n' "${COMPOSE_FILE_MARKER}" "$TUGRA_CF_ALL"`,
  ];
}

/**
 * Shell: the command for the default name, or the same command reading `$TUGRA_CF` (a name of the fixed list, set by the loop above).
 * Two copies, not one per name: the command carries the app's variable flags and the script has a size limit.
 */
export function forFoundComposeFile(command: (word: string | null) => string): string {
  return `if [ "$TUGRA_CF" = ${DEFAULT_COMPOSE_PATH} ]; then ${command(null)}; else ${command('"$CLONE/$TUGRA_CF"')}; fi`;
}
