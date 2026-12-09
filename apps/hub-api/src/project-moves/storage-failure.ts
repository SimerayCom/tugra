/**
 * Why a database backup (or the restore that reads it) failed against its S3 storage, read from the tail of the command's output. The move
 * names the storage and says in words whether it is FULL (quota), REFUSES the hub's credentials, or is just slow or unreachable (worth a
 * retry). Pure: only the classification leaves this file, never the output.
 */
export type StorageFailure = "quota" | "refused" | "timeout" | "unreachable" | "agent" | "disk" | "other";

const QUOTA = /quota|storage[_ ]?(limit|cap)|cap[_ ]?exceeded|MaxStorage|InsufficientStorage|EntityTooLarge|bucket (is )?full|\b507\b|exceed(s|ed)?[^\n]{0,30}(limit|capacity|storage)/i;
const REFUSED = /AccessDenied|Access Denied|Forbidden|\b403\b|InvalidAccessKeyId|SignatureDoesNotMatch|NoSuchBucket|InvalidBucketName|ExpiredToken|AllAccessDisabled|NotAuthorized|Unauthorized|\b401\b|InvalidToken/i;
const TIMEOUT = /timed? ?out|timeout|stalled|too slow|RequestTimeout|SlowDown/i;
const UNREACHABLE = /Could not resolve|resolve host|Connection (refused|reset)|Network is unreachable|No route to host|broken pipe|unexpected EOF|\b50[234]\b|Bad Gateway|Service Unavailable|SSL|certificate|TLS handshake/i;
/** A line a database's own client or dump tool wrote: its "access denied" is a database login, never the backup storage's. */
const DB_TOOL = /^\s*(mysqldump|mariadb-dump|mysql|mariadb|pg_dump|pg_restore|psql|mongodump|mongorestore|redis-cli|keydb-cli)\b/i;
const AGENT = /agent (is )?(offline|disconnected)|agent disconnected/i;
const DISK = /No space left on device|disk full/i;

export function classifyStorageFailure(tail: string | null | undefined): StorageFailure {
  const t = (tail ?? "").slice(-4000);
  if (AGENT.test(t)) return "agent";
  if (DISK.test(t)) return "disk";
  if (QUOTA.test(t)) return "quota";
  if (REFUSED.test(t.split("\n").filter((l) => !DB_TOOL.test(l)).join("\n"))) return "refused";
  if (TIMEOUT.test(t)) return "timeout";
  if (UNREACHABLE.test(t)) return "unreachable";
  return "other";
}

/** Only a failure that waiting can heal is worth another try. */
export const isRetryableStorageFailure = (k: StorageFailure): boolean => k === "timeout" || k === "unreachable" || k === "other";
