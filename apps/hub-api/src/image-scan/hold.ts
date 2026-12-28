/**
 * An image that runs nowhere yet is read like one that runs (packages.ts, libraries.ts): from a container that is made of it and never
 * started, so nothing of the image is executed. It has no network and is removed at once.
 */

const NAME = /^tugra-read-[0-9a-f]{16}$/;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const LABEL = "tugra.read=1";

/** Make the container. One that an interrupted read left behind goes first. */
export function buildHoldScript(name: string, imageId: string): string {
  if (!NAME.test(name)) throw new Error("not a name for a read container");
  if (!IMAGE_ID.test(imageId)) throw new Error("not an image id");
  return [
    "set -eu",
    `docker container prune -f --filter label=${LABEL} --filter until=2h >/dev/null 2>&1 || true`,
    // the id, not a tag: it is never pulled, and is the very image that starts later. The command is needed by an image that has none
    `docker create --name ${name} --label ${LABEL} --network none ${imageId} true >/dev/null`,
  ].join("\n");
}

/** Remove it, with the empty volumes docker made for it. */
export function buildReleaseScript(name: string): string {
  if (!NAME.test(name)) throw new Error("not a name for a read container");
  return `docker rm -f -v ${name} >/dev/null 2>&1 || true`;
}
