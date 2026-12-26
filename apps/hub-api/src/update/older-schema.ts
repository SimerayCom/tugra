import { Prisma, type PrismaClient } from "@prisma/client";

type Columns = ReadonlyMap<string, ReadonlySet<string>>;
type Field = (typeof Prisma.dmmf.datamodel.models)[number]["fields"][number];

/** What a column the database does not have yet reads as: its default when that is a plain value, else empty. */
function absentValue(f: Field): unknown {
  if (f.isList) return Array.isArray(f.default) ? [...f.default] : [];
  const d = f.default as unknown;
  if (d === undefined || d === null || typeof d === "object") return null;
  return f.type === "Json" && typeof d === "string" ? JSON.parse(d) : d;
}

/** Per model: null when its table is not there, else the fields the database has and what the others read as. Models that match are left out. */
export function olderModels(have: Columns): Map<string, null | { select: Record<string, true>; absent: Record<string, unknown> }> {
  const out = new Map<string, null | { select: Record<string, true>; absent: Record<string, unknown> }>();
  for (const m of Prisma.dmmf.datamodel.models) {
    const cols = have.get(m.dbName ?? m.name);
    if (!cols) {
      out.set(m.name, null);
      continue;
    }
    const fields = m.fields.filter((f) => f.kind !== "object");
    const missing = fields.filter((f) => !cols.has(f.dbName ?? f.name));
    if (missing.length === 0) continue;
    out.set(m.name, {
      select: Object.fromEntries(fields.filter((f) => !missing.includes(f)).map((f) => [f.name, true as const])),
      absent: Object.fromEntries(missing.map((f) => [f.name, absentValue(f)])),
    });
  }
  return out;
}

const READS = new Set(["findMany", "findFirst", "findUnique", "findFirstOrThrow", "findUniqueOrThrow"]);

/**
 * A client that can read a database an OLDER release migrated: columns and tables this release adds are not asked for and read as their
 * defaults. Reads only; every other operation goes through as it is (and the update check's connection is read-only anyway).
 */
export async function readsOlderSchema<T extends PrismaClient>(prisma: T): Promise<T> {
  const rows = await prisma.$queryRaw<{ t: string; c: string }[]>`select table_name::text as t, column_name::text as c from information_schema.columns where table_schema = current_schema()`;
  const have = new Map<string, Set<string>>();
  for (const r of rows) have.set(r.t, (have.get(r.t) ?? new Set()).add(r.c));
  const older = olderModels(have);
  if (older.size === 0) return prisma;
  return prisma.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const o = older.get(model);
          if (o === undefined || !READS.has(operation)) return query(args);
          if (o === null) {
            if (operation === "findMany") return [];
            if (operation.endsWith("OrThrow")) throw new Error(`${model} is not in this database yet`);
            return null;
          }
          const a = (args ?? {}) as { select?: Record<string, unknown>; include?: Record<string, unknown> };
          const { include, ...rest } = a;
          const asked = a.select;
          const select = asked ? Object.fromEntries(Object.entries(asked).filter(([k]) => !(k in o.absent))) : { ...o.select, ...(include ?? {}) };
          const fill = asked ? Object.fromEntries(Object.entries(o.absent).filter(([k]) => asked[k])) : o.absent;
          const res: unknown = await query({ ...rest, select } as never);
          if (Array.isArray(res)) return res.map((r) => ({ ...fill, ...(r as object) }));
          return res ? { ...fill, ...(res as object) } : res;
        },
      },
    },
  }) as unknown as T;
}
