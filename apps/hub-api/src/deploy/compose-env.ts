/**
 * The ONE place that builds the environment every hub-generated `docker compose` runs in.
 *
 * Deploy scripts run inside the agent, whose process environment carries the agent's own credentials (enrollment token,
 * hub pin, ...). Compose interpolates `${VAR}` from its process environment, so a tenant compose that wrote
 * `environment: { X: "${TUGRA_TOKEN}" }` would receive the agent's secret in its container. Every compose invocation
 * (render, config, up, ps, down, start/stop/restart, logs, pull, build, run, exec, hooks, preview) therefore starts from an
 * EMPTY environment (`env -i`) and gets back only:
 *   - PATH and HOME (compose needs them to find the plugin and its config; HOME falls back to /root);
 *   - the docker client settings that are paths / switches, never secrets (the daemon socket, the isolated registry
 *     config dir a private-registry deploy exports, the build switch, TLS locations);
 *   - the app's own multiline / literal variables (`mlPrefix`), which are the app's data by definition.
 * Anything else the host happens to define is invisible to compose.
 */

import { COMPOSE_PROFILES, parseProfiles } from "./compose-profiles";

/** Docker client variables that carry a path or a switch (no credentials) and that a deploy genuinely depends on. */
const KEPT_DOCKER_VARS = ["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_BUILDKIT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"] as const;

/**
 * The `env -i ...` prefix to put directly before `docker compose`. `mlPrefix` is the app's own variable prefix
 * (`env K="$TUGRA_ML_0" ` or ""), merged into the same `env` call.
 */
export function composeEnv(mlPrefix = ""): string {
  const kept = KEPT_DOCKER_VARS.map((v) => "${" + v + ":+" + v + '="$' + v + '"} ').join("");
  const own = mlPrefix ? mlPrefix.replace(/^env /, "") : "";
  return 'env -i PATH="$PATH" HOME="${HOME:-/root}" ' + kept + own;
}

/**
 * The variables that may be written to the hub's dotenv file. `COMPOSE_*` (project name, file list, env-file list, profiles...)
 * and `DOCKER_*` (daemon endpoint, config dir, context...) are Compose / Docker CLI CONTROL variables: Compose imports
 * them from a dotenv file, so a tenant-set one could redirect which files or daemon the hub's command uses. They have no
 * business in an app's interpolation environment and are dropped here. The one exception is `COMPOSE_PROFILES`, checked name by name
 * (compose-profiles.ts); a value that is not a list of profile names stops the deploy.
 */
export function trustedDotenv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (!/^(COMPOSE_|DOCKER_|EXPERIMENTAL_BUILDKIT_)/i.test(k)) out[k] = v;
  const profiles = parseProfiles(env[COMPOSE_PROFILES]);
  if (profiles.length) out[COMPOSE_PROFILES] = profiles.join(",");
  return out;
}

/**
 * The explicit `--env-file` for a lifecycle command (stop / start / restart / logs / down), which runs long after the deploy
 * that wrote the file. An app deployed before the file was always written has none yet: fall back to /dev/null (empty) rather
 * than letting Compose go looking for a `.env` of its own.
 */
export function opEnvFile(path: string): { pre: string; arg: string } {
  return { pre: `TUGRA_ENVF=${path}; [ -f "$TUGRA_ENVF" ] || TUGRA_ENVF=/dev/null`, arg: '--env-file "$TUGRA_ENVF" ' };
}
