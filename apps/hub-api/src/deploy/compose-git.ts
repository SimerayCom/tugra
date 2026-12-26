/**
 * Pure builders for deploying a COMPOSE app whose docker-compose.yml lives in a git repo (source=COMPOSE
 * + gitUrl + composePath) instead of being pasted/stored on the hub.
 *
 * The flow is deliberately two-step so the hub can validate what actually runs:
 *   1. RENDER  (buildComposeGitRenderScript): clone the repo, run `docker compose config` to fully resolve
 *      the stack (interpolation, extends, relative paths → absolute), and echo it back base64 + its sha256.
 *      The hub then runs assertSafeCompose() over that rendered YAML (with the clone as the allowed root).
 *   2. UP      (buildComposeGitUpScript): re-clone the SAME branch, re-render, and refuse to run unless the
 *      sha matches the one the hub validated (a TOCTOU lock — the repo must not have changed in between),
 *      then `docker compose up -d --build --force-recreate`.
 *
 * A symlink-escape guard runs after each clone: lexical containment on the hub cannot see symlinks, so a
 * `build: ./app` (or a bind) where `app` is a symlink to `/` would still reach the host — the guard resolves
 * every symlink in the clone and refuses the deploy if any points outside it.
 */

import { composeImagesSteps } from "./image-label-guard";
import { stepMark } from "./failure-reason";
import { composeNetRawDropServices } from "./net-raw";
import { composeDbNetworkSteps } from "./compose-db-network";
import { composeRefreshSteps, composeUpGuard } from "./image-fallback";
import { posix } from "node:path";
import {
  gitCloneSteps,
  registryLoginPrelude,
  registryLogoutSteps,
  envFileB64,
  certPreludeFor,
  sayName,
  type AppSpec,
} from "./deploy-script";
import { assertScriptFits, mlEnvFlags, mlPrefix, mlPrelude, planEnv } from "./env-render";
import { composeOverride, effectiveComposeCarry, composeProject, composeGitDir, composeGitCloneDir, composeOpFile, composeArtifact } from "./compose-script";
import { publishArtifactSteps } from "./lifecycle-script";
import { composeRestartServices } from "./compose-restart";
import { composeEnv, trustedDotenv } from "./compose-env";
import { renderGuardSteps } from "./compose-render-guard";
import { composeFileDiscoverySteps, composeFileNote, isAutoComposePath, NO_COMPOSE_FILE_MESSAGE, forFoundComposeFile, type ComposeFileChoice } from "./compose-files";
import { COMPOSE_RENDERED_MARKER, renderedPayloadSteps } from "./compose-render";
import { composeHookDbNetworkOverride, composeHookPostSteps, composeHookPreSteps, type ComposeHookPlan } from "./compose-hooks";
import { buildPolicyEnv } from "./build-isolation";
import { subnetRouteSteps } from "./compose-subnets";

// Re-export the shared path helpers (defined in compose-script.ts so the lifecycle builders there can reuse
// them without a circular import) for this module's callers and tests.
export { composeGitDir, composeGitCloneDir } from "./compose-script";

export { COMPOSE_RENDERED_MARKER, COMPOSE_SHA_MARKER, parseRenderedCompose } from "./compose-render";

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}
function b64(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

/** The compose file to pass to `-f`: the clone root joined with the repo-relative composePath (validated by
 *  REPO_PATH at the DTO boundary; shell-quoted at each use as defense-in-depth). */
function composeFileArg(app: AppSpec): string {
  return composeOpFile(app);
}

/** Refuse the deploy if any symlink in the clone resolves outside it (host-reach via a build context or a
 *  bind). Uses readlink -f / realpath (fail-closed if the agent has neither). `$CLONE` is set by the caller. */
export function symlinkGuardSteps(): string[] {
  return [
    `command -v readlink >/dev/null 2>&1 || command -v realpath >/dev/null 2>&1 || { echo "TUGRA: this agent lacks readlink/realpath — update it to deploy a git compose stack"; exit 1; }`,
    `CLONE_REAL=$(cd "$CLONE" && pwd -P)`,
    `if find "$CLONE" -type l -exec sh -c 'root=$1; shift; for l do t=$(readlink -f "$l" 2>/dev/null) || t=$(realpath "$l" 2>/dev/null) || t=; case "\${t:-/dev/null}/" in "$root"/*) ;; *) exit 7;; esac; done' _ "$CLONE_REAL" {} +; then :; else echo "TUGRA: a repository symlink points outside the clone — refusing to deploy a git compose stack"; exit 1; fi`,
  ];
}

/** Shared head: clone into `$CLONE`, run the symlink guard and the static pre-check, and write the hub's dotenv OUTSIDE the
 *  clone (always: an explicit trusted env file, empty when the app has none, and never a COMPOSE_* / DOCKER_* key in it).
 *  Used by both the render and up scripts so they produce an identical rendered config (same clone, same env → same sha). */
function cloneAndEnvSteps(app: AppSpec, file: string, discover: boolean): { lines: string[]; envArg: string; envPath: string; prefix: string; mlFlags: string; fits: boolean } {
  const clone = composeGitCloneDir(app);
  const env = app.env && typeof app.env === "object" ? app.env : {};
  // Literal / multiline variables ride the compose process environment instead of the interpolating `.env`. BOTH
  // git scripts (render and up) carry the identical prelude + prefix, otherwise the rendered-config sha diverges.
  const plan = planEnv(env, app.envMeta, "compose");
  const envPath = `${composeGitDir(app)}/.env`;
  const lines = [
    "set -e",
    `mkdir -p ${composeGitDir(app)}`,
    `CLONE=${clone}`,
    ...stepMark(app.markNonce, "source"),
    ...gitCloneSteps(app, clone),
    ...symlinkGuardSteps(),
    // Second line of defence: refuse BEFORE the render when the compose names `include:` or an env_file / extends / label_file
    // outside the checkout (see compose-render-guard.ts). The first is the isolation of the render itself (renderInContainer).
    ...(discover ? composeFileDiscoverySteps(`{ echo ${shq(NO_COMPOSE_FILE_MESSAGE)}; exit 1; }`) : []),
    ...renderGuardSteps('$CLONE', discover ? '"$CLONE/$TUGRA_CF"' : shq(file)),
    `printf %s ${shq(envFileB64(trustedDotenv(plan.fileEnv)))} | base64 -d > ${envPath}`,
    `chmod 600 ${envPath}`,
    ...mlPrelude(plan.shell),
  ];
  return { lines, envArg: `--env-file ${envPath} `, envPath, prefix: mlPrefix(plan.shell), mlFlags: mlEnvFlags(plan.shell), fits: plan.shell.length > 0 };
}

/**
 * The `docker compose config` that renders the stack, run in a THROWAWAY CONTAINER of the agent's own image (it ships the
 * compose plugin; the agent already runs `docker compose` itself): no network, no docker socket, read-only root, no
 * capabilities, a tmpfs for scratch, and ONLY the checkout and the hub's dotenv mounted, both read-only. `config` needs no
 * daemon, so nothing is lost - and whatever the YAML says (`include:`, an `env_file` or `extends` path, a symlink, an escape
 * a text scan cannot see) it can only ever open files of the checkout. The container sees no host environment either: only
 * the app's own variables, passed by name (`-e KEY`, taken from the scrubbed docker CLI process environment).
 * `2>/dev/null` keeps compose's warnings off stdout so only the canonical YAML is captured.
 */
export function renderInContainerExpr(
  app: AppSpec,
  o: { envPath: string; prefix: string; mlFlags: string; clone: string; file: string; /** The `-f` shell word, when it is not `file` itself (a found file in `file`'s directory). */ fileWord?: string | null; noInterpolate?: boolean; stderr?: string },
): string {
  const dir = shq(posix.dirname(o.file));
  const ro = (p: string) => `-v ${shq(`${p}:${p}:ro`)}`;
  return [
    `${composeEnv(o.prefix)}docker run --rm --pull never --network none --read-only --tmpfs /tmp:rw,mode=1777,size=64m`,
    `--cap-drop ALL --security-opt no-new-privileges --security-opt label=disable --pids-limit 256 --memory 1g --label tugra.role=compose-render`,
    `${o.mlFlags ? `${o.mlFlags} ` : ""}-e HOME=/tmp -e DOCKER_CONFIG=/tmp/.docker ${ro(o.clone)} ${ro(o.envPath)} -w ${dir}`,
    `--entrypoint docker "$TUGRA_AGENT_IMAGE" compose --project-directory ${dir} -p ${composeProject(app)} -f ${o.fileWord ?? shq(o.file)} --env-file ${shq(o.envPath)} config ${o.noInterpolate ? "--no-interpolate " : ""}2>${o.stderr ?? "/dev/null"}`,
  ].join(" ");
}

/** Fail closed when the agent does not know its own image (it cannot start the isolated render without it). */
export const RENDER_IMAGE_PRELUDE: string[] = [
  '[ -n "$TUGRA_AGENT_IMAGE" ] || { echo "TUGRA: this agent does not know its own image (TUGRA_AGENT_IMAGE), so it cannot render a git compose stack in isolation - update the agent"; exit 1; }',
];

/**
 * Step 1 — clone + render. Emits the rendered compose (base64, single line) and its sha256 as markers the
 * hub parses with parseRenderedCompose(). The commit markers from gitCloneSteps precede these, so the same
 * output also carries the deployed commit for the deployment record. The marker lines are never shown in the
 * deployment log (see stripRenderedMarkers).
 */
export function buildComposeGitRenderScript(app: AppSpec): string {
  const clone = composeGitCloneDir(app);
  // With no chosen path the file is found in the checkout and rendered by the same command an explicit path gets.
  const discover = isAutoComposePath(app.composePath);
  const { lines, envPath, prefix, mlFlags, fits } = cloneAndEnvSteps(app, composeFileArg(app), discover);
  // `|| ...`: with `set -e` a failed render would end the script before it says so
  const render = (fileWord: string | null) => `TUGRA_RENDERED=$(${renderInContainerExpr(app, { envPath, prefix, mlFlags, clone, file: composeFileArg(app), fileWord })}) || TUGRA_RENDERED=""`;
  lines.push(
    ...RENDER_IMAGE_PRELUDE,
    discover ? forFoundComposeFile(render) : render(null),
    `[ -n "$TUGRA_RENDERED" ] || { echo "TUGRA: docker compose could not render ${discover ? `'${clone}/$TUGRA_CF'` : sayName(composeFileArg(app))} — check the compose path and the file's validity"; exit 1; }`,
    ...renderedPayloadSteps("TUGRA_RENDERED", (message) => `{ echo "${message}"; exit 1; }`),
  );
  const script = lines.join("\n");
  if (fits) assertScriptFits(script);
  return script;
}

/** Remove the rendered-compose payload from agent output before it is logged or shown: it holds every interpolated value
 *  (and whatever a render read), and is the hub's to validate, not the log's to keep. */
export function stripRenderedMarkers(output: string): string {
  return output.replace(new RegExp(`${COMPOSE_RENDERED_MARKER}\\S*`, "g"), `${COMPOSE_RENDERED_MARKER}<hidden>`);
}

/**
 * Step 2 — clone + re-render (isolated) + sha-lock + up. Refuses to run unless the freshly-rendered sha matches `sha` (the
 * digest the hub already validated). The validated render is then stored in the agent-owned dir (`rendered.yml`) and `up` /
 * every later lifecycle command runs against THAT file, not against the repository's own files again: what Docker consumes
 * is the artifact the hub validated. The checkout still supplies build contexts (read-only to workloads: the policy
 * refuses a writable bind of it). When the app has per-service domains, the Tugra routing override is layered with a second `-f`.
 */
export function buildComposeGitUpScript(
  app: AppSpec,
  sha: string,
  noCache = false,
  hooks: ComposeHookPlan | null = null,
  renderedCompose: string | null = null,
  found: ComposeFileChoice | null = null,
): string {
  // The file the render step found and the hub validated: this script never looks for one itself.
  const source = found ? `${composeGitCloneDir(app)}/${found.file}` : composeFileArg(app);
  const { lines, envArg, envPath, prefix, mlFlags, fits } = cloneAndEnvSteps(app, source, false);
  const proj = composeProject(app);
  const art = composeArtifact(app);
  const file = art.next; // published (renamed into place + hashed) only after the deploy succeeded
  const rows = app.serviceDomains ?? [];
  // The repo's YAML is on the agent, not the hub: the default restart policy is decided from the RENDERED stack the hub
  // validated (the sha lock below guarantees it is what runs). Absent (a bare unit-test call) → nothing injected.
  const restartServices = composeRestartServices(renderedCompose);
  const carry = effectiveComposeCarry(app.composeCarry, renderedCompose);
  app.composeCarryApplied = carry;
  const netRawServices = composeNetRawDropServices(renderedCompose, app);
  const writeOverride = rows.length > 0 || restartServices.length > 0 || Object.keys(carry).length > 0 || netRawServices.length > 0;
  const overridePath = `${composeGitDir(app)}/override.yml`;
  lines.push(
    ...(found ? [`echo ${shq(composeFileNote(found))}`] : []),
    ...RENDER_IMAGE_PRELUDE,
    `TUGRA_RENDERED=$(${renderInContainerExpr(app, { envPath, prefix, mlFlags, clone: composeGitCloneDir(app), file: source })}) || { echo "TUGRA: docker compose could not render ${sayName(source)} again"; exit 1; }`,
    `TUGRA_SHA=$(printf %s "$TUGRA_RENDERED" | sha256sum | cut -d' ' -f1)`,
    // TOCTOU lock: the repo must still render to exactly what the hub validated. A mismatch means the branch
    // moved (or the render was non-deterministic) between validation and run → refuse rather than run unvetted.
    `[ "$TUGRA_SHA" = ${shq(sha)} ] || { echo "TUGRA: the repository changed since it was validated (compose digest mismatch) — redeploy to re-validate"; exit 1; }`,
    // The digest matched: the bytes in hand ARE the validated ones. Keep them where only the agent writes.
    `printf '%s\\n' "$TUGRA_RENDERED" > ${shq(file)}`,
    `chmod 600 ${shq(file)}`,
    ...certPreludeFor(app),
  );
  if (writeOverride) {
    lines.push(`printf %s ${shq(b64(composeOverride({ ...app, composeCarry: carry }, restartServices, netRawServices)))} | base64 -d > ${overridePath}`);
  }
  lines.push(...stepMark(app.markNonce, "pull"), ...registryLoginPrelude(app.registryAuth));
  const overrideArg = writeOverride ? `-f ${overridePath} ` : "";
  // Hooks run inside this already-cloned, sha-locked tree (never a re-clone), against the stored validated render.
  const hookDbYaml = hooks ? composeHookDbNetworkOverride(app, hooks.service, renderedCompose) : null;
  const hookOpts = { proj, files: `-f ${shq(file)} ${overrideArg}`, envArg, prefix, dbNet: hookDbYaml ? { yaml: hookDbYaml, file: overridePath.replace(/\.yml$/, ".hook-db.yml") } : null };
  // A forced deploy (`--pull always`): each image is pulled on its own first, and a registry that refuses one that is on the server never fails it.
  if (noCache) lines.push(...composeRefreshSteps(`${composeEnv(prefix)}docker compose -p ${proj} -f ${shq(file)} ${overrideArg}${envArg}config`));
  const stemIn = (env: string) => (global = "") => `${composeEnv(prefix)}${env}docker compose ${global}-p ${proj} -f ${shq(file)} ${overrideArg}${envArg}`;
  const stem = stemIn("");
  const policy = `${composeGitDir(app)}/build-sources.json`;
  // after the app's own variables: the last one of a name wins
  const build = { app, policy, cmd: stemIn(buildPolicyEnv(policy)) };
  if (renderedCompose) lines.push(...subnetRouteSteps(proj, renderedCompose));
  lines.push(...composeImagesSteps(stem, { forced: noCache, build, proxyLabels: app.allowProxyLabels, foreign: { project: proj, repos: app.foreignImageRepos }, used: app, hook: hooks?.pre ? hooks : null }));
  if (hooks) lines.push(...composeHookPreSteps(app, hooks, hookOpts));
  const upCmd = `${stem("--progress plain ")}up -d --pull never --force-recreate --remove-orphans`;
  lines.push(
    ...stepMark(app.markNonce, "start"),
    noCache ? composeUpGuard(upCmd) : upCmd,
    ...registryLogoutSteps(app.registryAuth),
    `${composeEnv(prefix)}docker compose -p ${proj} -f ${shq(file)} ${overrideArg}${envArg}ps`,
  );
  lines.push(...composeDbNetworkSteps(app, proj));
  if (hooks) lines.push(...composeHookPostSteps(app, hooks, hookOpts));
  lines.push(...publishArtifactSteps(art.next, art.file, art.marker));
  const script = lines.join("\n");
  if (fits || hooks) assertScriptFits(script);
  return script;
}
