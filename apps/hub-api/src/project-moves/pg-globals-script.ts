import { dbContainerName, type DbSpec } from "../databases/database-script";
import { GPG_DECRYPT, gpgKeyExport } from "../backups/gpg-key";
import { backupPath } from "../backups/backup-script";
import { clusterDir } from "../backups/pg-cluster";
import { mcHostEnv, mcTarget, type DestinationSpec } from "../backups/destination";

/**
 * The roles of a Postgres cluster (and its other cluster-wide definitions) travel with a project move. A backup stores them beside the main
 * object (`<file>.d/globals.sql.gz[.gpg]`, from `pg_dumpall -g`); a restore into a database never applies them (an older backup would put
 * roles back to old passwords). A project move's copy is a brand-new cluster that keeps the source's login, so applying them is safe there:
 * every role but the login itself (it exists, with the same password) is created with its attributes and password hash and its memberships.
 *
 * Pure: shell lines and parsers.
 */

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;
const ROLE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;

const psql = (db: DbSpec, args: string, stdin = false): string =>
  `docker exec${stdin ? " -i" : ""} -e PGPASSWORD=${shq(db.credentials.password)} ${dbContainerName(db)} psql -X -q -At -U ${shq(db.credentials.username)} ${args}`;

/** The role names of a cluster (the built-in `pg_*` roles are left out), one `TUGRA_ROLE <name>` line each. */
export function roleListLines(db: DbSpec): string[] {
  const q = `select 'TUGRA_ROLE ' || rolname from pg_roles where rolname !~ '^pg_' order by 1`;
  return [`${psql(db, `-v ON_ERROR_STOP=1 -d ${shq(db.credentials.database)} -c ${shq(q)}`)} || { echo "TUGRA_UNREADABLE" >&2; exit 3; }`];
}

export function parseRoles(output: string): string[] {
  return output
    .split("\n")
    .map((l) => l.trim().split(" "))
    .filter((p) => p[0] === "TUGRA_ROLE" && p[1])
    .map((p) => p[1]);
}

/**
 * Apply the stored globals to the copy. The login's own statements are dropped (the copy has it already), everything else runs with errors
 * tolerated: a role that already exists is fine, a tablespace line fails harmlessly. Prints `TUGRA_GLOBALS none` when the backup has no
 * globals (an older backup), else `TUGRA_GLOBALS errors=<n>` (the lines that failed for another reason than "already exists").
 */
export function applyGlobalsLines(copy: DbSpec, storageDbId: string, filename: string, dest: DestinationSpec): string[] {
  const suffix = dest.encryption.enabled ? ".gz.gpg" : ".gz";
  const object = `${clusterDir(filename)}/globals.sql${suffix}`;
  const login = copy.credentials.username;
  const lines: string[] = [];
  const key = gpgKeyExport(dest);
  if (key) lines.push(key);
  let exists: string;
  let source: string;
  if (dest.type === "S3" && dest.s3) {
    const target = mcTarget(dest.s3, storageDbId, object);
    exists = `${mcHostEnv(dest.s3)} mc stat ${target} >/dev/null 2>&1`;
    source = `${mcHostEnv(dest.s3)} mc cat ${target}`;
  } else {
    const file = backupPath(storageDbId, object);
    exists = `[ -f ${shq(file)} ]`;
    source = `cat ${shq(file)}`;
  }
  const decode = `${source}${dest.encryption.enabled ? ` | ${GPG_DECRYPT}` : ""} | gunzip`;
  // the login's own CREATE / ALTER ROLE lines (any quoting), nothing else
  const drop = ROLE_NAME.test(login) ? `grep -v -E ${shq(`^(CREATE|ALTER) ROLE "?${login.replace(/[.\-]/g, "\\$&")}"?( |;)`)}` : `cat`;
  lines.push(
    `${exists} || { echo "TUGRA_GLOBALS none"; exit 0; }`,
    // what fails for another reason than "already exists" is counted (a tablespace line, a grant to a role that is not there); the text is never kept
    `__err=$(set +e; ${decode} | ${drop} | ${psql(copy, `-v ON_ERROR_STOP=0 -d postgres -f -`, true)} 2>&1 >/dev/null | grep 'ERROR:' | grep -vc 'already exists' || true)`,
    `echo "TUGRA_GLOBALS errors=\${__err:-0}"`,
  );
  return lines;
}

/** `none` | the number of lines that failed for a reason other than "already exists". */
export function parseGlobals(output: string): "none" | { errors: number } | null {
  const m = /TUGRA_GLOBALS (none|errors=(\d+))/.exec(output);
  if (!m) return null;
  return m[1] === "none" ? "none" : { errors: Number(m[2]) };
}
