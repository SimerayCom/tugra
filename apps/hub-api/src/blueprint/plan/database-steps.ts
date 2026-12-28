import { BackupConfigSchema, BaseBackupConfigSchema, VerifyConfigSchema } from "../../backups/dto";
import { normalizeTags } from "../../common/tags";
import { ENGINES, resolveImage, type DbEngine } from "../../databases/database-script";
import * as dto from "../../databases/dto";
import { z } from "zod";
import type { Obj } from "../export/blueprint";
import { PlanProblem, step, type Kind, type Next, type Step } from "./settle";
import { DATABASE_LEAVES } from "./values";

const list = (v: unknown): unknown => v ?? [];
const only = (o: Obj): Obj => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** Which of the three the restore tests are set to, when the file names only one of `mode` and `enabled`. */
function modeOf(next: Next): unknown {
  const mode = next.changed("restoreTests.mode");
  if (mode !== undefined) return mode ?? "default";
  const enabled = next.changed("restoreTests.enabled");
  if (enabled !== undefined) return enabled === true ? "on" : "off";
  return next("restoreTests.mode") ?? (next("restoreTests.enabled") === true ? "on" : "default");
}

const STEPS: Step[] = [
  step(["image"], z.string().min(1).max(255), (n) => n("image"), (s, u, id, i) => s.databases.setImage(u, id, i), { whileNew: true }),
  step(["tags"], z.array(z.string().max(40)).max(50), (n) => list(n("tags")), (s, u, id, i) => s.databases.setTags(u, id, i)),
  step(["icon"], dto.SetIconKeySchema, (n) => ({ iconKey: n.changed("icon") }), (s, u, id, i) => s.databases.setIconKey(u, id, i.iconKey)),
  step(["hostPort"], dto.SetDatabasePortSchema, (n) => ({ hostPort: n.changed("hostPort") }), (s, u, id, i) => s.databases.setPort(u, id, i.hostPort)),
  step(["aliases"], z.array(z.string().max(63)).max(20), (n) => list(n("aliases")), (s, u, id, i) => s.databases.setNetworkAliases(u, id, i)),
  step(["volumes"], dto.SetDatabaseVolumesSchema, (n) => ({ volumes: list(n("volumes")) }), (s, u, id, i) => s.databases.setVolumes(u, id, i.volumes)),
  step(["tls"], z.boolean(), (n) => n("tls") ?? false, (s, u, id, i) => s.databases.setSsl(u, id, i)),
  step(
    ["healthCommand", "limits.memoryMb", "limits.cpus"],
    dto.SetDatabaseLimitsSchema,
    // what is left out would be cleared
    (n) => ({ healthCmd: n("healthCommand") ?? null, memoryMb: n("limits.memoryMb") ?? null, cpus: n("limits.cpus") ?? null }),
    (s, u, id, i) => s.databases.setLimits(u, id, i),
  ),
  step(
    ["backups.enabled", "backups.everyHours", "backups.schedule", "backups.keep", "backups.keepDays", "backups.maxSizeGb", "backups.destination"],
    BackupConfigSchema,
    (n, ctx) => {
      const destination = n.changed("backups.destination");
      return only({
        enabled: n("backups.enabled") ?? false,
        intervalHours: n("backups.everyHours"), // left out it would be cleared
        cron: n.changed("backups.schedule"), retention: n.changed("backups.keep"), retentionDays: n.changed("backups.keepDays"), maxSizeGb: n.changed("backups.maxSizeGb"),
        destinationId: destination === undefined || destination === null ? destination : ctx.idOf("destination", String(destination)),
      });
    },
    (s, u, id, i) => s.backups.setSchedule(u, id, i),
  ),
  step(
    ["restoreTests.enabled", "restoreTests.mode", "restoreTests.everyHours", "restoreTests.schedule"],
    VerifyConfigSchema,
    (n) => {
      const mode = modeOf(n);
      return only({ enabled: mode === "on", mode, intervalHours: n("restoreTests.everyHours"), cron: n.changed("restoreTests.schedule") });
    },
    (s, u, id, i) => s.backups.setVerifySchedule(u, id, i),
  ),
  step(
    ["pointInTime.baseBackups", "pointInTime.everyHours", "pointInTime.schedule"],
    BaseBackupConfigSchema,
    (n) => {
      // they belong to point-in-time recovery, which is turned on on the page of the database: that restarts it
      if (n("pointInTime.enabled") !== true) throw new PlanProblem("by_hand");
      const cron = n("pointInTime.schedule") ?? null;
      return only({ enabled: n("pointInTime.baseBackups") ?? false, intervalHours: n("pointInTime.everyHours"), cron });
    },
    (s, u, id, i) => s.backups.setBaseBackupSchedule(u, id, i),
  ),
];

function volumes(v: unknown): unknown {
  const read = dto.SetDatabaseVolumesSchema.safeParse({ volumes: v });
  return read.success ? read.data.volumes : v;
}

export const DATABASE_KIND: Kind = {
  leaves: DATABASE_LEAVES,
  steps: STEPS,
  madeWith: new Set(["server", "engine", "version"]),
  notWritten: {
    server: "fixed",
    engine: "fixed",
    version: "fixed", // another version needs the data to go with it
    login: "fixed",
    appendOnly: "by_hand",
    "pointInTime.enabled": "by_hand",
    variables: "follows",
  },
  spelling: {
    tags: (v) => (Array.isArray(v) && v.every((t) => typeof t === "string") ? normalizeTags(v) : v),
    aliases: (v) => (Array.isArray(v) ? [...new Set(v.map((a) => (typeof a === "string" ? a.trim().toLowerCase() : a)))] : v),
    volumes,
  },
};

export const isEngine = (v: unknown): v is DbEngine => typeof v === "string" && Object.hasOwn(ENGINES, v);

/** The settings of a database that was just made. */
export function newDatabase(engine: DbEngine, version: string, database: string): Obj {
  return {
    engine,
    version,
    image: resolveImage(engine, version),
    login: { user: "tugra", database },
    tls: false,
    appendOnly: false,
    backups: { enabled: false, keep: 7 },
    restoreTests: { enabled: false },
    pointInTime: { enabled: false, baseBackups: false },
  };
}
