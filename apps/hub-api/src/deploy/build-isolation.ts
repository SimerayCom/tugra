import { createHmac } from "node:crypto";
import { IMAGE_NOT_YOURS_FMT, registryPull, repoHost, shellImageRepo } from "./private-images";

/**
 * What a build may read of other apps on the same server.
 *
 * Every app's image stands in the server's one image store, and `FROM` / `COPY --from` / `RUN --mount=from=` find an image there by its
 * name. BuildKit also keeps one set of cache mounts per builder, found by the id the Dockerfile gives. So each build gets
 *   - a source policy (`docker build` and `docker compose build` read the file named by EXPERIMENTAL_BUILDKIT_SOURCE_POLICY): images under
 *     the names Tugra gives are refused, except the app's own. A policy file that is missing or unreadable fails the build;
 *   - its own namespace for cache mounts (`BUILDKIT_CACHE_MOUNT_NS`, a build argument BuildKit itself reads; the last one given wins and
 *     an `ARG` in the Dockerfile does not change it).
 * Images another project has a registry login for (private-images.ts) are refused too; one that the registry serves to this app is
 * then allowed by its exact name (see privateImageBuild).
 * Not covered: a build frontend other than Docker's own (`# syntax=`, `BUILDKIT_SYNTAX`), and the cache keys that Nixpacks, Railpack and
 * buildpacks set.
 */
function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

const image = (action: "DENY" | "ALLOW", name: string) => ({ action, selector: { identifier: `docker-image://${name}`, matchType: "WILDCARD" } });

/** The policy text. The last rule that matches decides, so the app's own names come after the refusals. The names of `foreignOwnedImage`,
 *  and `tugra_...` in any registry. */
export function buildSourcePolicy(appId: string, foreignRepos: readonly string[] = []): string {
  if (!/^[A-Za-z0-9_]+$/.test(appId)) throw new Error("build source policy: unexpected app id");
  return JSON.stringify({
    rules: [
      // `docker.io/library/tugra_<id>:<version>`, and the same name under the registry the team pushes to (registryImageRef)
      image("DENY", "*/tugra_*"),
      image("DENY", "localhost/tugra-exact/*"),
      ...foreignRepos.map((r) => (repoHost(r) ? r : `docker.io/${r}`)).flatMap((r) => [image("DENY", `${r}:*`), image("DENY", `${r}@*`)]),
      // `tugra_<id>-<service>` is what compose names an image a stack builds
      ...["*/tugra_", "localhost/tugra-exact/app-"].flatMap((own) => [`${own}${appId}:*`, `${own}${appId}@*`, `${own}${appId}-*`]).map((n) => image("ALLOW", n)),
    ],
  });
}

/** Write the policy to `path` (a folder only the agent writes); a link left there is replaced, not followed. */
export function buildPolicyWriteSteps(appId: string, path: string, foreignRepos?: readonly string[]): string[] {
  return [`rm -f ${shq(path)}`, `printf %s ${shq(buildSourcePolicy(appId, foreignRepos))} > ${shq(path)}`];
}

/** Builds of one deploy that may each stop at another private image. */
const PRIVATE_IMAGE_ROUNDS = 50;

/**
 * One build command, as it is when there is no foreign repository. Otherwise the policy refuses those; when the policy stopped the build, each
 * image it names is pulled with the app's own login (`login`: registryLoginPrelude, in a subshell so that the build's `$sd` stays its own), and
 * only one the registry served is then allowed, by its exact name, for the next run. The refusal of everything else stays, so neither what a
 * build prints nor a build frontend of its own can read the server's copy. The exit code is that of the last run.
 */
export function privateImageBuild(cmd: string, o: { appId: string; policy: string; foreignRepos?: readonly string[]; login?: string[] }): string {
  if (!o.foreignRepos?.length) return cmd;
  const log = shq(`${o.policy}.log`);
  const rules = buildSourcePolicy(o.appId, o.foreignRepos).replace(/\]\}$/, "");
  return [
    `{ TUGRA_OKS=""; TUGRA_RULES=""; TUGRA_N=0`,
    "while :; do",
    "TUGRA_RC=0",
    `( set -o pipefail; { ${cmd}; } 2>&1 | tee ${log} ) || TUGRA_RC=$?`,
    `if [ "$TUGRA_RC" = 0 ] || [ "$TUGRA_N" -ge ${PRIVATE_IMAGE_ROUNDS} ]; then break; fi`,
    'TUGRA_N=$((TUGRA_N + 1)); TUGRA_NEW=""',
    `for TUGRA_I in $(grep -F 'due to policy' ${log} | grep -oE 'docker-image://[A-Za-z0-9._/:@-]+' | sort -u | head -n 20); do`,
    "  TUGRA_I=${TUGRA_I#docker-image://}",
    `  case " $TUGRA_OKS " in *" $TUGRA_I "*) continue;; esac`,
    ...shellImageRepo(),
    `  case "$TUGRA_R" in ${o.foreignRepos.map(shq).join("|")}) ;; *) continue;; esac`,
    `  if ( ${[...(o.login?.length ? ['TUGRA_SEC_DIRS=""', ...o.login] : []), registryPull('"$TUGRA_I"')].join(" &&\n")} ); then`,
    '    TUGRA_NEW=1; TUGRA_OKS="$TUGRA_OKS $TUGRA_I"',
    `    for TUGRA_J in "$TUGRA_I" "$TUGRA_I@*"; do TUGRA_RULES="$TUGRA_RULES,{\\"action\\":\\"ALLOW\\",\\"selector\\":{\\"identifier\\":\\"docker-image://$TUGRA_J\\",\\"matchType\\":\\"WILDCARD\\"}}"; done`,
    `  else printf '${IMAGE_NOT_YOURS_FMT}' "$TUGRA_I"; fi`,
    "done",
    '[ -n "$TUGRA_NEW" ] || break',
    `echo "TUGRA: the registry serves the private image to this app; building again with it"`,
    `rm -f ${shq(o.policy)}; printf '%s%s]}' ${shq(rules)} "$TUGRA_RULES" > ${shq(o.policy)}`,
    "done",
    `rm -f ${log}; ( exit "$TUGRA_RC" ); }`,
  ].join("\n");
}

/** `NAME=value ` for one command's environment. */
export function buildPolicyEnv(path: string): string {
  return `EXPERIMENTAL_BUILDKIT_SOURCE_POLICY=${shq(path)} `;
}

/**
 * The build argument for `docker build` and `docker compose build`; goes after every argument of the app's own. The name is keyed with a
 * salt only the hub has: an app that sets this argument where the hub does not (Nixpacks passes its variables on) cannot work out another's.
 */
export function cacheNamespaceArg(app: { id: string; buildCacheSalt?: string }): string {
  const ns = app.buildCacheSalt ? createHmac("sha256", app.buildCacheSalt).update("cache-mounts").digest("hex").slice(0, 32) : app.id;
  return `--build-arg ${shq(`BUILDKIT_CACHE_MOUNT_NS=${ns}`)} `;
}
