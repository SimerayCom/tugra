import type { Application } from "@prisma/client";
import { appVolumeName, type AppVolume } from "../deploy/deploy-script";
import { composeVolumes } from "../deploy/compose-script";
import { dumpItemName, parseComposeDumps, type ComposeDump } from "./compose-dumps";

/** A volume a backup covers: the name it is known by (and stored under), the path it is mounted at, and its real docker volume. */
export interface BackupVolume extends AppVolume {
  dockerName: string;
  /** Set on a compose service's database dump (named `dump-<service>`, no docker volume): see compose-dumps.ts. */
  dump?: ComposeDump;
}

/** A compose volume key that is safe as a path part of a backup (it names the backup's folder and object key). */
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/**
 * Which of a compose app's named volumes the owner chose to back up: the keys of its per-volume backup policies that are enabled
 * (a policy row is the owner's explicit choice, no row means "never chosen", a disabled row means "chosen out"). An existing
 * compose app has no such rows, so after an upgrade it backs up the same set as before (no volume), until the owner opts in.
 */
export function composeOptInOf(policies: ReadonlyArray<{ volumeName: string; enabled: boolean }>): ReadonlySet<string> {
  return new Set(policies.filter((p) => p.enabled).map((p) => p.volumeName));
}

/**
 * The volumes an app's backups cover. A plain app: its declared volumes (`tugra_appv_<id>_<name>`). A compose app (Tugra's own or
 * one adopted in place): the named volumes its compose file declares THAT THE OWNER OPTED INTO (`opts.composeOptIn`, see
 * composeOptInOf; none by default, so a compose app backs up no volume until chosen), under their real docker name (`<project>_<key>`,
 * or the explicit `name:`), mounted at the first path a service mounts them, then its database dumps (compose-dumps.ts, which are
 * an explicit setting of their own). `composeOptIn: "all"` lists every candidate (to validate a choice or show the choices). An
 * `external: true` volume belongs to something else and is never taken; bind mounts are not volumes.
 */
export function backupVolumesOf(
  app: Pick<Application, "id" | "source" | "composeFile" | "volumes"> & { composeAdopt?: unknown; composeDumps?: unknown },
  opts: { composeOptIn?: ReadonlySet<string> | "all" } = {},
): BackupVolume[] {
  if (app.source === "COMPOSE") {
    const chosen = opts.composeOptIn;
    const volumes = composeVolumes(app)
      .filter((v) => !v.external && KEY_RE.test(v.key) && (chosen === "all" || (chosen !== undefined && chosen.has(v.key))))
      .map((v) => ({ name: v.key, path: v.mounts[0]?.path ?? "", dockerName: v.dockerName }));
    const taken = new Set(volumes.map((v) => v.name));
    // the database dumps, after the volumes (a dump item never shadows a volume of the same name)
    const dumps = parseComposeDumps(app.composeDumps)
      .filter((d) => !taken.has(dumpItemName(d.service)))
      .map((d) => ({ name: dumpItemName(d.service), path: "", dockerName: "", dump: d }));
    return [...volumes, ...dumps];
  }
  const declared = Array.isArray(app.volumes) ? (app.volumes as unknown as AppVolume[]) : [];
  return declared.map((v) => ({ name: v.name, path: v.path, dockerName: appVolumeName(app, v.name) }));
}
