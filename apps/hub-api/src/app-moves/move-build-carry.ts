import { localExactRef } from "../importer/exact-image";
import { runTag, shq } from "../deploy/deploy-script";

/** Below this much memory a target does not build an app's image itself when the source has more: the source builds, the image travels. */
export const SMALL_BUILD_HOST_BYTES = 6 * 1024 ** 3;

/**
 * Where a move builds the app's image. The target by default (nothing leaves the source). A target with less than
 * {@link SMALL_BUILD_HOST_BYTES} of memory, when the source has more, builds on the source instead and the image is carried: a server
 * chosen to be small runs an app in a fraction of what compiling it takes (a Nest/Next build can want 4 GB of heap).
 * Unknown memory on either side keeps today's choice (the target).
 */
export function moveBuildHost(srcMem: bigint | number | null | undefined, dstMem: bigint | number | null | undefined): "source" | "target" {
  if (srcMem == null || dstMem == null) return "target";
  const s = Number(srcMem);
  const d = Number(dstMem);
  if (!(s > 0) || !(d > 0)) return "target";
  return d < SMALL_BUILD_HOST_BYTES && s > d ? "source" : "target";
}

export const gib = (b: bigint | number | null | undefined): string => (b == null ? "?" : (Number(b) / 1024 ** 3).toFixed(1));

const IMAGE_ID_LINE = /^TUGRA_BUILT_ID (sha256:[a-f0-9]{64})$/m;

/** (source, read-only) The id of the image the move just built. Prints `TUGRA_BUILT_ID sha256:<64 hex>`. */
export function builtImageIdScript(app: { id: string }, version: string): string {
  return `set -e\nid=$(docker image inspect -f '{{.Id}}' ${shq(runTag(app, version))})\necho "TUGRA_BUILT_ID $id"`;
}

export function parseBuiltImageId(output: string): string | null {
  return IMAGE_ID_LINE.exec(output)?.[1] ?? null;
}

/** The Tugra-owned exact tag the built image travels under (image-carry only moves `localhost/tugra-exact/...` refs whose tag names the id). */
export function carryRefFor(app: { id: string }, imageId: string): string | null {
  return localExactRef("app", app.id, imageId);
}

/** (source) Give the built image its travel tag. */
export function tagForCarryScript(app: { id: string }, version: string, ref: string): string {
  return `set -e\ndocker tag ${shq(runTag(app, version))} ${shq(ref)}`;
}

/** (target) Name the carried image as the move's pre-built image, then drop the travel tag (the image stays under its move tag). */
export function adoptCarriedScript(app: { id: string }, version: string, ref: string): string {
  return `set -e\ndocker tag ${shq(ref)} ${shq(runTag(app, version))}\ndocker rmi ${shq(ref)} >/dev/null 2>&1 || true`;
}

/** (source) Drop both tags the build left on the source. Never forced: an image a container uses keeps it. */
export function dropSourceBuildScript(app: { id: string }, version: string, ref: string | null): string {
  return `docker rmi ${ref ? `${shq(ref)} ` : ""}${shq(runTag(app, version))} >/dev/null 2>&1 || true`;
}

/** (target) A project move built this commit already: name it as the app move's pre-built image. Prints `TUGRA_STAGED_OK` when it did. */
export function adoptStagedScript(app: { id: string }, staged: string, version: string): string {
  return `if docker image inspect ${shq(runTag(app, staged))} >/dev/null 2>&1; then docker tag ${shq(runTag(app, staged))} ${shq(runTag(app, version))} && echo TUGRA_STAGED_OK; fi`;
}

/**
 * (source) Give the image the app's container RUNS (its exact image id, whatever tag it was started from) the move's build tag, so the
 * move carries what serves today instead of building it again. Prints `TUGRA_RUNNING_TAGGED <id>`; exits 3 when no container of the app
 * runs. Only the app's own `tugra_<id>` container is read.
 */
export function tagRunningImageScript(app: { id: string }, version: string): string {
  const name = runTag(app, "x").split(":")[0];
  return [
    `c=$(docker ps --filter ${shq(`name=^/${name}$`)} -q | head -n 1)`,
    `[ -n "$c" ] || { echo "TUGRA_NO_RUNNING"; exit 3; }`,
    `id=$(docker inspect -f '{{.Image}}' "$c")`,
    `docker tag "$id" ${shq(runTag(app, version))}`,
    `echo "TUGRA_RUNNING_TAGGED $id"`,
  ].join("\n");
}

