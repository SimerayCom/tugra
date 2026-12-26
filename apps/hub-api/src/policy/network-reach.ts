import { appNetworkNames } from "../applications/network-grants";
import { DB_NET } from "../databases/database-script";
import { appNetworkPlan, hasNetworkOpt, PROXY_NETWORK, type TraefikLabelInput } from "../deploy/deploy-script";
import { dockerOptionNetworks } from "../deploy/docker-options-safety";

/** An app or a database of one server, with what its settings say about networks. Everything here is read from rows, never from the server. */
export interface ReachNode {
  kind: "app" | "database";
  id: string;
  name: string;
  teamId: string;
  projectId: string;
  networks: string[];
  /** DNS names it answers to besides its own `tugra_…` container name. */
  names: string[];
}

export interface ReachUse {
  kind: "app" | "database";
  id: string;
  name: string;
  /** The variables that name it (never their values), and whether a database link or the compose text does. */
  vars: string[];
  linked: boolean;
  inCompose: boolean;
}

/** The part of an app row the networks follow from. */
export interface NetworkRow {
  id: string;
  source: string;
  domain: string | null;
  dbNetwork: boolean;
  dockerOptions: string | null;
  networks: string[];
  composeNetworks: unknown;
}

/** The networks other projects can be on that a deploy gives this app. A stack's own default network holds nobody else, so it is left out. */
export function appNetworks(app: NetworkRow, routedServices: boolean): string[] {
  if (app.source === "COMPOSE") return [...new Set([...(app.domain || routedServices ? [PROXY_NETWORK] : []), ...(app.dbNetwork ? [DB_NET] : []), ...appNetworkNames(app)])];
  const raw = hasNetworkOpt(app.dockerOptions) ? dockerOptionNetworks(app.dockerOptions).filter((n) => n !== "none") : [];
  return [...new Set([...raw, ...appNetworkPlan(app as unknown as TraefikLabelInput).all])];
}

/** `tugra_<app id>`, a service of its stack (`tugra_<app id>-web-1`) or `tugra_db_<database id>`, anywhere in a text. */
const MANAGED = /(?<![a-z0-9_-])tugra_(?:db_)?([a-z0-9]{20,32})(?![a-z0-9])/g;
const AUTHORITY = /[a-z][a-z0-9+.-]*:\/\/([^\s/?#"'`]+)/gi;
const HOST = /^([a-z0-9][a-z0-9_.-]*)(?::\d{1,5})?$/i;

export function managedIds(text: string): string[] {
  return [...new Set([...text.matchAll(MANAGED)].map((m) => m[1]))];
}

/** The host names a setting connects to: the host of every address in it, or the value itself when it is one (`redis`, `db:5432`, `a:1,b:2`). */
export function hostsIn(value: string): string[] {
  const parts = [...value.matchAll(AUTHORITY)].map((m) => m[1].slice(m[1].lastIndexOf("@") + 1));
  const lists = parts.length ? parts : [value.trim()];
  const hosts = lists.flatMap((l) => l.split(",")).flatMap((h) => HOST.exec(h.trim())?.[1].toLowerCase() ?? []);
  return [...new Set(hosts)];
}

const shares = (a: ReachNode, b: ReachNode): boolean => a.networks.some((n) => b.networks.includes(n));

/** Everything of OTHER projects that `self` shares a network with. */
export function reachableOthers(self: ReachNode, all: readonly ReachNode[]): ReachNode[] {
  return all.filter((n) => n.projectId !== self.projectId && shares(self, n));
}

/** The ones among them its settings point at: what would stop working if each project had a network of its own and nothing else. */
export function usesOf(others: readonly ReachNode[], settings: { env: Record<string, string>; compose: string | null; links: readonly string[] }): ReachUse[] {
  const env = Object.entries(settings.env).map(([key, value]) => ({ key, ids: managedIds(value), hosts: hostsIn(value) }));
  const compose = settings.compose ? { ids: managedIds(settings.compose), hosts: [...settings.compose.matchAll(AUTHORITY)].flatMap((m) => hostsIn(m[0])) } : null;
  const names = (n: ReachNode, x: { ids: string[]; hosts: string[] }) => x.ids.includes(n.id) || n.names.some((a) => x.hosts.includes(a.toLowerCase()));
  return others.flatMap((n) => {
    const use: ReachUse = {
      kind: n.kind,
      id: n.id,
      name: n.name,
      vars: env.filter((e) => names(n, e)).map((e) => e.key).sort(),
      linked: n.kind === "database" && settings.links.includes(n.id),
      inCompose: !!compose && names(n, compose),
    };
    return use.vars.length || use.linked || use.inCompose ? [use] : [];
  });
}
