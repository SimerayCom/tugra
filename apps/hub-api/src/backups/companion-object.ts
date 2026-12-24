/**
 * A backup's main object (the dump) may have small companion objects stored beside it, in the folder the Postgres cluster backup already
 * uses (`<file>.d/`, created private: mode 0700 and 0600), so deleting a backup removes them and its size counts them: the MySQL / MariaDB accounts and grants, the Redis /
 * KeyDB ACL users. Each is gzip'ed and, on an encrypted destination, gpg'ed like the main object.
 *
 * Pure (no I/O): shell lines only.
 */
import { mcHostEnv, mcTarget, type DestinationSpec } from "./destination";
import { GPG_DECRYPT, GPG_ENCRYPT, gpgKeyExport } from "./gpg-key";
import { clusterDir } from "./pg-cluster";
import { sftpCat, sftpCommit, sftpExists, sftpStore } from "./sftp-script";

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** Where one companion object (`<file>.d/<name>.gz[.gpg]`) lives and how to read it. */
export interface CompanionObject {
  /** Exit 0 when the object exists. */
  exists: string;
  /** Writes the stored bytes. */
  cat: string;
  /** The object name with its suffixes. */
  stored: string;
}

export function companionObject(dest: DestinationSpec, nsId: string, filename: string, name: string): CompanionObject {
  const stored = `${name}.gz${dest.encryption.enabled ? ".gpg" : ""}`;
  if (dest.type === "S3" && dest.s3) {
    const target = `${mcTarget(dest.s3, nsId, clusterDir(filename))}/${stored}`;
    const env = mcHostEnv(dest.s3);
    return { exists: `${env} mc stat ${target} >/dev/null 2>&1`, cat: `${env} mc cat ${target}`, stored };
  }
  if (dest.type === "SFTP" && dest.sftp) {
    const key = `${nsId}/${clusterDir(filename)}/${stored}`;
    return { exists: `${sftpExists(dest.sftp, key)} >/dev/null 2>&1`, cat: sftpCat(dest.sftp, key), stored };
  }
  const path = `/etc/tugra/backups/${nsId}/${clusterDir(filename)}/${stored}`;
  return { exists: `[ -f ${shq(path)} ]`, cat: `cat ${shq(path)}`, stored };
}

/** Lines that store `producer`'s output as a companion object (gzip, gpg when the destination is encrypted), then print the whole backup's size. */
export function companionUploadLines(dest: DestinationSpec, nsId: string, filename: string, name: string, producer: string, sizeLines: string[]): string[] {
  const enc = dest.encryption.enabled ? ` | ${GPG_ENCRYPT}` : "";
  const stored = `${name}.gz${dest.encryption.enabled ? ".gpg" : ""}`;
  const lines: string[] = [];
  const key = gpgKeyExport(dest);
  if (key) lines.push(key);
  if (dest.type === "S3" && dest.s3) {
    const target = `${mcTarget(dest.s3, nsId, clusterDir(filename))}/${stored}`;
    lines.push(`${mcHostEnv(dest.s3)} bash -o pipefail -c ${shq(`${producer} | gzip${enc} | mc --quiet pipe ${target}`)}`);
  } else if (dest.type === "SFTP" && dest.sftp) {
    const key = `${nsId}/${clusterDir(filename)}/${stored}`;
    lines.push(sftpStore(dest.sftp, key, `${producer} | gzip${enc}`), sftpCommit(dest.sftp, key));
  } else {
    const dir = `/etc/tugra/backups/${nsId}/${clusterDir(filename)}`;
    // a companion holds password hashes: a private directory and a private file, whatever the host's umask and whether or not the dump is encrypted
    lines.push(`(umask 077; mkdir -p -m 700 ${shq(dir)})`, `(umask 077; ${producer} | gzip${enc} > ${shq(`${dir}/${stored}`)})`);
  }
  return [...lines, ...sizeLines];
}

/** Decode chain of a companion object: its stored bytes, gpg, gunzip. */
export function companionDecode(dest: DestinationSpec, obj: CompanionObject): string {
  return [obj.cat, ...(dest.encryption.enabled ? [GPG_DECRYPT] : []), "gunzip"].join(" | ");
}
