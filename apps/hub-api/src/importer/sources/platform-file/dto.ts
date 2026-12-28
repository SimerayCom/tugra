import { z } from "zod";
import { BRANCH, GIT_URL } from "../../../applications/dto";
import { guardedRecord } from "../../../common/zod-record";
import { MISSING_REASONS, NOTE_LEVELS, PLATFORM_FORMATS, type NoteCode } from "./model";
import { MAX_FILES, MAX_FILE_CHARS } from "./read";

export const PlatformFilePreviewSchema = z
  .object({
    /** Where the apps go. */
    serverId: z.string().min(1).max(64),
    environmentId: z.string().min(1).max(64),
    /** The platform's own file (`render.yaml`, `fly.toml`, `app.json` and Procfile, `railway.json`, a Zeabur template, the output of the Dokku command) and, if wanted, a `.env`. */
    files: z.array(z.object({ name: z.string().min(1).max(200), text: z.string().max(MAX_FILE_CHARS) }).strict()).min(1).max(MAX_FILES),
    /** The repository of the apps for which the file names none. */
    repository: GIT_URL.optional(),
    branch: BRANCH.optional(),
    /** The repository of one app, by the ref of the preview: apps that have nothing to do with each other are built from different ones. */
    repositories: guardedRecord(z.string().min(1).max(200), z.object({ url: GIT_URL, branch: BRANCH.optional() }).strict())
      .refine((r) => Object.keys(r).length <= 50, "too many entries")
      .optional(),
    /** The connected Git source that can read a private repository. */
    gitSourceId: z.string().min(1).max(64).optional(),
  })
  .strict();
export type PlatformFilePreviewInput = z.infer<typeof PlatformFilePreviewSchema>;

export const PlatformFileApplySchema = PlatformFilePreviewSchema.extend({
  /** The apps and databases to create, by the refs of the preview. */
  apps: z.array(z.string().min(1).max(200)).max(50),
  databases: z.array(z.string().min(1).max(200)).max(20),
}).strict();
export type PlatformFileApplyInput = z.infer<typeof PlatformFileApplySchema>;

const Note = z.object({ field: z.string(), code: z.enum(Object.keys(NOTE_LEVELS) as [NoteCode, ...NoteCode[]]), level: z.enum(["warn", "info"]) });
const Missing = z.object({ key: z.string(), reason: z.enum(MISSING_REASONS) });

/** Names only: no value of a variable is ever in it. */
export const PlatformFilePreviewViewSchema = z.object({
  format: z.enum(PLATFORM_FORMATS),
  apps: z.array(
    z.object({
      ref: z.string(),
      name: z.string(),
      role: z.enum(["web", "private", "worker", "static"]),
      image: z.string().nullable(),
      repository: z.string().nullable(),
      branch: z.string().nullable(),
      buildType: z.string().nullable(),
      port: z.number().nullable(),
      variables: z.array(z.string()),
      generated: z.array(z.string()),
      missing: z.array(Missing),
      databases: z.array(z.object({ key: z.string(), ref: z.string() })),
      volumes: z.array(z.string()),
      tasks: z.array(z.object({ name: z.string(), schedule: z.string() })),
      domains: z.array(z.string()),
      /** An app of this name is already in the environment: it is left alone. */
      exists: z.boolean(),
      needsRepository: z.boolean(),
      usable: z.boolean(),
    }),
  ),
  databases: z.array(z.object({ ref: z.string(), name: z.string(), engine: z.string(), version: z.string().nullable(), exists: z.boolean() })),
  notes: z.array(Note),
});
export type PlatformFilePreviewView = z.infer<typeof PlatformFilePreviewViewSchema>;

const Item = z.object({
  ref: z.string(),
  name: z.string(),
  status: z.enum(["created", "exists", "failed"]),
  id: z.string().optional(),
  error: z.string().optional(),
});
export const PlatformFileResultSchema = z.object({
  apps: z.array(Item.extend({ missing: z.array(Missing), problems: z.array(z.object({ field: z.string(), error: z.string() })) })),
  databases: z.array(Item),
});
export type PlatformFileResult = z.infer<typeof PlatformFileResultSchema>;
