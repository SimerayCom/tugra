import type { BackupDestination, DestType } from "./types";

export function destTypeLabel(t: DestType): string {
  return t === "S3" ? "S3 / R2" : t === "SFTP" ? "SFTP" : "Local disk";
}

/** Short, human summary of where backups land (bucket + prefix, or user@host and directory). */
export function destSummary(d: BackupDestination): string {
  if (d.type === "LOCAL") return "Local disk";
  const path =
    d.type === "SFTP"
      ? `${d.sftpUsername}@${d.sftpHost}${d.sftpPort && d.sftpPort !== 22 ? `:${d.sftpPort}` : ""} · ${d.sftpPath}`
      : [d.s3Bucket, d.s3Prefix].filter(Boolean).join("/");
  return `${path}${d.encryptionEnabled ? " · encrypted" : ""}`;
}

/** The destinations a resource of `teamId` may back up to: its own team's, and those of a team the user manages (canWrite). */
export function usableDestinations(all: readonly BackupDestination[], teamId: string | undefined): BackupDestination[] {
  return all.filter((d) => d.teamId === teamId || d.canWrite);
}
