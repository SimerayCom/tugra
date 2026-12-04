/**
 * The backup passphrase never rides as an argument (`/proc/<pid>/cmdline` is readable by every user of the host): a script exports it
 * ({@link gpgKeyExport}; the script itself is a private file on the host) and every gpg reads it from fd 3. A script that forgot the export
 * fails loudly (`:?`) instead of encrypting with an empty passphrase.
 */
import type { DestinationSpec } from "./destination";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

export const GPG_KEY_FD = `--passphrase-fd 3`;
export const GPG_KEY_IN = `3<<<"\${TUGRA_GPG_KEY:?the backup passphrase is not set}"`;

/** The line that hands a passphrase to a script's gpg stages. */
export const gpgKeyExportOf = (key: string): string => `export TUGRA_GPG_KEY=${shq(key)}`;

/** {@link gpgKeyExportOf} for a destination; null when it is not encrypted. */
export function gpgKeyExport(dest: DestinationSpec): string | null {
  return dest.encryption.enabled ? gpgKeyExportOf(dest.encryption.key) : null;
}

export const GPG_ENCRYPT = `gpg --batch --yes ${GPG_KEY_FD} --symmetric --cipher-algo AES256 ${GPG_KEY_IN}`;
export const GPG_DECRYPT = `gpg --batch --yes ${GPG_KEY_FD} --decrypt ${GPG_KEY_IN}`;
