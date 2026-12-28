import { z } from "zod";
import { MAX_FILE_BYTES } from "../plan/read";
import { ACTIONS, NEED_KINDS } from "../plan/plan";
import { NOTE_CODES } from "../plan/settle";

const Target = {
  projectId: z.string().min(1).max(64),
  /** The file as text. */
  file: z.string().min(1).max(MAX_FILE_BYTES),
  /** The server for new resources whose own server is not known here. */
  serverId: z.string().min(1).max(64).optional(),
};
export const ProjectFilePlanInputSchema = z.object(Target).strict();
export type ProjectFilePlanInput = z.infer<typeof ProjectFilePlanInputSchema>;

export const ProjectFileApplyInputSchema = z
  .object({
    ...Target,
    /** The `fingerprint` of the comparison that was confirmed. When the project or the file changed since, nothing is written. */
    fingerprint: z.string().min(16).max(128),
    /** What is deleted: `ref`s from `onlyHere`. Without it nothing is. */
    delete: z.array(z.string().min(3).max(100)).max(200).default([]),
  })
  .strict();
export type ProjectFileApplyInput = z.infer<typeof ProjectFileApplyInputSchema>;

const Kind = z.enum(["project", "environment", "app", "database"]);
export const ProjectFilePlanSchema = z.object({
  fingerprint: z.string(),
  /** Is there anything to write? */
  changes: z.boolean(),
  /** The project the file was exported from. */
  fileProject: z.string().nullable(),
  items: z.array(
    z.object({
      kind: Kind,
      ref: z.string().nullable(),
      environment: z.string().nullable(),
      name: z.string(),
      action: z.enum(ACTIONS),
      /** `null` = not set. Known secrets are hidden in both. */
      changes: z.array(z.object({ path: z.string(), from: z.string().nullable(), to: z.string().nullable() })),
      /** Differences the file does not change, and why. */
      notes: z.array(z.object({ code: z.enum(NOTE_CODES), path: z.string(), message: z.string().optional() })),
      /** Settings that are set here and that the file does not name. They stay. */
      kept: z.array(z.string()),
      /** Values that are not in the file and have to be entered. */
      needs: z.array(z.object({ kind: z.enum(NEED_KINDS), name: z.string() })),
    }),
  ),
  /** Not in the file. It stays unless its `ref` is given to be deleted. */
  onlyHere: z.array(z.object({ ref: z.string(), kind: z.enum(["app", "database", "task"]), environment: z.string(), name: z.string(), app: z.string().nullable() })),
});
export type ProjectFilePlan = z.infer<typeof ProjectFilePlanSchema>;

export const ProjectFileResultSchema = z.object({
  items: z.array(
    z.object({
      kind: Kind,
      environment: z.string().nullable(),
      name: z.string(),
      id: z.string().nullable(),
      status: z.enum(["created", "changed", "unchanged", "failed", "blocked"]),
      /** The settings that were written. */
      written: z.array(z.string()),
      problems: z.array(z.object({ paths: z.array(z.string()), error: z.string() })),
      /** What a change of the source took along (`git_token_cleared`, …). */
      warnings: z.array(z.string()),
    }),
  ),
  deleted: z.array(
    z.object({
      ref: z.string(),
      kind: z.enum(["app", "database", "task"]),
      name: z.string(),
      /** `skipped`: something before it failed, so nothing was deleted. */
      status: z.enum(["deleted", "failed", "skipped"]),
      error: z.string().optional(),
    }),
  ),
  /** Everything was written. When not, applying the same file again goes on with the rest. */
  complete: z.boolean(),
});
export type ProjectFileResult = z.infer<typeof ProjectFileResultSchema>;
