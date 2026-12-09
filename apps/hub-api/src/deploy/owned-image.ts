/**
 * Images in a Tugra-owned LOCAL namespace belong to the hub and to one record: `localhost/tugra-exact/<kind>-<id>:<tag>` (the exact image a
 * takeover or an app move kept for it), `tugra_<app id>:<version>` (the image the hub built for an app), and the hub's own `tugra-*` images
 * (proxy, agent, patch helper). They are never pulled from anywhere, so a tenant that names one runs somebody else's private image on the
 * shared daemon. Only the record that owns the image may name it; the hub-generated carry override is added after the policy ran.
 */
const EXACT = /^localhost\/tugra-exact\/(?:app|database|service)-([a-z0-9][a-z0-9-]*)(?=[:@]|$)/;
const OWN_BUILT = /^(?:localhost\/)?tugra_([a-z0-9][a-z0-9-]*)(?=[:@]|$)/;
const HUB_INFRA = /^(?:localhost\/)?tugra-[^/@:]*(?:[:@][^/]*)?$/;

/** True when `ref` is in a Tugra-owned local namespace and `ownAppId` is not the record that owns it. */
export function foreignOwnedImage(ref: string, ownAppId: string | null): boolean {
  const r = ref.trim().toLowerCase();
  if (r.startsWith("localhost/tugra-exact/")) {
    const m = EXACT.exec(r);
    return !(m && ownAppId && m[1] === ownAppId.toLowerCase());
  }
  const built = OWN_BUILT.exec(r);
  if (built) return !(ownAppId && built[1] === ownAppId.toLowerCase());
  return HUB_INFRA.test(r);
}

/** The app id a compose policy call is for (its project is `tugra_<id>`), or null when it is not known. */
export function appIdOfProject(project: string | undefined | null): string | null {
  const m = /^tugra_(.+)$/.exec(project ?? "");
  return m ? m[1] : null;
}
