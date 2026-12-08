import { buildDumpUploadScript, decodeChain, storedObjectSourceCmd } from "../backups/backup-script";
import type { DestinationSpec } from "../backups/destination";
import { gpgKeyExport } from "../backups/gpg-key";

/**
 * "Retire from Coolify" for a server Tugra has taken over (Coolify hub takeover, lane G): the scripts that run on the COOLIFY HOST.
 *
 * Order is the point (3 Dec 2026, done by hand on 19 servers first):
 *  1. Backup: Coolify's database (`pg_dump -Fc`) and its SSH keys + `.env` are written next to Coolify (/root/tugra-backups) AND uploaded
 *     to the owner's encrypted destination; the upload is read back, decrypted and compared by sha256 before anything else happens.
 *  2. Archive: the server's row is marked the way Coolify itself marks a server moved away (`server_metadata.transfer`), it is
 *     force-disabled with sentinel, metrics, traffic analytics, automatic updates and image scans off, its name gets a "[Tugra] " prefix,
 *     and its proxy gets `force_stop` (one click in Coolify would otherwise start coolify-proxy again and take ports 80/443).
 *     Nothing is deleted: deleting (even soft-deleting) a server lets Coolify's CleanupStuckedResources → DeleteResourceJob reach the
 *     server's volumes. The row's state before is kept so the archive can be undone exactly.
 *
 * Every value that reaches SQL is either validated against a strict pattern here or travels base64 and is decoded by Postgres itself.
 */

export const RETIRE_ROOT = "/root/tugra-backups/coolify-retire";
const COOLIFY_DB = "coolify-db";
const UUID_RE = /^[a-z0-9]{20,40}$/;
const TUGRA_ID_RE = /^c[a-z0-9]{20,32}$/;
const STAMP_RE = /^\d{8}T\d{6}Z$/;
const NS_RE = /^[A-Za-z0-9][A-Za-z0-9/_-]{0,120}$/;

/** What the backup is made of, in this order. */
export const RETIRE_BACKUP_FILES = ["coolify-db.dump", "coolify-ssh.tar"] as const;
export type RetireBackupFile = (typeof RETIRE_BACKUP_FILES)[number];

export const RT = {
  row: "TUGRA_RT_ROW ",
  file: "TUGRA_RT_FILE ",
  verify: "TUGRA_RT_VERIFY ",
  archived: "TUGRA_RT_ARCHIVED",
  undone: "TUGRA_RT_UNDONE",
} as const;

export class RetireInputError extends Error {}

function assertUuid(uuid: string): void {
  if (!UUID_RE.test(uuid)) throw new RetireInputError("invalid coolify server uuid");
}

/** A UTC stamp for the backup folder and object names: 20261203T091000Z. */
export function retireStamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** The object name of a backup file in the destination (gzip, and gpg when the destination encrypts). */
export function retireObjectName(stamp: string, file: RetireBackupFile, dest: DestinationSpec): string {
  return `${stamp}-${file}.gz${dest.encryption.enabled ? ".gpg" : ""}`;
}

const psql = (sql: string): string =>
  `docker exec -i ${COOLIFY_DB} psql -X -q -At -v ON_ERROR_STOP=1 -U coolify -d coolify <<'TUGRA_RT_SQL'\n${sql}\nTUGRA_RT_SQL`;

const SETTINGS = ["force_disabled", "is_sentinel_enabled", "is_metrics_enabled", "is_traffic_analytics_enabled", "is_auto_security_updates_enabled", "is_image_scan_enabled"] as const;
export type RetireSetting = (typeof SETTINGS)[number];

/** The server's row as it is now: everything the archive changes, so it can be put back. Read-only transaction; no secret column is read. */
export function buildRetireReadScript(uuid: string): string {
  assertUuid(uuid);
  const settings = SETTINGS.map((c) => `'${c}', st.${c}`).join(", ");
  return psql(
    [
      "begin transaction read only;",
      // Postgres wraps base64 every 76 characters: the newlines are taken out so the row is one marker line
      `select '${RT.row}' || translate(encode(convert_to(json_build_object('id', s.id, 'uuid', s.uuid, 'name', s.name, 'ip', s.ip, 'port', s.port, 'user', s.user, 'deleted', s.deleted_at is not null,`,
      `  'metadata', s.server_metadata, 'proxy', s.proxy, 'keyUuid', k.uuid, 'settings', json_build_object(${settings}))::text, 'UTF8'), 'base64'), E'\\n', '')`,
      "from servers s left join private_keys k on k.id = s.private_key_id left join server_settings st on st.server_id = s.id",
      `where s.uuid = '${uuid}';`,
      "rollback;",
    ].join("\n"),
  );
}

export interface RetireRow {
  id: number;
  uuid: string;
  name: string;
  ip: string;
  port?: number | null;
  user?: string | null;
  deleted: boolean;
  metadata: unknown;
  proxy: unknown;
  keyUuid: string | null;
  settings: Partial<Record<RetireSetting, boolean | null>>;
}

/** The row from {@link buildRetireReadScript}'s output, or null when there is none (or more than one, which a uuid never gives). */
export function parseRetireRow(output: string): RetireRow | null {
  const lines = output.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith(RT.row));
  if (lines.length !== 1) return null;
  try {
    const v = JSON.parse(Buffer.from(lines[0].slice(RT.row.length).replace(/\s+/g, ""), "base64").toString("utf8")) as RetireRow;
    if (typeof v.id !== "number" || typeof v.uuid !== "string" || typeof v.name !== "string") return null;
    return { ...v, settings: v.settings ?? {}, keyUuid: typeof v.keyUuid === "string" ? v.keyUuid : null };
  } catch {
    return null;
  }
}

/**
 * The backup: both files are written to a fresh folder next to Coolify, measured (size + sha256 of the raw bytes), uploaded to the
 * destination and read back through the same decode chain a restore uses; the hub compares every `verify` sha with its `file` sha.
 */
export function buildRetireBackupScript(stamp: string, nsId: string, dest: DestinationSpec): string {
  if (!STAMP_RE.test(stamp) || !NS_RE.test(nsId)) throw new RetireInputError("invalid backup name");
  if (dest.type !== "S3" || !dest.s3) throw new RetireInputError("the backup needs an S3 destination");
  const dir = `${RETIRE_ROOT}/${stamp}`;
  const lines = [
    "set -e",
    "set -o pipefail",
    "umask 077",
    ...(gpgKeyExport(dest) ? [gpgKeyExport(dest)!] : []),
    `mkdir -p ${dir}`,
    `docker exec ${COOLIFY_DB} pg_dump -U coolify -d coolify -Fc > ${dir}/coolify-db.dump`,
    // the SSH keys Coolify holds and its own .env (APP_KEY): the two things a restored Coolify cannot do without
    `set -- ssh; [ -f /data/coolify/source/.env ] && set -- "$@" source/.env; tar -C /data/coolify -cf ${dir}/coolify-ssh.tar "$@"`,
    ...RETIRE_BACKUP_FILES.map((f) => `echo "${RT.file}${f} $(stat -c %s ${dir}/${f}) $(sha256sum ${dir}/${f} | cut -d' ' -f1)"`),
  ];
  for (const f of RETIRE_BACKUP_FILES) {
    const name = retireObjectName(stamp, f, dest);
    // each upload is its own `set -e` block (buildDumpUploadScript), run in a subshell so its options cannot leak into the next. Its stored-object
    // check is off: the SHA-256 readback below is the stronger proof, and a destination that will not answer a stat must not block retirement
    lines.push(`( ${buildDumpUploadScript(`cat ${dir}/${f}`, nsId, name, dest, null, { verifyStored: false }).split("\n").join("\n  ")}\n) >/dev/null`);
    lines.push(`echo "${RT.verify}${f} $(${decodeChain(dest, storedObjectSourceCmd(dest, nsId, name), { gzip: true })} | sha256sum | cut -d' ' -f1)"`);
  }
  return lines.join("\n");
}

export interface RetireBackupResult {
  files: Array<{ file: RetireBackupFile; bytes: number; sha256: string; verified: boolean }>;
  /** Every file was read back from the destination with the very sha it was written with. */
  ok: boolean;
}

export function parseRetireBackup(output: string): RetireBackupResult {
  const written = new Map<string, { bytes: number; sha256: string }>();
  const read = new Map<string, string>();
  for (const raw of output.split("\n")) {
    const l = raw.replace(/\r$/, "");
    let m = /^TUGRA_RT_FILE (\S+) (\d+) ([0-9a-f]{64})$/.exec(l);
    if (m) written.set(m[1], { bytes: Number(m[2]), sha256: m[3] });
    m = /^TUGRA_RT_VERIFY (\S+) ([0-9a-f]{64})$/.exec(l);
    if (m) read.set(m[1], m[2]);
  }
  const files = RETIRE_BACKUP_FILES.filter((f) => written.has(f)).map((f) => {
    const w = written.get(f) as { bytes: number; sha256: string };
    return { file: f, bytes: w.bytes, sha256: w.sha256, verified: read.get(f) === w.sha256 };
  });
  return { files, ok: files.length === RETIRE_BACKUP_FILES.length && files.every((f) => f.verified && f.bytes > 0) };
}

/**
 * The archive, in ONE statement block: exactly one live row must match, or nothing is written (an exception rolls the block back).
 * The marker names the Tugra server it went to, so a later look at Coolify says where the server is now.
 */
export function buildRetireArchiveScript(uuid: string, tugraServerId: string): string {
  assertUuid(uuid);
  if (!TUGRA_ID_RE.test(tugraServerId)) throw new RetireInputError("invalid tugra server id");
  const off = SETTINGS.map((c) => `${c} = ${c === "force_disabled" ? "true" : "false"}`).join(", ");
  return psql(
    [
      "do $tugra$",
      "declare n int; sid bigint;",
      "begin",
      `  select id into sid from servers where uuid = '${uuid}' and deleted_at is null;`,
      "  get diagnostics n = row_count;",
      "  if n <> 1 then raise exception 'tugra: no single live server row'; end if;",
      "  update servers set",
      "    name = case when name like '[Tugra] %' then name else '[Tugra] ' || name end,",
      "    server_metadata = (coalesce(server_metadata::jsonb, '{}'::jsonb) || jsonb_build_object('transfer', jsonb_build_object('status', 'transferred', 'to', 'Tugra',",
      `      'tugra_server_id', '${tugraServerId}', 'at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))))::json,`,
      "    proxy = (coalesce(proxy::jsonb, '{}'::jsonb) || '{\"force_stop\": true}'::jsonb)::json",
      "  where id = sid;",
      `  update server_settings set ${off} where server_id = sid;`,
      "  get diagnostics n = row_count;",
      "  if n <> 1 then raise exception 'tugra: no single settings row'; end if;",
      "end",
      "$tugra$;",
      `select '${RT.archived}';`,
    ].join("\n"),
  );
}

/** Undo the archive from the row as it was before: name, metadata and proxy exactly, the settings flag by flag. */
export function buildRetireUndoScript(before: RetireRow): string {
  assertUuid(before.uuid);
  const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v ?? null), "utf8").toString("base64");
  const text = (v: unknown): string => `convert_from(decode('${b64(v)}', 'base64'), 'UTF8')`;
  const json = (v: unknown): string => `nullif(${text(v)}::jsonb, 'null'::jsonb)::json`;
  const flag = (c: RetireSetting): string => {
    const v = before.settings[c];
    return `${c} = ${v === true ? "true" : v === false ? "false" : "null"}`;
  };
  return psql(
    [
      "do $tugra$",
      "declare n int;",
      "begin",
      `  update servers set name = (${text(before.name)})::jsonb #>> '{}', server_metadata = ${json(before.metadata)}, proxy = ${json(before.proxy)}`,
      `  where uuid = '${before.uuid}' and deleted_at is null;`,
      "  get diagnostics n = row_count;",
      "  if n <> 1 then raise exception 'tugra: no single live server row'; end if;",
      // Coolify's connection check sets both to false on a disabled server; it checks them again itself after this
      `  update server_settings set ${SETTINGS.map(flag).join(", ")}, is_reachable = true, is_usable = true where server_id = ${Math.trunc(before.id)};`,
      "end",
      "$tugra$;",
      `select '${RT.undone}';`,
    ].join("\n"),
  );
}

/** Did the archive (or undo) script reach its end marker? */
export const reachedMarker = (output: string, marker: string): boolean => output.split("\n").some((l) => l.replace(/\r$/, "").trim() === marker);
