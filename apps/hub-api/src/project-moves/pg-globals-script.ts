import { dbContainerName, type DbSpec } from "../databases/database-script";
import { sftpCat, sftpExists } from "../backups/sftp-script";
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

/**
 * The role names of a cluster (the built-in `pg_*` roles are left out), one `TUGRA_ROLE <hex name>` line each and `TUGRA_ROLES <n>` last. Names
 * travel as hex, so a role named with spaces, quotes or a newline comes back exactly, and the count line tells a complete list from one the
 * agent's output limit cut.
 */
export function roleListLines(db: DbSpec): string[] {
  const hex = `encode(convert_to(rolname::text, 'UTF8'), 'hex')`;
  // ONE statement (a psql older than 15 prints only the last result of a multi-statement -c)
  const q = `select l from (select 'TUGRA_ROLE ' || ${hex} as l, 0 as k from pg_roles where rolname !~ '^pg_' union all select 'TUGRA_ROLES ' || count(*), 1 from pg_roles where rolname !~ '^pg_') x order by k, l`;
  return [`${psql(db, `-v ON_ERROR_STOP=1 -d ${shq(db.credentials.database)} -c ${shq(q)}`)} || { echo "TUGRA_UNREADABLE" >&2; exit 3; }`];
}

/** What makes a role the same role on two clusters (each one a short digest; the values themselves never leave the database). */
export interface RoleFacts {
  attributes: string;
  memberships: string;
  password: string;
  settings: string;
}

/**
 * One `TUGRA_RD <hex name> <attributes> <memberships> <password> <settings>` line per role (the built-in `pg_*` roles left out) and
 * `TUGRA_RDS <n>` last. Every field after the name is a digest computed by the database: the attributes (superuser, login, create db, create
 * role, inherit, replication, bypass RLS, connection limit, valid-until), the memberships (which roles it is a member of, with the admin
 * option), the password verifier and the per-role settings. Two clusters have the same role when all four digests match.
 */
export function roleFactsLines(db: DbSpec): string[] {
  const hex = `encode(convert_to(r.rolname::text, 'UTF8'), 'hex')`;
  const attrs = `md5(concat_ws('|', r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin, r.rolreplication, r.rolbypassrls, r.rolconnlimit, coalesce(r.rolvaliduntil::text, '')))`;
  const members = `md5(coalesce((select string_agg(g.rolname::text || ':' || m.admin_option::text, ',' order by g.rolname::text) from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid), ''))`;
  const password = `md5(coalesce((select a.rolpassword from pg_authid a where a.oid = r.oid), ''))`;
  const settings = `md5(coalesce((select string_agg(coalesce(d.datname::text, '') || ':' || s.setconfig::text, ';' order by coalesce(d.datname::text, ''), s.setconfig::text) from pg_db_role_setting s left join pg_database d on d.oid = s.setdatabase where s.setrole = r.oid), ''))`;
  const q =
    `select l from (select 'TUGRA_RD ' || ${hex} || ' ' || ${attrs} || ' ' || ${members} || ' ' || ${password} || ' ' || ${settings} as l, 0 as k from pg_roles r where r.rolname !~ '^pg_' ` +
    `union all select 'TUGRA_RDS ' || count(*), 1 from pg_roles where rolname !~ '^pg_') x order by k, l`;
  return [`${psql(db, `-v ON_ERROR_STOP=1 -d ${shq(db.credentials.database)} -c ${shq(q)}`)} || { echo "TUGRA_UNREADABLE" >&2; exit 3; }`];
}

/** The facts of every role of a complete answer, by name; null for one that is cut off, malformed or whose count does not match. */
export function parseRoleFacts(output: string): Map<string, RoleFacts> | null {
  if (output.includes("…(truncated)")) return null;
  const out = new Map<string, RoleFacts>();
  let count: number | null = null;
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("TUGRA_RD")) continue;
    const r = /^TUGRA_RD ((?:[0-9a-f]{2})+) ([0-9a-f]{32}) ([0-9a-f]{32}) ([0-9a-f]{32}) ([0-9a-f]{32})$/.exec(line);
    const c = /^TUGRA_RDS (\d+)$/.exec(line);
    if (r) out.set(Buffer.from(r[1], "hex").toString("utf8"), { attributes: r[2], memberships: r[3], password: r[4], settings: r[5] });
    else if (c) count = Number(c[1]);
    else return null;
  }
  return count === out.size ? out : null;
}

export interface RoleDifferences {
  /** Roles the source has and the copy does not. */
  missing: string[];
  /** Roles both have whose attributes, memberships, password or settings differ, with which of them. */
  differs: Array<{ role: string; what: Array<keyof RoleFacts> }>;
}

/** Compare the roles that had to be carried (the login is left out by the caller: it is made by the image). */
export function compareRoleFacts(wanted: string[], source: Map<string, RoleFacts>, copy: Map<string, RoleFacts>): RoleDifferences {
  const out: RoleDifferences = { missing: [], differs: [] };
  for (const name of wanted) {
    const a = source.get(name);
    const b = copy.get(name);
    if (!a) continue; // the source no longer has it: nothing to carry
    if (!b) {
      out.missing.push(name);
      continue;
    }
    const what = (["attributes", "memberships", "password", "settings"] as const).filter((k) => a[k] !== b[k]);
    if (what.length > 0) out.differs.push({ role: name, what: [...what] });
  }
  return out;
}

/** The role names of a complete answer; null for one that is cut off, malformed or whose count does not match. */
export function parseRoles(output: string): string[] | null {
  if (output.includes("…(truncated)")) return null;
  const names: string[] = [];
  let count: number | null = null;
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("TUGRA_ROLE")) continue;
    const r = /^TUGRA_ROLE ((?:[0-9a-f]{2})+)$/.exec(line);
    const c = /^TUGRA_ROLES (\d+)$/.exec(line);
    if (r) names.push(Buffer.from(r[1], "hex").toString("utf8"));
    else if (c) count = Number(c[1]);
    else return null;
  }
  return count === names.length ? names : null;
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
  } else if (dest.type === "SFTP" && dest.sftp) {
    exists = `${sftpExists(dest.sftp, `${storageDbId}/${object}`)} >/dev/null 2>&1`;
    source = sftpCat(dest.sftp, `${storageDbId}/${object}`);
  } else {
    const file = backupPath(storageDbId, object);
    exists = `[ -f ${shq(file)} ]`;
    source = `cat ${shq(file)}`;
  }
  const decode = `${source}${dest.encryption.enabled ? ` | ${GPG_DECRYPT}` : ""} | gunzip`;
  // the login's own CREATE / ALTER ROLE lines (any quoting), nothing else
  const drop = ROLE_NAME.test(login) ? `grep -v -E ${shq(`^(CREATE|ALTER) ROLE "?${login.replace(/[.\-]/g, "\\$&")}"?( |;)`)}` : `cat`;
  // the replay session keeps its statements out of the server log: `ALTER ROLE … PASSWORD '<verifier>'` would otherwise be logged by a cluster
  // that sets log_statement, and again, in full, by the error log of a statement that fails
  const quiet = `printf 'set log_statement = none;\\nset log_min_duration_statement = -1;\\nset log_min_error_statement = panic;\\nset log_statement_stats = off;\\nset pg_stat_statements.track = none;\\n'`;
  lines.push(
    `${exists} || { echo "TUGRA_GLOBALS none"; exit 0; }`,
    // what fails for another reason than "already exists" is counted, one per error block (a name with a newline makes a two-line message); the text is never kept
    `__err=$(set +e; { ${quiet}; ${decode} | ${drop}; } | ${psql(copy, `-v ON_ERROR_STOP=0 -d postgres -f -`, true)} 2>&1 >/dev/null | awk '/ERROR:/ { if (open && !ok) n++; open = 1; ok = 0 } /already exists/ { ok = 1 } END { if (open && !ok) n++; print n + 0 }' || true)`,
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
