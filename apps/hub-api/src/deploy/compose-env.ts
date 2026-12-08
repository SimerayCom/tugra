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
