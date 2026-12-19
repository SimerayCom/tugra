import type { Application } from "@prisma/client";
import { appVolumeName, type AppVolume } from "../deploy/deploy-script";
import { composeVolumes } from "../deploy/compose-script";

/** A volume a backup covers: the name it is known by (and stored under), the path it is mounted at, and its real docker volume. */
export interface BackupVolume extends AppVolume {
  dockerName: string;
}

/** A compose volume key that is safe as a path part of a backup (it names the backup's folder and object key). */
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/**
 * The volumes an app's backups cover. A plain app: its declared volumes (`tugra_appv_<id>_<name>`). A compose app (Tugra's own or
 * one adopted in place): every named volume its compose file declares, under its real docker name (`<project>_<key>`, or the
 * explicit `name:`), mounted at the first path a service mounts it. An `external: true` volume belongs to something else and is
 * never taken; bind mounts are not volumes.
 */
export function backupVolumesOf(app: Pick<Application, "id" | "source" | "composeFile" | "volumes"> & { composeAdopt?: unknown }): BackupVolume[] {
  if (app.source === "COMPOSE") {
    return composeVolumes(app)
      .filter((v) => !v.external && KEY_RE.test(v.key))
      .map((v) => ({ name: v.key, path: v.mounts[0]?.path ?? "", dockerName: v.dockerName }));
  }
  const declared = Array.isArray(app.volumes) ? (app.volumes as unknown as AppVolume[]) : [];
  return declared.map((v) => ({ name: v.name, path: v.path, dockerName: appVolumeName(app, v.name) }));
}
