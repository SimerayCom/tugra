import { PROBE_NAME } from "../common/compose-members";
import { dbContainerName, type DbSpec } from "../databases/database-script";
import type { ExtEntry } from "./pg-inspect-script";

/**
 * Extensions of a Postgres database (pgvector, PostGIS, pg_trgm…) and the question a move has to answer: will the copy have them AT THE SAME
 * VERSION, in the same schema? (pure: shell lines and parsers.) The restore (`pg_restore --clean`) drops every extension of the archive and
 * creates it again with `CREATE EXTENSION`, which installs the image's DEFAULT version. So an extension survives a move unchanged only when
 * the new image's default version is the one the source has installed, and a move whose image would change it is stopped before anything is
 * copied (the owner runs `ALTER EXTENSION … UPDATE` on the source, or moves with the image the source runs). The image is asked what it
 * ships: its control files name the default version and, for an extension that fixes it, the schema.
 */

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;
const sqlLit = (v: string): string => `'${v.replaceAll("'", "''")}'`;
/** Extensions, versions and schemas are plain identifiers; anything else is not carried (it would be an injection into the create statement). */
const PLAIN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;

const psql = (db: DbSpec, args: string): string =>
  `docker exec -e PGPASSWORD=${shq(db.credentials.password)} ${dbContainerName(db)} psql -X -q -At -v ON_ERROR_STOP=1 -U ${shq(db.credentials.username)} ${args}`;

/** The shell that lists the extensions of the control files matching `globs`: `TUGRA_AVAIL <name> <default version|-> <fixed schema|->`. */
export function controlReaderScript(globs: string[]): string {
  return [
    `for f in ${globs.join(" ")}; do`,
    `  [ -f "$f" ] || continue`,
    `  n=$(basename "$f" .control)`,
    `  v=$(sed -n "s/^default_version[ ]*=[ ]*'\\([^']*\\)'.*/\\1/p" "$f" | head -n 1)`,
    `  s=$(sed -n "s/^schema[ ]*=[ ]*'\\{0,1\\}\\([A-Za-z0-9_.-]*\\)'\\{0,1\\}.*/\\1/p" "$f" | head -n 1)`,
    `  echo "TUGRA_AVAIL $n \${v:--} \${s:--}"`,
    `done`,
  ].join("\n");
}

/**
 * On the TARGET: the id of the image (pulled first when the server lacks it: the database needs it there anyway) and, from its control
 * files, every extension it ships with its default version and fixed schema (`-` when it has none), read in a throwaway container with no
 * network and no data. A name with an odd character is not listed, so it reads as not shipped.
 */
export function targetImageLines(image: string): string[] {
  const ref = shq(image);
  const inner = controlReaderScript(["/usr/share/postgresql/*/extension/*.control", "/usr/local/share/postgresql/extension/*.control"]);
  return [
    `__id=$(docker image inspect --format '{{.Id}}' ${ref} 2>/dev/null || true)`,
    `[ -n "$__id" ] || { docker pull -q ${ref} >/dev/null 2>&1 || true; __id=$(docker image inspect --format '{{.Id}}' ${ref} 2>/dev/null || true); }`,
    `[ -n "$__id" ] || { echo "TUGRA_NO_IMAGE" >&2; exit 5; }`,
    `echo "TUGRA_IMG $__id"`,
    `docker run --rm ${PROBE_NAME} --network none --entrypoint sh ${ref} -c ${shq(inner)}`,
  ];
}

export interface ShippedExtension {
  defaultVersion: string | null;
  /** The schema the extension insists on (its control file's `schema`), or null when it can be created in any. */
  fixedSchema: string | null;
}

export function parseTargetImage(output: string): { imageId: string; shipped: Map<string, ShippedExtension> } {
  const shipped = new Map<string, ShippedExtension>();
  let imageId = "";
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    const img = /^TUGRA_IMG (\S+)$/.exec(line);
    if (img) imageId = img[1];
    const m = /^TUGRA_AVAIL (\S+) (\S+) (\S+)$/.exec(line);
    if (m) shipped.set(m[1], { defaultVersion: m[2] === "-" ? null : m[2], fixedSchema: m[3] === "-" ? null : m[3] });
  }
  return { imageId, shipped };
}

export interface ExtensionVerdict {
  ok: boolean;
  /** Not shipped by the image at all. */
  missing: string[];
  /** Shipped, but its default version (what a restore installs) is not the installed one, or its schema is fixed to another. `name installed>default`. */
  differs: string[];
}

/** The distinct extensions of a whole cluster (every database), each name once with the version and schema it has: the facts a move needs. */
export function wantedExtensions(byDb: Map<string, ExtEntry[]>): ExtEntry[] {
  const out = new Map<string, ExtEntry>();
  for (const list of byDb.values()) for (const e of list) if (e.name !== "plpgsql") out.set(`${e.name}\u0000${e.version}\u0000${e.schema}`, e);
  return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));
}

/** Does the image provide every extension at the version, and in the schema, the source has it? */
export function judgeExtensions(wanted: ExtEntry[], shipped: Map<string, ShippedExtension>): ExtensionVerdict {
  const missing: string[] = [];
  const differs: string[] = [];
  for (const e of wanted) {
    const s = shipped.get(e.name);
    if (!s) missing.push(e.name);
    else if (s.defaultVersion !== e.version) differs.push(`${e.name} ${e.version}>${s.defaultVersion ?? "?"}`);
    else if (s.fixedSchema !== null && s.fixedSchema !== e.schema) differs.push(`${e.name} in ${e.schema}>${s.fixedSchema}`);
  }
  return { ok: missing.length === 0 && differs.length === 0, missing: [...new Set(missing)], differs: [...new Set(differs)] };
}

/**
 * On the COPY (running, empty), before any data is restored: every extension of the whole cluster must be available at exactly the version the
 * source has installed (missing: exit 6 and its name; another default version: exit 9), then the main database gets its own, in their schemas,
 * so they exist before any data or object that uses them. The restore will drop and create them again at that same version. The other
 * databases of the cluster are created by the restore; their extensions come from their own dumps and the comparison checks each one's version.
 */
export function createExtensionsLines(copy: DbSpec, wantedAll: ExtEntry[], mainDb: ExtEntry[]): string[] {
  const bad = [...wantedAll, ...mainDb].some((e) => !PLAIN.test(e.name) || !PLAIN.test(e.schema) || !PLAIN.test(e.version));
  if (bad) return [`echo "TUGRA_EXT_UNSAFE: an extension, version or schema name is not a plain identifier" >&2`, `exit 8`];
  if (wantedAll.length === 0) return [];
  const names = [...new Set(wantedAll.map((e) => e.name))].map(sqlLit).join(", ");
  const main = `-d ${shq(copy.credentials.database)}`;
  return [
    `__have=$(${psql(copy, `${main} -c ${shq(`select name || ' ' || coalesce(default_version, '-') from pg_available_extensions where name in (${names}) order by name`)}`)}) || { echo "TUGRA_UNREADABLE" >&2; exit 3; }`,
    ...wantedAll.map(
      (e) =>
        `printf '%s\\n' "$__have" | grep -qx ${shq(`${e.name} ${e.version}`)} || { if printf '%s\\n' "$__have" | grep -q ${shq(`^${e.name} `)}; then echo "TUGRA_EXT_VERSION ${e.name}" >&2; exit 9; else echo "TUGRA_EXT_MISSING ${e.name}" >&2; exit 6; fi; }`,
    ),
    // An extension may need another one (pgrouting needs postgis; a name that sorts first does not come first): each pass creates what it can,
    // what failed is tried again after the others, and a pass that creates nothing ends it, naming the first one left.
    ...(mainDb.length === 0
      ? []
      : [
          `__todo="${mainDb.map((e) => `${e.name}|${e.schema}|${e.version}`).join(" ")}"`,
          `__pass=0`,
          `while [ -n "$__todo" ] && [ $__pass -lt ${mainDb.length} ]; do`,
          `  __left=""`,
          `  for __e in $__todo; do`,
          `    __n=\${__e%%|*}; __r=\${__e#*|}; __s=\${__r%%|*}; __v=\${__r#*|}`,
          `    __sql="create extension if not exists \\"$__n\\" version '$__v'"`,
          `    [ "$__s" = public ] || [ "$__s" = pg_catalog ] || __sql="create schema if not exists \\"$__s\\"; create extension if not exists \\"$__n\\" with schema \\"$__s\\" version '$__v'"`,
          `    ${psql(copy, `${main} -c "$__sql"`)} >/dev/null 2>&1 || __left="$__left $__e"`,
          `  done`,
          `  [ "$__left" = " $__todo" ] || [ "$__left" = "$__todo" ] && break`,
          `  __todo=\${__left# }; __pass=$((__pass+1))`,
          `done`,
          `[ -z "$__todo" ] || { echo "TUGRA_EXT_FAILED \${__todo%%|*}" >&2; exit 7; }`,
        ]),
    `echo "TUGRA_EXT_READY ${mainDb.length}"`,
  ];
}
