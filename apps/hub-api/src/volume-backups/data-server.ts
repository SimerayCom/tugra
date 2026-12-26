import { ConflictException } from "@nestjs/common";
import type { Application } from "@prisma/client";

/** The server whose disk holds an app's volumes: the one a clustered app is kept on, else the app's own. null: a clustered app whose server is not recorded yet. */
export function dataServerOf(app: Pick<Application, "serverId" | "clusterId" | "constraintServerId">): string | null {
  return app.clusterId ? app.constraintServerId : app.serverId;
}

export const NO_DATA_SERVER = "the server that holds this app's data is not recorded yet; deploy the app, which finds it, then try again";

/** The same, for work that must not guess: another server has no such volume, or an old copy of it. */
export function requireDataServer(app: Pick<Application, "serverId" | "clusterId" | "constraintServerId">): string {
  const id = dataServerOf(app);
  if (!id) throw new ConflictException({ statusCode: 409, message: NO_DATA_SERVER, code: "data_server_unknown" });
  return id;
}

/** The server whose disk holds a LOCAL backup's file. No stamp: the app's own server. */
export function backupHostOf(b: { hostServerId?: string | null }, app: Pick<Application, "serverId">): string {
  return b.hostServerId ?? app.serverId;
}

/** What the row of a new backup says about where its file is: only a file on the disk of another server than the app's own needs a stamp. */
export function backupHostStamp(offServer: boolean, dataServerId: string, app: Pick<Application, "serverId">): { hostServerId?: string } {
  return !offServer && dataServerId !== app.serverId ? { hostServerId: dataServerId } : {};
}

/** Older rows do not say whether the copy had files. A tar.gz of an empty folder is about 100 bytes, encrypted about 180. */
const EMPTY_ARCHIVE_BYTES = 120n;
const EMPTY_ENCRYPTED_BYTES = 200n;

/** Did this backup hold files? An older row that is too small to tell counts as empty. */
export function heldFiles(b: { emptyVolume?: boolean | null; sizeBytes: bigint | null; filename: string }): boolean {
  if (b.emptyVolume != null) return !b.emptyVolume;
  return b.sizeBytes === null || b.sizeBytes > (b.filename.endsWith(".gpg") ? EMPTY_ENCRYPTED_BYTES : EMPTY_ARCHIVE_BYTES);
}
