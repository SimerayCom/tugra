/**
 * Images in a Tugra-owned LOCAL namespace belong to the hub and to one record: `localhost/tugra-exact/<kind>-<id>:<tag>` (the exact image a
 * takeover or an app move kept for it), `tugra_<app id>:<version>` (the image the hub built for an app), and the hub's own `tugra-*` images
 * (proxy, agent, patch helper). They are never pulled from anywhere, so a tenant that names one runs somebody else's private image on the
 * shared daemon. Only the record that owns the image may name it; the hub-generated carry override is added after the policy ran.
 */
const EXACT = /^localhost\/tugra-exact\/(?:app|database|service)-([a-z0-9][a-z0-9-]*)(?=[:@]|$)/;
const OWN_BUILT = /^(?:localhost\/)?tugra_([a-z0-9][a-z0-9-]*)(?=[:@]|$)/;
const DOCKER_HUB = /^(?:index\.docker\.io|registry-1\.docker\.io|docker\.io)\//;

/**
 * The ref the way Docker resolves it: a name with no registry, `docker.io/<name>`, `index.docker.io/<name>` and `registry-1.docker.io/<name>`
 * are the same Docker Hub name, and a Hub name with no namespace lives in `library/`. A locally cached image answers to every one of those
 * spellings, so the match below must see through them.
 */
export function normalizeImageRef(ref: string): string {
  let r = ref.trim().toLowerCase();
  r = r.replace(DOCKER_HUB, "");
  return r.replace(/^library\//, "");
}

const LOCAL_IMAGE_ID = /^(?:sha256:)?[0-9a-f]{1,64}$/;

/** A bare image ID, whole or any part of its start: Docker looks it up among every image on the server. With a tag (`cafe:1`) it is a name. */
export function isLocalImageId(ref: string): boolean {
  return LOCAL_IMAGE_ID.test(normalizeImageRef(ref));
}

/**
 * True when `ref` is in a Tugra-owned LOCAL namespace and `ownAppId` is not the record that owns it. What the hub names locally (and nothing
 * else is reserved): `localhost/tugra-exact/<app|database|service>-<id>:<tag>` (the exact image a takeover or a move kept) and
 * `tugra_<app id>:<version>` (the image the hub built for an app). Its other `tugra-*` names are container names (tugra-proxy, tugra-patch,
 * tugra-cfd), and its agent / updater images are registry images (ghcr.io/simeraycom/...), so an operator's own `tugra-*` image is not touched.
 */
export function foreignOwnedImage(ref: string, ownAppId: string | null): boolean {
  const r = normalizeImageRef(ref);
  // a bare local image ID (`sha256:<hex>` or a hex prefix) names whatever the shared daemon has cached, whoever's it is: never from a tenant
  if (isLocalImageId(r)) return true;
  if (r.startsWith("localhost/tugra-exact/")) {
    const m = EXACT.exec(r);
    return !(m && ownAppId && m[1] === ownAppId.toLowerCase());
  }
  const built = OWN_BUILT.exec(r);
  return !!built && !(ownAppId && built[1] === ownAppId.toLowerCase());
}

/** The app id a compose policy call is for (its project is `tugra_<id>`), or null when it is not known. */
export function appIdOfProject(project: string | undefined | null): string | null {
  const m = /^tugra_(.+)$/.exec(project ?? "");
  return m ? m[1] : null;
}
