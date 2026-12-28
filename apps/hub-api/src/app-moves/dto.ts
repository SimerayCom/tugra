import { z } from "zod";
import { APP_MOVE_ACKS, APP_MOVE_PHASES } from "@tugra/shared";
import { WARM_BUILD_REASONS, WARM_BUILD_STATES } from "./warm-build";

/** The risks an operator can accept explicitly for a move (each one a documented consequence, not a toggle). */
export const MoveAckSchema = z
  .object({
    hostMounts: z.boolean().default(false), // host bind-mount DATA is not transferred
    externalVolumes: z.boolean().default(false), // compose name:/external: volumes are not transferred
    dropPrivilegedOptions: z.boolean().default(false), // OWNER-only: clears allowPrivilegedDockerOptions + dockerOptions
    dropGpus: z.boolean().default(false),
    resetCpuset: z.boolean().default(false),
    hostPortChanged: z.boolean().default(false), // plain hostPort busy on target -> reallocated
    domainChanges: z.boolean().default(false), // magic domain changes/dropped, or custom domain DNS must be repointed
    mongoReplicaSet: z.boolean().default(false), // project move: a MongoDB replica set is moved to one node
    mysqlOrphanDefiners: z.boolean().default(false), // project move: objects of a definer nobody has belong to the application login
  })
  .strict();
export type MoveAckInput = z.infer<typeof MoveAckSchema>;

export const MoveAppPreflightSchema = z
  .object({
    targetServerId: z.string().min(1).max(64),
    acknowledge: MoveAckSchema.prefault({}),
    probeLink: z.boolean().default(false), // run one real 16 MiB relay transfer source->target
  })
  .strict();
export type MoveAppPreflightInput = z.infer<typeof MoveAppPreflightSchema>;

export const StartAppMoveSchema = z
  .object({
    targetServerId: z.string().min(1).max(64),
    acknowledge: MoveAckSchema.prefault({}),
    repointDns: z.boolean().default(false),
    archiveRetainDays: z.number().int().min(0).max(90).default(7),
    confirmName: z.string().min(1).max(128),
    // matrix row 97 (opt-in): the volumes are copied once while the app still runs, and only what changed travels while it is stopped
    shortOutage: z.boolean().optional(),
    // opt-in: once the move is over, build the running commit on the new server so the next deploy finds a build cache there
    warmBuild: z.boolean().optional(),
  })
  .strict();
export type StartAppMoveInput = z.infer<typeof StartAppMoveSchema>;

const BlockerSchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
  /** True when the blocker is an acknowledgement the operator can tick (cleared by `acknowledge.<ack>`). */
  ack: z.boolean().optional(),
});

export const MoveAppPreflightResultSchema = z.object({
  ok: z.boolean(), // no hard blocker and every required acknowledgement given
  blockers: z.array(BlockerSchema),
  warnings: z.array(z.object({ code: z.string(), details: z.record(z.string(), z.unknown()).optional() })),
  requiredAcks: z.array(z.enum(APP_MOVE_ACKS)),
  plan: z.object({
    cheap: z.boolean(), // NEW app / nothing to move: config flip only
    volumes: z.array(
      z.object({
        name: z.string(),
        dockerName: z.string(),
        kind: z.enum(["app", "compose"]),
        sizeBytes: z.number().int().nullable(),
        state: z.enum(["move", "absent_skip", "external_skip"]),
      }),
    ),
    totalBytes: z.number().int(),
    partBytes: z.number().int(),
    estimatedParts: z.number().int(),
    sourceStagingFreeBytes: z.number().int().nullable(),
    targetFreeBytes: z.number().int().nullable(),
    estimatedDowntimeSec: z.object({ low: z.number().int(), high: z.number().int() }),
    domain: z.object({ kind: z.string(), from: z.string().nullable(), to: z.string().nullable() }),
    hostPort: z.object({ from: z.number().int().nullable(), to: z.number().int().nullable() }),
    targetIp: z.string().nullable(),
    link: z.object({ ok: z.boolean(), mbps: z.number().nullable() }).nullable(),
    /** What happens to the app's image: it travels as it runs (`carry`), is built again (`build`), is pulled by the target (`pull`) or nothing is known (`none`). Null for a never-deployed app. */
    image: z.object({ mode: z.enum(["carry", "build", "pull", "none"]), sizeBytes: z.number().int().nullable(), buildHost: z.enum(["source", "target"]).nullable().optional() }).nullable().optional(),
  }),
});
export type MoveAppPreflightResult = z.infer<typeof MoveAppPreflightResultSchema>;

export const AppMoveVolumeViewSchema = z.object({
  name: z.string(),
  state: z.string(),
  sizeBytes: z.number().int().nullable(),
  parts: z.number().int(),
  partsDone: z.number().int(),
  bytesDone: z.number().int(),
});

/** What a rollback that did not finish left behind, with the owner's step-by-step instructions made from it (rollbackSteps). */
export const RollbackReportSchema = z.object({
  /** The failure that made the move roll back (a failureReason code). */
  cause: z.string().nullable(),
  remaining: z.array(z.object({ kind: z.string(), server: z.string().optional(), name: z.string().optional() })),
  steps: z.array(z.object({ code: z.string(), server: z.string(), name: z.string(), command: z.string() })),
});

export const AppMoveViewSchema = z.object({
  id: z.string(),
  appId: z.string(),
  appName: z.string(),
  phase: z.enum(APP_MOVE_PHASES),
  prevStatus: z.string(),
  sourceServerId: z.string(),
  targetServerId: z.string(),
  volumes: z.array(AppMoveVolumeViewSchema),
  progress: z.object({ volumeIndex: z.number().int(), volumeCount: z.number().int(), bytesDone: z.number().int(), bytesTotal: z.number().int() }),
  warnings: z.array(z.object({ code: z.string(), details: z.record(z.string(), z.unknown()).optional() })),
  failureReason: z.string().nullable(),
  failurePhase: z.enum(APP_MOVE_PHASES).nullable(),
  deploymentId: z.string().nullable(),
  cutoverAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
  archiveUntil: z.string().datetime().nullable(),
  sourcePurgedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  canCancel: z.boolean(),
  needsAttention: z.boolean(),
  /** An apply rollback snapshot is deliberately kept on the target (the only intact copy of data an apply wiped). */
  snapshotKept: z.boolean(),
  /** Set when a rollback could not remove everything (state rollback_incomplete when the move is FAILED); null when nothing is left. WRITER-ONLY names are in it: null for read-only members. */
  rollback: RollbackReportSchema.nullable().optional(),
  /** The optional build on the new server after the move; null when it was not asked for. */
  warmBuild: z.object({ state: z.enum(WARM_BUILD_STATES), at: z.string(), reason: z.enum(WARM_BUILD_REASONS).optional() }).nullable().optional(),
  // WRITER-ONLY (apps:config): null for read-only members.
  plan: z.record(z.string(), z.unknown()).nullable(),
  acks: z.record(z.string(), z.boolean()).nullable(),
  logTail: z.string().nullable(),
});
export type AppMoveView = z.infer<typeof AppMoveViewSchema>;

export const StartAppMoveResultSchema = z.object({ moveId: z.string(), phase: z.enum(APP_MOVE_PHASES) });
export const OkSchema = z.object({ ok: z.literal(true) });
