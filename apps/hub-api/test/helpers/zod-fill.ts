import type { ZodTypeAny } from "zod";
import { kindOf } from "./tenant-world";

/** Values for fields that do not name a resource; the first one a field accepts is used. */
const PLAIN = [
  "x", "tenant-test", "example.com", "https://example.com/x", "x@example.com", "203.0.114.7", "8080", "/data", "TENANT_TEST", "0 0 1 1 *", "postgres:16", "2027-01-01T00:00:00.000Z", "a".repeat(40), "a".repeat(64),
  "supersecret123", "00000000-0000-4000-8000-000000000000", "1g", "10m", "123456", "git@example.com:a/b.git", "data", "v1.0.0",
  // Formats with a name of their own; each is only reached by a field that refuses all of the above.
  "app.example.com", "a".repeat(32), "a".repeat(16), `sha256:${"a".repeat(64)}`, "EUR", "#aabbcc", "0644", "644", "app:s1/a1", "database:s1/d1", "service:s1/v1", "volume:s1/v1", "database:s1:d1", "volume:s1:v1:data", "app:s1/a1:data", "s1/v1",
  "02:00", "Europe/Istanbul",
  1, 5, 60, 1024, 8080, 100_000, 0.5, 0, true, false, null, {}, [],
];
const NAMES = new Set(["id", "ids", "resourceId", "resourceIds", "itemId", "itemIds"]);
const PLACES: Record<string, string> = { app: "app", application: "app", apps: "app", server: "server", database: "database", db: "database", project: "project", monitor: "monitor", environment: "environment", team: "team" };

/** What an object needs beyond its fields being valid one by one ("give one of these", "the end after the start"): the first that makes it valid is added. */
const TOGETHER: Record<string, unknown>[] = [
  { image: "nginx:1.27" }, { target: "https://example.com" }, { description: "x" }, { name: "x" }, { timezone: "UTC" },
  { startsAt: "2027-01-01T00:00:00.000Z", endsAt: "2027-01-02T00:00:00.000Z" }, { source: { endpoint: "https://a.example.com" }, destination: { endpoint: "https://b.example.com" } },
  { apiToken: "x" }, { type: "LOCAL" },
];
const merged = (a: unknown, b: unknown): unknown =>
  a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) ? { ...a, ...Object.fromEntries(Object.entries(b).map(([k, v]) => [k, merged((a as Record<string, unknown>)[k], v)])) } : b;

type Def = { type: string; shape?: Record<string, ZodTypeAny>; innerType?: ZodTypeAny; element?: ZodTypeAny; in?: ZodTypeAny; out?: ZodTypeAny; options?: ZodTypeAny[]; entries?: Record<string, string>; values?: unknown[]; valueType?: ZodTypeAny; keyType?: ZodTypeAny; items?: ZodTypeAny[]; getter?: () => ZodTypeAny };
const def = (s: ZodTypeAny): Def => (s as unknown as { _zod: { def: Def } })._zod.def;
const accepts = (s: ZodTypeAny, v: unknown): boolean => {
  try {
    return s.safeParse(v).success;
  } catch {
    return false;
  }
};

/** An object inside a schema can hold an id even when every field above it is optional. */
function namesResource(s: ZodTypeAny, name: string, depth = 0): boolean {
  if (depth > 8) return false;
  if (kindOf(name) || NAMES.has(name)) return true;
  const d = def(s);
  if (d.shape) return Object.entries(d.shape).some(([k, v]) => namesResource(v, k, depth + 1));
  const inner = [d.innerType, d.element, d.in, d.out, d.valueType, ...(d.options ?? []), ...(d.type === "lazy" && d.getter ? [d.getter()] : [])];
  return inner.some((i) => i !== undefined && namesResource(i, "", depth + 1));
}

/** `ask` is given the kind of resource and where in the value it stands, and answers with an id. `variant` walks unions and enums. `leaveOut`: fields that are not sent. */
export function fill(schema: ZodTypeAny, variant: number, ask: (kind: string, at: string) => string, leaveOut?: ReadonlySet<string>): { ok: boolean; value: unknown; issue?: string } {
  const walk = (s: ZodTypeAny, name: string, at: string, beside: Record<string, unknown>, all: boolean): unknown => {
    const d = def(s);
    const next = (i: ZodTypeAny) => walk(i, name, at, beside, all);
    switch (d.type) {
      case "object": {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(d.shape ?? {})) {
          if (leaveOut?.has(k)) continue;
          if (!all && accepts(v, undefined) && !namesResource(v, k)) continue;
          const value = walk(v, k, at ? `${at}.${k}` : k, out, all);
          if (value !== undefined) out[k] = value;
        }
        return out;
      }
      case "optional": case "nullable": case "default": case "prefault": case "readonly": case "catch": case "nonoptional":
        return next(d.innerType!);
      case "pipe": {
        if (def(d.in!).type === "transform") return next(d.out!);
        const value = next(d.in!);
        // A rule after the transform is the pipe's, not its input's.
        return typeof value !== "string" || kindOf(name) || accepts(s, value) ? value : (PLAIN.find((v) => accepts(s, v)) ?? value);
      }
      case "lazy":
        return next(d.getter!());
      case "array":
        return [walk(d.element!, name, `${at}[]`, beside, all)];
      case "tuple":
        return (d.items ?? []).map((i) => walk(i, name, `${at}[]`, beside, all));
      case "record":
        return namesResource(d.valueType!, "") || !accepts(s, {}) ? { [def(d.keyType!).type === "enum" ? Object.values(def(d.keyType!).entries!)[0] : String(PLAIN.find((v) => typeof v === "string" && accepts(d.keyType!, v)) ?? "x")]: walk(d.valueType!, "", `${at}{}`, beside, all) } : {};
      case "union":
        return next(d.options![variant % d.options!.length]);
      case "enum": {
        const values = Object.values(d.entries ?? {});
        return values[variant % values.length];
      }
      case "literal":
        return d.values?.[0];
      default: {
        const beside1 = Object.values(beside).map((v) => PLACES[String(v).toLowerCase()]).find(Boolean);
        const kind = (NAMES.has(name) || name === "targetId" ? (beside1 ?? (name === "targetId" ? "server" : null)) : null) ?? kindOf(name) ?? (NAMES.has(name) ? "server" : null);
        if (kind && (d.type === "string" || d.type === "any" || d.type === "unknown")) return ask(kind, at);
        return PLAIN.find((v) => accepts(s, v)) ?? "x";
      }
    }
  };
  let first: { value: unknown; issue?: string } | null = null;
  for (const all of [false, true]) {
    const value = walk(schema, "", "", {}, all);
    const parsed = schema.safeParse(value);
    if (parsed.success) return { ok: true, value };
    for (const more of TOGETHER) {
      const fuller = merged(value, more);
      if (accepts(schema, fuller)) return { ok: true, value: fuller };
    }
    first ??= { value, issue: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  }
  return { ok: false, ...first! };
}

/** How many variants reach every branch of the unions and enums in a schema. */
export function variants(schema: ZodTypeAny): number {
  let most = 1;
  const seen = new Set<ZodTypeAny>();
  const visit = (s?: ZodTypeAny): void => {
    if (!s || seen.has(s)) return;
    seen.add(s);
    const d = def(s);
    if (d.options) most = Math.max(most, d.options.length);
    if (d.entries) most = Math.max(most, Math.min(Object.keys(d.entries).length, 6));
    for (const i of [d.innerType, d.element, d.in, d.out, d.valueType, ...(d.options ?? []), ...(d.items ?? []), ...Object.values(d.shape ?? {})]) visit(i);
  };
  visit(schema);
  return most;
}
