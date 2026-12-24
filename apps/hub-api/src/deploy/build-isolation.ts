import { createHmac } from "node:crypto";

/**
 * What a build may read of other apps on the same server.
 *
 * Every app's image stands in the server's one image store, and `FROM` / `COPY --from` / `RUN --mount=from=` find an image there by its
 * name. BuildKit also keeps one set of cache mounts per builder, found by the id the Dockerfile gives. So each build gets
 *   - a source policy (`docker build` and `docker compose build` read the file named by EXPERIMENTAL_BUILDKIT_SOURCE_POLICY): images under
 *     the names Tugra gives are refused, except the app's own. A policy file that is missing or unreadable fails the build;
 *   - its own namespace for cache mounts (`BUILDKIT_CACHE_MOUNT_NS`, a build argument BuildKit itself reads; the last one given wins and
 *     an `ARG` in the Dockerfile does not change it).
 * Not covered: an image that also has a registry name of its own (an app that pushes under a custom name, or runs a private image), a build
 * frontend other than Docker's own (`# syntax=`, `BUILDKIT_SYNTAX`), and the cache keys that Nixpacks, Railpack and buildpacks set.
 */
function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

const image = (action: "DENY" | "ALLOW", name: string) => ({ action, selector: { identifier: `docker-image://${name}`, matchType: "WILDCARD" } });

/** The policy text. The last rule that matches decides, so the app's own names come after the refusals. The names of `foreignOwnedImage`,
 *  and `tugra_...` in any registry. */
export function buildSourcePolicy(appId: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(appId)) throw new Error("build source policy: unexpected app id");
  return JSON.stringify({
    rules: [
      // `docker.io/library/tugra_<id>:<version>`, and the same name under the registry the team pushes to (registryImageRef)
      image("DENY", "*/tugra_*"),
      image("DENY", "localhost/tugra-exact/*"),
      // `tugra_<id>-<service>` is what compose names an image a stack builds
      ...["*/tugra_", "localhost/tugra-exact/app-"].flatMap((own) => [`${own}${appId}:*`, `${own}${appId}@*`, `${own}${appId}-*`]).map((n) => image("ALLOW", n)),
    ],
  });
}

/** Write the policy to `path` (a folder only the agent writes); a link left there is replaced, not followed. */
export function buildPolicyWriteSteps(appId: string, path: string): string[] {
  return [`rm -f ${shq(path)}`, `printf %s ${shq(buildSourcePolicy(appId))} > ${shq(path)}`];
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
