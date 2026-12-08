import { dbContainerName, type DbSpec } from "../databases/database-script";

/**
 * Extensions of a Postgres database (pgvector, PostGIS, pg_trgm…) and the question a move has to answer: does the new database's image
 * provide them? (pure: shell lines and parsers.) The copy runs the image of the source, so the answer is yes by construction when both servers
 * hold the same image; a floating tag that moved since the source pulled it can differ, so the target's image is asked what it ships.
 */

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;
const sqlLit = (v: string): string => `'${v.replaceAll("'", "''")}'`;
/** Extensions and schemas are plain identifiers; anything else is not carried (it would be an injection into the create statement). */
const PLAIN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;

export interface WantedExtension {
  name: string;
  version: string;
  schema: string;
}

const psql = (db: DbSpec, args: string): string =>
  `docker exec -e PGPASSWORD=${shq(db.credentials.password)} ${dbContainerName(db)} psql -X -q -At -v ON_ERROR_STOP=1 -U ${shq(db.credentials.username)} ${args}`;

/** On the SOURCE: the extensions of every database (plpgsql, which every cluster has, left out) and the id of the image the container runs. */
export function sourceExtensionLines(db: DbSpec): string[] {
  const list = `select datname from pg_database where not datistemplate and datallowconn order by 1`;
  const q = `select 'TUGRA_EXT ' || current_database() || ' ' || extname || ' ' || extversion || ' ' || n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where extname <> 'plpgsql' order by extname`;
  return [
    `echo "TUGRA_IMG $(docker inspect --format '{{.Image}}' ${dbContainerName(db)} 2>/dev/null)"`,
    `__dbs=$(${psql(db, `-d ${shq(db.credentials.database)} -c ${shq(list)}`)}) || { echo "TUGRA_UNREADABLE" >&2; exit 3; }`,
    `for __d in $__dbs; do case "$__d" in ''|*[!A-Za-z0-9_.-]*) echo "TUGRA_BAD_DB_NAME" >&2; exit 4;; esac; ${psql(db, `-d "$__d" -c ${shq(q)}`)} || exit 3; done`,
  ];
}

/**
 * On the TARGET: the id of the image (pulled first when the server lacks it: the database needs it there anyway) and the extensions it ships,
 * read from a throwaway container with no network and no data.
 */
export function targetImageLines(image: string): string[] {
  const ref = shq(image);
  return [
    `__id=$(docker image inspect --format '{{.Id}}' ${ref} 2>/dev/null || true)`,
    `[ -n "$__id" ] || { docker pull -q ${ref} >/dev/null 2>&1 || true; __id=$(docker image inspect --format '{{.Id}}' ${ref} 2>/dev/null || true); }`,
    `[ -n "$__id" ] || { echo "TUGRA_NO_IMAGE" >&2; exit 5; }`,
    `echo "TUGRA_IMG $__id"`,
    `docker run --rm --network none --entrypoint sh ${ref} -c 'ls /usr/share/postgresql/*/extension/*.control /usr/local/share/postgresql/extension/*.control 2>/dev/null' | sed 's#.*/##; s#\\.control$##; s#^#TUGRA_AVAIL #'`,
  ];
}

export interface SourceExtensions {
  imageId: string;
  /** Extension name -> versions and schemas it is installed with, over every database of the cluster. */
  byDb: Record<string, WantedExtension[]>;
}

export function parseSourceExtensions(output: string): SourceExtensions {
  const out: SourceExtensions = { imageId: "", byDb: {} };
  for (const line of output.split("\n")) {
    const p = line.trim().split(" ");
    if (p[0] === "TUGRA_IMG") out.imageId = p[1] ?? "";
    else if (p[0] === "TUGRA_EXT" && p.length >= 5) (out.byDb[p[1]] ??= []).push({ name: p[2], version: p[3], schema: p[4] });
  }
  return out;
}

export function parseTargetImage(output: string): { imageId: string; available: string[] } {
  const available: string[] = [];
  let imageId = "";
  for (const line of output.split("\n")) {
    const p = line.trim().split(" ");
    if (p[0] === "TUGRA_IMG") imageId = p[1] ?? "";
    else if (p[0] === "TUGRA_AVAIL" && p[1]) available.push(p[1]);
  }
  return { imageId, available };
}

/** The extension names a cluster needs (every database), without duplicates. */
export const wantedNames = (src: SourceExtensions): string[] => [...new Set(Object.values(src.byDb).flatMap((l) => l.map((e) => e.name)))].sort();

/**
 * Does the target's image provide what the source's databases use? `ok` with the same image id (identical by construction), otherwise
 * by the extension files the target's image ships. `missing` names the extensions it lacks.
 */
export function judgeExtensions(src: SourceExtensions, target: { imageId: string; available: string[] }): { ok: boolean; missing: string[]; sameImage: boolean } {
  const wanted = wantedNames(src);
  if (wanted.length === 0) return { ok: true, missing: [], sameImage: false };
  const sameImage = !!src.imageId && src.imageId === target.imageId;
  if (sameImage) return { ok: true, missing: [], sameImage };
  const have = new Set(target.available);
  const missing = wanted.filter((n) => !have.has(n));
  return { ok: missing.length === 0, missing, sameImage };
}

/** The statement that creates one extension where the source had it (the default schema needs no clause). */
const inSchema = (e: WantedExtension): string =>
  e.schema === "public" || e.schema === "pg_catalog" ? `create extension if not exists "${e.name}"` : `create schema if not exists "${e.schema}"; create extension if not exists "${e.name}" with schema "${e.schema}"`;

/**
 * On the COPY, before its data is restored: the extensions of the source's main database must be available, then they are created in it
 * (their schema first), so they exist before any data or object that uses them. A missing one stops with its name (exit 6), a failed create
 * with exit 7. The other databases of the cluster get theirs from their own dumps.
 */
export function createExtensionsLines(copy: DbSpec, wanted: WantedExtension[]): string[] {
  const safe = wanted.filter((e) => PLAIN.test(e.name) && PLAIN.test(e.schema));
  if (safe.length !== wanted.length) return [`echo "TUGRA_EXT_UNSAFE: an extension or schema name is not a plain identifier" >&2`, `exit 8`];
  if (safe.length === 0) return [];
  const main = `-d ${shq(copy.credentials.database)}`;
  const names = safe.map((e) => sqlLit(e.name)).join(", ");
  return [
    `__have=$(${psql(copy, `${main} -c ${shq(`select name from pg_available_extensions where name in (${names}) order by name`)}`)}) || { echo "TUGRA_UNREADABLE" >&2; exit 3; }`,
    ...safe.map((e) => `printf '%s\\n' "$__have" | grep -qx ${shq(e.name)} || { echo "TUGRA_EXT_MISSING ${e.name}" >&2; exit 6; }`),
    ...safe.map((e) => `${psql(copy, `${main} -c ${shq(inSchema(e))}`)} >/dev/null || { echo "TUGRA_EXT_FAILED ${e.name}" >&2; exit 7; }`),
    `echo "TUGRA_EXT_READY ${safe.length}"`,
  ];
}
