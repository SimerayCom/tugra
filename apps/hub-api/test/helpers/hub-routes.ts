import { INestApplication, RequestMethod } from "@nestjs/common";
import { ModulesContainer } from "@nestjs/core";
import request from "supertest";
import type { ZodTypeAny } from "zod";
import { kindOf, meant, type Customer, type World } from "./tenant-world";
import { fill } from "./zod-fill";

/** The routes of the running hub and requests that fit them, for the specs that try all of them. */
type Layer = { route?: { path: string | string[]; methods: Record<string, boolean> } };
/** `asks`: ids taken one by one with `@Query("name")`, without a schema. */
type Shape = { body?: ZodTypeAny; query?: ZodTypeAny; asks?: string[] };
export type Route = Shape & { method: string; path: string };
export type Reply = { status: number; text: string };

/** The zod schemas each route validates its body and its query with. */
const schemas = (app: INestApplication): Map<string, Shape> => {
  const found = new Map<string, Shape>();
  const BODY = 3;
  const QUERY = 4;
  for (const mod of app.get(ModulesContainer).values()) {
    for (const { metatype } of mod.controllers.values()) {
      if (typeof metatype !== "function") continue;
      const bases = [Reflect.getMetadata("path", metatype) ?? ""].flat() as string[];
      const proto = metatype.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === "constructor") continue; // the controller itself: it has a path, and no method
        const handler = Object.getOwnPropertyDescriptor(proto, name)?.value as object | undefined;
        if (typeof handler !== "function" || !Reflect.hasMetadata("path", handler)) continue;
        const args = (Reflect.getMetadata("__routeArguments__", metatype, name) ?? {}) as Record<string, { data?: unknown; pipes: unknown[] }>;
        const schemaOf = (type: number) =>
          Object.entries(args).filter(([k]) => k.startsWith(`${type}:`)).flatMap(([, a]) => a.pipes).map((p) => (p as { schema?: ZodTypeAny }).schema).find(Boolean);
        const asks = Object.entries(args).filter(([k]) => k.startsWith(`${QUERY}:`)).map(([, a]) => a.data).filter((d): d is string => typeof d === "string" && kindOf(d) !== null);
        const verb = RequestMethod[Reflect.getMetadata("method", handler) as number].toLowerCase();
        for (const base of bases) {
          for (const own of [Reflect.getMetadata("path", handler)].flat() as string[]) {
            found.set(`${verb} ${`/${base}/${own}`.replace(/\/+/g, "/").replace(/(.)\/$/, "$1")}`, { body: schemaOf(BODY), query: schemaOf(QUERY), asks });
          }
        }
      }
    }
  }
  return found;
};

/** Every route the hub serves, with what its body and query look like: a new one is there without anybody adding it. */
export const hubRoutes = (app: INestApplication): Route[] => {
  const known = schemas(app);
  const routes: Route[] = [];
  for (const l of (app.getHttpAdapter().getInstance() as { router: { stack: Layer[] } }).router.stack) {
    if (!l.route) continue;
    for (const path of [l.route.path].flat().map(String)) for (const method of Object.keys(l.route.methods)) if (method !== "_all") routes.push({ method, path, ...known.get(`${method} ${path}`) });
  }
  return routes;
};

export const sendAs = async (app: INestApplication, u: Customer, method: string, url: string, body?: unknown, query?: object): Promise<Reply> => {
  const agent = request(app.getHttpServer()) as unknown as Record<string, (p: string) => request.Test>;
  const req = agent[method](url).set("Authorization", `Bearer ${u.token}`).timeout({ response: 10_000, deadline: 12_000 }).redirects(0);
  if (query) void req.query(query);
  try {
    const r = await (method === "get" || method === "head" ? req : req.send((body ?? {}) as object));
    return { status: r.status, text: r.text ?? "" };
  } catch (e) {
    return { status: -1, text: String((e as Error).message) };
  }
};

/** What a reply says once ids, names and times (also the time axis of a chart) are left out, to tell two refusals apart.
 *  A mapping's hash is one more: it is a digest of what was sent, so another id in the body makes another hash. */
export const gistOf = (r: Reply, worlds: World[], marks: string[]): string => {
  let t = r.text;
  for (const world of worlds) for (const v of Object.values(world)) t = t.split(v).join("ID");
  t = t.replace(/\b(c[a-z0-9]{24}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/g, "NEW"); // made for this very request
  for (const mark of marks) t = t.split(mark).join("WHO");
  return `${r.status} ${t.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME").replace(/"times":\[[\d,]*\]/g, "TIMES").replace(/("mappingHash":")[0-9a-f]{32}/g, "$1DIGEST").replace(/"(requestId|traceId|path)":"[^"]*",?/g, "").replace(/(confirmToken\W{1,6})[0-9a-f]+/g, "$1TOKEN")}`;
};

export type Chosen = (at: string) => boolean;
/** Values for parameters that name no resource, so that the request gets as far as the question whose it is. */
const PARAMS: Record<string, string> = { ":key": "IMPORT", ":slug": "redis" };
/** A guided move refuses to read from a secret store before it looks at any id (422), and a mapping without its hash (400): without these its other ids are tried. */
const BINDINGS: ReadonlySet<string> = new Set(["secrets", "passwordFrom", "mapping"]);
const GUIDED = /^\/migration-(runs|campaigns)$/;
/** A request with a valid path, query and body: `whose` says for every place that takes an id whose it is. */
export const composeWith = (r: Route, variant: number, whose: (at: string) => World) => {
  const places: string[] = [];
  const sent: string[] = [];
  const id = (kind: string, at: string) => {
    if (!places.includes(at)) places.push(at);
    const name = at.split(".").pop()!.replace(/^:|\[\]|\{\}/g, "");
    const value = whose(at)[meant(r.path, name, kind)];
    sent.push(value);
    return value;
  };
  const parts = r.path.split("/");
  const url = parts
    .map((s, i) => {
      if (!s.startsWith(":")) return s;
      const kind = kindOf(s.slice(1), parts[i - 1] ?? "");
      return kind ? id(kind, `:${s.slice(1)}`) : (PARAMS[s] ?? "x");
    })
    .join("/");
  const b = r.body && fill(r.body, variant, (k, at) => id(k, `body.${at}`), GUIDED.test(r.path) ? BINDINGS : undefined);
  const q = r.query && fill(r.query, variant, (k, at) => id(k, `query.${at}`));
  const asked = Object.fromEntries((r.asks ?? []).map((name) => [name, id(kindOf(name)!, `query.${name}`)]));
  return { url, body: b?.value, query: { ...(q?.value as object | undefined), ...asked }, places, sent, invalid: [b, q].filter((x) => x && !x.ok).map((x) => x!.issue).join("; ") };
};
