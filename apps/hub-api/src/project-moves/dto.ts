import { z } from "zod";
import { MoveAckSchema } from "../app-moves/dto";

/** What to do with a database's published host port on the new server: keep it, publish another, or none (internal only). */
export const DbPortChoiceSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("keep") }).strict(),
  z.object({ mode: z.literal("internal") }).strict(),
  z.object({ mode: z.literal("port"), port: z.number().int().min(1).max(65535) }).strict(),
]);

/** Read-only: what would move and what stops it. Nothing is changed. */
export const PreviewProjectMoveSchema = z
  .object({
    projectId: z.string().min(1).max(64),
    targetServerId: z.string().min(1).max(64),
    /** Needed only when the project's items sit on several servers: the move takes the items that are here. */
    sourceServerId: z.string().min(1).max(64).optional(),
    /** The risks the owner accepts for the apps' own moves (same list as one app's move). */
    acknowledge: MoveAckSchema.prefault({}),
    /** Per database id: what to do with its published host port on the new server (absent = keep the same port when it is free). */
    dbPorts: z.record(z.string().min(1).max(64), DbPortChoiceSchema).prefault({}),
  })
  .strict();
export type PreviewProjectMoveInput = z.infer<typeof PreviewProjectMoveSchema>;

export const StartProjectMoveSchema = PreviewProjectMoveSchema.extend({
  repointDns: z.boolean().default(false),
  /** Days the old copy is kept (the apps' source volumes, the old databases). */
  retainDays: z.number().int().min(0).max(90).default(7),
  /** Once the whole project has moved, build each Git app's running commit on the new server, so its next deploy finds a build cache there. */
  warmBuild: z.boolean().optional(),
  /** The project's exact name. */
  confirmName: z.string().min(1).max(128),
}).strict();
export type StartProjectMoveInput = z.infer<typeof StartProjectMoveSchema>;

/** The owner's undo of a failed move: the project's exact name, as for starting one. */
export const RollbackProjectMoveSchema = z.object({ confirmName: z.string().min(1).max(128) }).strict();
export type RollbackProjectMoveInput = z.infer<typeof RollbackProjectMoveSchema>;

/** The owner's note on a move (empty or null clears it) and the "dealt with" mark (a finished move only). */
export const AnnotateProjectMoveSchema = z
  .object({
    note: z.string().max(2000).nullable().optional(),
    complete: z.boolean().optional(),
  })
  .strict()
  .refine((d) => d.note !== undefined || d.complete !== undefined, { message: "provide note and/or complete" });
export type AnnotateProjectMoveInput = z.infer<typeof AnnotateProjectMoveSchema>;
