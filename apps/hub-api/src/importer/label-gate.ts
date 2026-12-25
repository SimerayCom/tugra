/**
 * Who may open an app, when the source says it with proxy labels: an IP list, a forward auth, a password. The labels themselves are not
 * carried (Tugra writes its own routes), so a gate in them has to become a setting of the app, or be known as lost: an app that was closed
 * must not arrive open. Pure; a label's value goes nowhere but into the setting it becomes.
 */
import { SetDomainOptionsSchema } from "../applications/dto";

export interface LabelGate {
  ipAllowlist?: string[];
  forwardAuth?: string;
  /** `gate`: something that limits who gets in cannot be carried. `unknown`: a middleware defined elsewhere, of a kind the labels do not say. */
  lost?: "gate" | "unknown";
}

const MIDDLEWARE_RE = /^traefik\.http\.middlewares\.([^.]+)\.([^.]+)\.?(.*)$/;
const ROUTER_RE = /^traefik\.http\.routers\.([^.]+)\.(.+)$/;
const GATES: ReadonlySet<string> = new Set(["basicauth", "digestauth", "forwardauth", "ipallowlist", "ipwhitelist"]);
const CADDY_GATE_RE = /^caddy.*\.(?:\d+_)?(?:basic_?auth|forward_auth|remote_ip)\b/;
/** A snippet of the Caddyfile, taken in by its name. */
const CADDY_IMPORT_RE = /^caddy.*\.(?:\d+_)?import$/;
/** Tugra has no IP list for a TCP route. */
const TCP_GATE_RE = /^traefik\.tcp\.middlewares\.[^.]+\.ip(?:allow|white)list\./;
/** A middleware of another container or a file, and a Caddy snippet, are only known by their name. */
const GATE_NAME_RE = /auth|sso|login|oidc|allow|white-?list|restrict|private|internal|vpn/;

/** Does the name of a middleware that is known by nothing else say that it limits who gets in? `cors-allow` can be either, so it counts. */
export const namesGate = (name: string): boolean => GATE_NAME_RE.test(name.toLowerCase());

const names = (value: string): string[] => value.split(",").map((n) => n.trim().toLowerCase().replace(/@docker$/, "")).filter(Boolean);

/** `ownPassword`: the app's password gate is carried on its own, so the labels Coolify wrote for it say nothing new. */
export function labelGate(entries: ReadonlyArray<{ key: string; value: string }>, ownPassword = false): LabelGate {
  const defined = new Map<string, { type: string; options: Map<string, string> }>();
  const routers = new Map<string, string[]>();
  let gate = false;
  let unknown = false;
  for (const { key: raw, value } of entries) {
    const key = raw.toLowerCase(); // Traefik reads label names without regard to case
    const mw = MIDDLEWARE_RE.exec(key);
    if (mw) {
      const [, name, type, option] = mw;
      const id = `${name}/${type}`;
      const known = defined.get(id) ?? { type, options: new Map<string, string>() };
      known.options.set(option, value.trim());
      defined.set(id, known);
      continue;
    }
    const router = ROUTER_RE.exec(key);
    if (router) {
      const list = routers.get(router[1]) ?? [];
      if (router[2] === "middlewares") list.push(...names(value));
      routers.set(router[1], list);
    } else if (TCP_GATE_RE.test(key) || (CADDY_GATE_RE.test(key) && !ownPassword)) gate = true;
    else if (CADDY_IMPORT_RE.test(key)) {
      if (namesGate(value)) gate = true;
      else unknown = true;
    }
  }
  const typesOf = (name: string) => [...defined].filter(([id]) => id.startsWith(`${name}/`)).map(([, d]) => d.type);
  // a chain stands for its members; a name is read once per router, however often chains repeat it
  const expand = (list: readonly string[], seen: Set<string>): string[] =>
    list.flatMap((name) => {
      if (seen.has(name)) return [];
      seen.add(name);
      const members = defined.get(`${name}/chain`)?.options.get("middlewares");
      return members === undefined ? [name] : expand(names(members), seen);
    });
  const used = [...routers.values()].map((list) => expand(list, new Set()));
  // a router that only sends the visitor to https serves nothing
  const serving = used.filter((list) => !list.some((n) => n.startsWith("redirect-to-https") || typesOf(n).includes("redirectscheme")));

  const out: LabelGate = {};
  const carried: Array<Pick<LabelGate, "ipAllowlist" | "forwardAuth">> = [];
  // only what a router uses: a login server defines the middleware for the apps behind it, and is not behind it itself
  for (const name of new Set(used.flat())) {
    const types = typesOf(name);
    if (types.length === 0) {
      if (name.startsWith("redirect-to-https") || name === "gzip") continue;
      if (namesGate(name)) gate = true;
      else unknown = true;
    }
    for (const type of types) {
      const options = defined.get(`${name}/${type}`)!.options;
      if (type === "plugin") {
        if (namesGate(name) || [...options.keys()].some((k) => namesGate(k.split(".")[0]))) gate = true;
        else unknown = true;
      }
      if (!GATES.has(type) || (type === "basicauth" && ownPassword && name.startsWith("http-basic-auth-"))) continue;
      const set = serving.length > 0 && serving.every((list) => list.includes(name)) ? settingOf(type, options) : undefined;
      if (!set) gate = true;
      else carried.push(set);
    }
  }
  for (const kind of ["ipAllowlist", "forwardAuth"] as const) {
    const of = carried.filter((c) => c[kind]);
    if (of.length === 1) Object.assign(out, of[0]);
    else if (of.length > 1) gate = true; // two of one kind mean both at once, which one setting cannot say
  }
  return gate ? { ...out, lost: "gate" } : unknown ? { ...out, lost: "unknown" } : out;
}

/** Images of servers that visitors log in at, and that answer the proxy's "may this visitor pass?" for other apps. */
const LOGIN_IMAGE_RE = /^(?:(?:docker\.io|ghcr\.io|quay\.io)\/)?(?:authelia\/authelia|goauthentik\/(?:server|proxy)|oauth2-proxy\/oauth2-proxy|thomseddon\/traefik-forward-auth|steveiliop56\/tinyauth)(?:[:@]|$)/i;

/**
 * The middlewares a login server defines for the apps behind it: a forward auth that asks this very server. Coolify puts what a service
 * defines on the service's own routers, but there the server only asks itself, and its login page has to stay reachable. Anything less
 * certain (another image, another address, a second option under the same name) is not in the answer. `names`: what the service is called
 * on its network. `entries`: the labels of the whole stack.
 */
export function ownLoginMiddlewares(entries: ReadonlyArray<{ key: string; value: string }>, image: unknown, names: ReadonlySet<string>): Set<string> {
  const own = new Set<string>();
  if (typeof image !== "string" || !LOGIN_IMAGE_RE.test(image.trim())) return own;
  const other = new Set<string>();
  for (const { key, value } of entries) {
    const mw = MIDDLEWARE_RE.exec(key.toLowerCase());
    if (!mw) continue;
    if (mw[2] !== "forwardauth") other.add(mw[1]);
    else if (mw[3] === "address") (names.has(/^https?:\/\/([a-z0-9._-]+)(?::\d+)?(?:[/?]|$)/i.exec(value.trim())?.[1].toLowerCase() ?? "") ? own : other).add(mw[1]);
  }
  for (const name of other) own.delete(name);
  return own;
}

function settingOf(type: string, options: ReadonlyMap<string, string>): Pick<LabelGate, "ipAllowlist" | "forwardAuth"> | undefined {
  if (type === "ipallowlist" || type === "ipwhitelist") {
    if ([...options.keys()].some((k) => k !== "sourcerange")) return undefined; // an address taken from a header, another answer
    const ipAllowlist = (options.get("sourcerange") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    return ipAllowlist.length && SetDomainOptionsSchema.safeParse({ ipAllowlist }).success ? { ipAllowlist } : undefined;
  }
  if (type === "forwardauth") {
    const forwardAuth = options.get("address") ?? "";
    return /^https?:\/\/[^\s`$"'\\]+$/i.test(forwardAuth) && SetDomainOptionsSchema.safeParse({ forwardAuth }).success ? { forwardAuth } : undefined;
  }
  return undefined;
}
