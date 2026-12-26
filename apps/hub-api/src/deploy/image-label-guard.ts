/**
 * The labels of an IMAGE reach its container like the ones the hub passes: a `LABEL traefik.http.routers.x.rule=...` in it is a route on the shared
 * proxy (any host name), a `tugra.*` one is read as Tugra's own bookkeeping. `--label` can only replace a key it names, and what else an image
 * carries is known on the server alone. So the server reads the labels of every image an app is about to run, before anything of the running
 * version is touched, and stops at one in those namespaces (`traefik.`, `tugra.`, `io.tugra.`). A key outside printable ASCII is refused too: Traefik folds case by Go's rules.
 */
import { shq } from "./deploy-script";
import { composeUpGuard, IMAGE_KEY_AWK } from "./image-fallback";
import { stepMark } from "./failure-reason";
import { foreignStackImageSteps, usedImageSteps, type UsedImageApp } from "./private-images";
import { buildPolicyWriteSteps, cacheNamespaceArg, privateImageBuild } from "./build-isolation";

const KEYS = `{{range $k, $v := .Config.Labels}}{{println $k}}{{end}}`;
/** A classic container has the image's compose labels as its own; compose itself always sets them. The value is what matters: any image built by
 *  compose has them, only one naming the hub's stack or an app's would be counted as a container of it. */
const IDENTITY = `{{range $k, $v := .Config.Labels}}{{if eq $k "com.docker.compose.project"}}{{println "com.docker.compose.project =" $v}}{{end}}{{end}}`;

/**
 * Checks the images named by `words` (shell words the caller quoted), under `set -e`. One that is not on the server is passed over: nothing here
 * can start it. `proxyLabels`: the instance owner lets this app carry `traefik.*` labels.
 */
export function imageLabelSteps(words: string, opts: { proxyLabels?: boolean; hubProject?: string } = {}): string[] {
  if (opts.hubProject && !/^[a-z0-9][a-z0-9_-]*$/.test(opts.hubProject)) throw new Error("invalid compose project name");
  const foreign = opts.hubProject ? `|^com\\.docker\\.compose\\.project = (${opts.hubProject}$|tugra_)` : "";
  const refused = `^[[:space:]]*${opts.proxyLabels ? "(io\\.)?tugra" : "(traefik|(io\\.)?tugra)"}\\.|[^ -~]${foreign}`;
  return [
    `for TUGRA_I in ${words}; do`,
    `  TUGRA_L=$(docker image inspect -f '${KEYS}${opts.hubProject ? IDENTITY : ""}' "$TUGRA_I" 2>/dev/null) || continue`,
    `  TUGRA_L=$(printf '%s\\n' "$TUGRA_L" | LC_ALL=C grep -Ei '${refused}' | head -n 1 | LC_ALL=C tr -cd ' -~' | cut -c 1-100)`,
    `  if [ -n "$TUGRA_L" ]; then printf 'TUGRA: the image %s carries the label %s, which would change the routing or the bookkeeping of this server - refusing to run it. Use an image without it${opts.proxyLabels ? "" : ", or ask the instance owner to allow proxy labels for this app"}\\n' "$TUGRA_I" "$TUGRA_L"; exit 1; fi`,
    "done",
  ];
}

/** Reads `docker compose config` (2-space service keys, 4-space fields); `flush` is what it does with each service: name `svc`, `img`, `pol`, built `b`. */
const stackAwk = (flush: string) => [
  `function flush(){ ${flush}; img = ""; pol = ""; b = 0 }`,
  "/^services:/ { s = 1; next }",
  "/^[^ #]/ { if (s) flush(); s = 0 }",
  's && /^  [^ ]/ { flush(); svc = $0; sub(/^  /, "", svc); sub(/:.*$/, "", svc); gsub(/"/, "", svc) }',
  "s && /^    build:/ { b = 1 }",
  's && /^    image:/ { img = $0; sub(/^    image:[ ]*/, "", img); gsub(/"/, "", img) }',
  's && /^    pull_policy:/ { pol = $0; sub(/^    pull_policy:[ ]*/, "", pol); gsub(/"/, "", pol) }',
  "END { if (s) flush() }",
].join(" ");
/** `service|image|pull_policy|key` of every service that is pulled, not built. */
const PULLED_AWK = `${IMAGE_KEY_AWK} ${stackAwk('if (img != "" && !b) print svc "|" img "|" pol "|" key(img)')}`;
/** The images that services of the stack build, by key. */
const BUILT_AWK = `${IMAGE_KEY_AWK} ${stackAwk('if (img != "" && b) print key(img)')}`;

/** The compose project and the repositories of private-images.ts. */
export interface ForeignImages {
  project: string;
  repos?: string[];
}

/** A stack that builds: `cmd` is the same command with the source policy at `policy` in its environment (see build-isolation.ts). */
export interface ComposeBuild {
  app: { id: string; buildCacheSalt?: string; markNonce?: string | null };
  policy: string;
  cmd: (global?: string) => string;
}

/**
 * Puts every image of a stack on the server and checks its labels, so the `up` that follows runs with `--pull never` and no build: a registry
 * could answer the pull of `up` itself with another image than the one that was checked.
 * `cmd(global)` is the `docker compose <global> -p ... -f ...` stem that `up` uses. `forced` comes after `composeRefreshSteps`, whose
 * `$TUGRA_PULL` says whether every image is to be pulled again. `build`: the stack may build (a repository). `hook`: the service of a
 * pre-deploy hook. Its image is pulled again on every deploy, so a migration runs in what its tag names now; one that only a profile turns on
 * is not in a plain `config` and is asked for by name. `used`: the app, when it has a registry login (see usedImageSteps).
 */
export function composeImagesSteps(cmd: (global?: string) => string, o: { forced: boolean; build: ComposeBuild | null; proxyLabels?: boolean; foreign?: ForeignImages; used?: UsedImageApp; hook?: { service: string; profiled: boolean } | null }): string[] {
  if (o.hook?.profiled) {
    // the whole stack first, then the one service a plain `config` leaves out, with what it depends on
    return [...composeImagesSteps(cmd, { ...o, hook: null }), ...stackSteps(cmd, o, ` ${shq(o.hook.service)}`)];
  }
  return [...(o.build ? ['TUGRA_BUILT=""'] : []), ...stackSteps(cmd, o, "")];
}

function stackSteps(cmd: (global?: string) => string, o: { forced: boolean; build: ComposeBuild | null; proxyLabels?: boolean; foreign?: ForeignImages; used?: UsedImageApp; hook?: { service: string } | null }, only: string): string[] {
  const said = usedImageSteps(o.used, `printf '%s\\n' $TUGRA_USED`); // before the pull: one that stops half way has left images too
  const pull = `${cmd("--progress plain ")}pull $TUGRA_NEED`;
  return [
    'TUGRA_NEED=""',
    ...(said.length ? ['TUGRA_USED=""'] : []),
    `TUGRA_STACK=$(${cmd()}config${only})`,
    // a service may name the image another one builds (`web: {build, image: app}`, `worker: {image: app:latest}`): no registry has it, the build below makes it
    ...(o.build ? [`TUGRA_BUILT="$TUGRA_BUILT $(printf '%s\\n' "$TUGRA_STACK" | awk '${BUILT_AWK}' | tr -d ' ' | tr '\\n' ' ')"`] : []),
    // split at line ends only: `IFS` for the loop, `|` inside
    `for TUGRA_I in $(printf '%s\\n' "$TUGRA_STACK" | awk '${PULLED_AWK}' | tr -d ' '); do`,
    "  TUGRA_K=${TUGRA_I##*|}; TUGRA_I=${TUGRA_I%|*}; TUGRA_S=${TUGRA_I%%|*}; TUGRA_P=${TUGRA_I##*|}; TUGRA_I=${TUGRA_I#*|}; TUGRA_I=${TUGRA_I%|*}",
    '  case "$TUGRA_I" in localhost/tugra-exact/*) continue;; esac',
    ...(o.build ? ['  case "$TUGRA_BUILT " in *" $TUGRA_K "*) continue;; esac'] : []),
    ...(o.foreign ? foreignStackImageSteps(o.foreign.project, o.foreign.repos) : []),
    ...(said.length ? ['  TUGRA_USED="$TUGRA_USED $TUGRA_I"'] : []),
    `  case "$TUGRA_P" in never) continue;; ""|missing|if_not_present) ;; *) ${o.forced ? ":" : 'TUGRA_NEED="$TUGRA_NEED $TUGRA_S"; continue'};; esac`,
    `  if ${o.hook ? `[ "$TUGRA_S" = ${shq(o.hook.service)} ] || ` : ""}${o.forced ? '[ -n "$TUGRA_PULL" ] || ' : ""}! docker image inspect "$TUGRA_I" >/dev/null 2>&1; then TUGRA_NEED="$TUGRA_NEED $TUGRA_S"; fi`,
    "done",
    ...said,
    `if [ -n "$TUGRA_NEED" ]; then`,
    o.forced ? composeUpGuard(pull) : `  ${pull}`,
    "fi",
    ...(o.build ? buildSteps(o.build, o.forced, only, o.foreign?.repos, o.used) : []),
    ...(o.build ? stepMark(o.build.app.markNonce, "pull") : []), // the build is over: what follows is Tugra's own checks
    `TUGRA_IMGS=$(${cmd()}config --images${only})`,
    ...imageLabelSteps("$TUGRA_IMGS", o),
  ];
}

function buildSteps(b: ComposeBuild, forced: boolean, only: string, foreignRepos?: string[], used?: UsedImageApp): string[] {
  const cmd = `${b.cmd("--progress plain ")}build ${forced ? "${TUGRA_PULL:+--pull} --no-cache " : ""}${cacheNamespaceArg(b.app).trimEnd()}${only && ` --with-dependencies${only}`}`;
  // the app's registry login is in effect for the whole script here
  return [...buildPolicyWriteSteps(b.app.id, b.policy, foreignRepos), ...stepMark(b.app.markNonce, "build"), privateImageBuild(cmd, { appId: b.app.id, policy: b.policy, foreignRepos, used })];
}
